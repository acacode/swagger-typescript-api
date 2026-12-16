import { assert, describe, expect, it, vi } from "vitest";
import * as z from "zod/mini";

import type { Raw } from "../../src/ir.ts";
import type {
  ClientOptions,
  Decoded,
  HttpCase,
} from "../../src/runtime/types.ts";
import { doc } from "../support.ts";
import { call, modelClient } from "./client.ts";
import { invalidType, oneOfOverlap, validationIssues } from "./issues.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";

type Schema = z.ZodMiniType & { discriminator: (body: Raw) => string };

type Reply = HttpCase<string, number, Decoded<string, Raw>>;

interface Api {
  PaymentInputSchema: Schema;
  PaymentSchema: Schema;
  createClient: (options: ClientOptions) => {
    payments: { pay: (input: { body: Raw }) => Promise<Reply> };
  };
}

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const documentUri = "https://docs.example/v1/openapi.yaml";
const rules = { Inclusive: "anyOf", Exclusive: "oneOf" };

async function generate(keyword: string, overrideName: boolean) {
  const schemas = {
    Ticket: {
      type: "object",
      required: ["seal"],
      properties: { seal: { type: "boolean" } },
    },
    Voucher: {
      type: "object",
      required: ["pin", "id"],
      properties: {
        pin: { type: "boolean", writeOnly: true },
        id: { type: "boolean", readOnly: true },
      },
    },
    Backup: ref("Voucher"),
    Payment: {
      [keyword]: [ref("Ticket"), ref("Voucher")],
      discriminator: {
        propertyName: "kind",
        mapping: {
          short: "./openapi.yaml#/components/schemas/Ticket",
          ...(overrideName && { Ticket: "Voucher" }),
        },
        defaultMapping: overrideName
          ? `${documentUri}#/components/schemas/Backup`
          : "Backup",
      },
    },
  };

  const content = { "application/json": { schema: ref("Payment") } };

  const post = {
    operationId: "pay",
    requestBody: { required: true, content },
    responses: { 200: { description: "Echo", content } },
  };

  const securitySchemes = {
    key: { type: "apiKey", in: "header", name: "X-Auth" },
  };

  const source = doc({
    openapi: "3.2.1",
    $self: documentUri,
    info: { title: "Payments", version: "1" },
    components: { schemas, securitySchemes },
    security: [{ key: [] }],
    paths: { "/payments": { post } },
  });

  const { url, check } = await modelClient(source);

  return { api: await vi.importActual<Api>(url), check };
}

const tags = {
  Missing: {},
  Unknown: { kind: "other" },
  TicketName: { kind: "Ticket" },
  VoucherName: { kind: "Voucher" },
  Short: { kind: "short" },
};

function* examples() {
  for (const [tag, value] of Object.entries(tags)) {
    for (const seal of [false, true]) {
      for (const pin of [false, true]) {
        for (const id of [false, true]) {
          const body = Object.freeze({
            ...value,
            ...(seal && { seal }),
            ...(pin && { pin }),
            ...(id && { id }),
          });

          yield { fields: { tag, seal, pin, id }, body };
        }
      }
    }
  }
}

function rejected(failure: { cause?: unknown }, key: "id" | "pin", body: Raw) {
  const { cause } = failure;
  assert.instanceOf(cause, z.core.$ZodError);

  const [issue] = cause.issues;

  if (issue?.code === "invalid_union" && !issue.errors.length) {
    validationIssues(oneOfOverlap)(failure);

    return "Overlap";
  }

  const voucher = ["id", "pin"]
    .values()
    .filter((name) => Object.hasOwn(body, name) !== (name === key))
    .map((name) => invalidType(name === key ? "boolean" : "never", name))
    .toArray();

  validationIssues({
    code: "invalid_union",
    path: [],
    errors: [[invalidType("boolean", "seal")], voucher],
  })(failure);

  return "Neither";
}

function verdict(schema: Schema, body: Raw, key: "pin" | "id") {
  const result = schema.safeParse(body);

  if (!result.success) {
    return rejected({ cause: result.error }, key, body);
  }

  assert.deepStrictEqual(result.data, body);

  return "Accepted";
}

async function inspect(api: Api, body: Raw) {
  const observed = {
    requestHint: api.PaymentInputSchema.discriminator(body),
    replyHint: api.PaymentSchema.discriminator(body),
    request: verdict(api.PaymentInputSchema, body, "pin"),
    reply: verdict(api.PaymentSchema, body, "id"),
  };

  const hooks: string[] = [];
  const bytes = new TextEncoder().encode(JSON.stringify(body));

  const { pay } = api.createClient({
    baseUrl: "https://wire.example",
    authorize() {
      hooks.push("authorize");

      return { key: { headers: { "X-Auth": "ok" } } };
    },
    async fetch(request) {
      hooks.push("fetch");
      assert.instanceOf(request, Request);
      assert.strictEqual(request.headers.get("X-Auth"), "ok");
      assert.strictEqual(
        request.headers.get("content-type"),
        "application/json"
      );
      assert.deepStrictEqual(
        new Uint8Array(await request.arrayBuffer()),
        bytes
      );

      return new Response(bytes, {
        headers: { "content-type": "application/json", "X-Origin": "echo" },
      });
    },
  }).payments;

  let response: Reply;

  try {
    response = await pay({ body });
  } catch (error) {
    if (
      !(error instanceof TypeError) ||
      error.message !== "Invalid request body"
    ) {
      throw error;
    }

    assert.isEmpty(hooks);
    assert.strictEqual(rejected(error, "pin", body), observed.request);

    return observed;
  }

  assert.deepStrictEqual(hooks, ["authorize", "fetch"]);
  assert.strictEqual(observed.request, "Accepted");
  assert.strictEqual(response.status, 200);
  assert.strictEqual(response.headers.get("X-Origin"), "echo");

  if (response.body.kind === "invalid") {
    assert.strictEqual(rejected(response.body, "id", body), observed.reply);
  } else {
    assert.strictEqual(observed.reply, "Accepted");
    assert.deepStrictEqual(response.body, {
      kind: "decoded",
      contentType: "application/json",
      data: body,
    });
  }

  return observed;
}

function paymentCheck(
  input: Raw,
  body: Raw,
  observed: Awaited<ReturnType<typeof inspect>>
) {
  const checks = [];
  // An extra discriminator is legal on an open object. A variable
  // avoids TS's extra-property checks on fresh literals. Only the
  // validator enforces oneOf exclusivity when both branches match.
  checks.push(
    `// ${JSON.stringify(input)}`,
    `{ const body = ${JSON.stringify(body)};`
  );

  if (observed.request !== "Overlap") {
    checks.push(
      call(
        "payments.pay",
        "{body}",
        observed.request === "Neither" ? [2322, "body"] : undefined
      )
    );
  }

  if (observed.reply !== "Overlap") {
    const operator =
      observed.reply === "Neither" ? "/*TS1360*/satisfies/*end*/" : "satisfies";

    checks.push(`body ${operator} Reply<typeof client.payments.pay>;`);
  }

  checks.push("}");

  return checks.join("\n");
}

describe("OpenAPI 3.2 discriminator hints", () => {
  it(
    "resolves directional names independently of union validation",
    { timeout: 60_000 },
    async () => {
      const initial = { input: "None", observed: "None" };

      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      for (const [rule, keyword] of Object.entries(rules)) {
        for (const overrideName of [false, true]) {
          const { api, check } = await generate(keyword, overrideName);

          const checks = [
            `
          type Request = Assert<Equal<Body<typeof client.payments.pay>, api.PaymentInput>>;
          type Response = Assert<Equal<Reply<typeof client.payments.pay>, api.Payment>>;
        `,
          ];

          for (const { fields, body } of examples()) {
            const input = { rule, overrideName, ...fields };
            const observed = await inspect(api, body);

            checks.push(paymentCheck(input, body, observed));

            const state = {
              input: { Some: input },
              observed: { Some: observed },
            };

            trace.push(
              { action: "inspect", args: [input], state },
              { action: "reset", args: [], state: initial }
            );
          }

          await check(checks.join("\n"));
        }
      }

      await expect(checkAllTransitions("hints", trace)).resolves.toBe(320);
    }
  );
});
