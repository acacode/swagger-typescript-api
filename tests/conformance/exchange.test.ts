import { assert, describe, expect, it, vi } from "vitest";
import * as z from "zod/mini";

import type { JsonValue } from "../../src/ir.ts";
import type {
  ClientOptions,
  Decoded,
  HttpCase,
} from "../../src/runtime/types.ts";
import { doc, schemaVersions } from "../support.ts";
import { call, modelClient } from "./client.ts";
import { invalidType } from "./issues.ts";
import type { ExpectedIssue } from "./issues.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { parts } from "./transport.ts";

const int64 = { type: "integer", format: "int64" };
const content = (schema: JsonValue) => ({ "application/json": { schema } });

const totalsApi = (openapi: string, request: JsonValue, response: JsonValue) =>
  doc({
    openapi,
    components: {
      securitySchemes: {
        session: { type: "apiKey", in: "cookie", name: "sid" },
      },
    },
    paths: {
      "/totals": {
        post: {
          operationId: "save",
          security: [{ session: [] }],
          requestBody: { required: true, content: request },
          responses: {
            200: { description: "Saved", content: response },
            "2XX": {
              description: "Added",
              content: content({ ...int64, minimum: 0 }),
            },
            default: {
              description: "Error",
              content: content({ ...int64, maximum: -1 }),
            },
          },
        },
      },
    },
  });

type Result = HttpCase<string, number, Decoded<string, bigint>>;

const form = (name: string) => {
  const payment = {
    type: "object",
    required: ["amount"],
    properties: { amount: int64 },
  };

  const schema = {
    type: "object",
    required: ["payment"],
    properties: { payment },
  };

  const encoding = { payment: { contentType: "application/json" } };

  return {
    name,
    type: name,
    request: { [name]: { schema, encoding } },
    encode: (value: bigint) => ({
      body: { payment: { amount: 0n, toJSON: () => ({ amount: value }) } },
    }),
  };
};

const formats = [
  {
    name: "bigint",
    type: "application/json",
    request: content(int64),
    encode: (body: bigint) => ({ body }),
  },
  {
    name: "alternatives",
    type: "application/json",
    request: content({
      ...int64,
      anyOf: [{ type: "integer" }, { type: "null" }],
    }),
    response: content({
      ...int64,
      oneOf: [{ type: "integer" }, { type: "string" }],
    }),
    encode: (body: bigint) => ({ body }),
  },
  {
    name: "toJSON",
    type: "application/json",
    request: content({ anyOf: [int64, { type: "object" }] }),
    encode: (value: bigint) => ({ body: { toJSON: () => value } }),
  },
  {
    name: "application/*",
    type: "application/vnd.invoice+json",
    request: { "application/*": { schema: int64 } },
    encode: (body: bigint) => ({
      body,
      contentType: "application/vnd.invoice+json",
    }),
  },
  form("multipart/form-data"),
  form("application/x-www-form-urlencoded"),
] as const;

type Format = (typeof formats)[number];

type Submission = ReturnType<Format["encode"]>;

type CreateClient = (options: ClientOptions) => {
  totals: { save(input: Submission): Promise<Result> };
};

const amounts = new Map([
  [-9_223_372_036_854_775_808n, "Minimum"],
  [9_223_372_036_854_775_807n, "Maximum"],
  [9_223_372_036_854_775_808n, "Overflow"],
]);

function amount(value: bigint) {
  const name = amounts.get(value);

  if (name === undefined) {
    throw new Error(`Unmodelled int64 value ${value}`);
  }

  return name;
}

const rootBound = { origin: "bigint", inclusive: true, path: [] };

const overflow = {
  ...rootBound,
  code: "too_big",
  maximum: 9_223_372_036_854_775_807n,
};

function isForm(type: string) {
  return (
    type === "multipart/form-data" ||
    type === "application/x-www-form-urlencoded"
  );
}

const unionOverflow = (other: ExpectedIssue) => ({
  code: "invalid_union",
  path: [],
  errors: [[overflow], [other]],
});

function requestIssues(format: Format) {
  if (format.name === "toJSON") {
    return [unionOverflow(invalidType("object"))];
  }

  if (format.name === "alternatives") {
    return [
      unionOverflow({ code: "invalid_value", values: [null], path: [] }),
      overflow,
    ];
  }

  return [
    { ...overflow, path: isForm(format.type) ? ["payment", "amount"] : [] },
  ];
}

async function observeAmount(request: Request, type: string) {
  const header = request.headers.get("Content-Type");
  const multipart = type === "multipart/form-data";

  const json = multipart
    ? header?.startsWith(`${type}; boundary=`) === true
    : header === type;

  const field = isForm(type);
  let bytes;

  if (multipart) {
    const fields = await parts(request);
    expect(fields).toHaveLength(1);
    const [payment] = fields;
    assert.isDefined(payment);
    expect(payment.name).toBe("payment");
    expect(payment.headers["content-type"]).toBe("application/json");
    bytes = Buffer.from(payment.arrayBuffer);
  } else if (field) {
    const fields = await request.formData();
    expect([...fields.keys()]).toStrictEqual(["payment"]);
    const payment = new Response(fields.get("payment"));
    bytes = Buffer.from(await payment.arrayBuffer());
  } else {
    bytes = Buffer.from(await request.arrayBuffer());
  }

  for (const [value, sent] of amounts) {
    const expected = field ? `{"amount":${value}}` : String(value);

    if (bytes.equals(Buffer.from(expected))) {
      return { sent, json };
    }
  }

  throw new Error(`Unexpected serialised amount ${bytes.toString()}`);
}

const initial = {
  input: "None",
  credentials: "None",
  cookies: "None",
  wire: "None",
  outcome: "Pending",
};

type State = Record<keyof typeof initial, JsonValue>;

interface ServerReply {
  status: number;
  revision: string;
  value: bigint;
}

function responseIssues({ status, value }: ServerReply, format: Format) {
  const issues = [];

  if (value > overflow.maximum) {
    if (format.name === "alternatives" && status === 200) {
      issues.push(unionOverflow(invalidType("string")));
    }

    issues.push(overflow);
  }

  // The exact 200 response has no extra bound. A default response can
  // violate both the int64 range and the schema's negative maximum.
  if (status > 200 && status < 300 && value < 0n) {
    issues.push({ ...rootBound, code: "too_small", minimum: 0 });
  }

  if (status >= 300 && value >= 0n) {
    issues.push({ ...rootBound, code: "too_big", maximum: -1 });
  }

  return issues;
}

function* replies() {
  for (const status of [200, 201, 299, 300, 404]) {
    for (const revision of ["First", "Second"]) {
      for (const value of amounts.keys()) {
        yield { status, revision, value };
      }
    }
  }
}

async function exchanges(
  createClient: CreateClient,
  nextBody: bigint,
  format: Format
) {
  const { encode, type } = format;
  const events: Observation[] = [{ action: "init", args: [], state: initial }];
  let state: State = initial;
  let server: ServerReply;
  let present: boolean;

  function step(action: string, fields: Partial<State>, ...args: JsonValue[]) {
    state = { ...state, ...fields };
    events.push({ action, args, state });
  }

  const client = createClient({
    baseUrl: "https://example.test",
    authorize() {
      step("authorize", { credentials: { Some: present } }, present);

      return present ? { session: { cookies: { sid: "test" } } } : {};
    },
    applyCookies(_url, cookies, headers) {
      const sid = z.string().parse(cookies["sid"]);
      step("applyCookies", { cookies: { Some: sid === "test" } });
      headers.set("Cookie", `sid=${sid}`);
    },
    async fetch(message) {
      const { status, revision, value } = server;
      const request = new Request(message);

      const wire = {
        ...(await observeAmount(request, type)),
        authenticated: request.headers.get("Cookie") === "sid=test",
        status,
        revision,
        value: amount(value),
      };

      step("fetch", { wire: { Some: wire } }, status, revision, wire.value);

      return new Response(String(value), {
        status,
        headers: { "Content-Type": "application/json", "X-Revision": revision },
      });
    },
  });

  async function submit(
    body: bigint,
    credentials: boolean,
    response: ServerReply
  ) {
    state = initial;
    present = credentials;
    server = response;
    const input = amount(body);
    step("submit", { input: { Some: input } }, input);

    let reply: Result;

    try {
      reply = await client.totals.save(encode(body));
    } catch (error) {
      if (
        !(error instanceof TypeError) ||
        (credentials && input !== "Overflow")
      ) {
        throw error;
      }

      if (input === "Overflow") {
        expect(events.at(-1)?.action).toBe("submit");
        expect(error.message).toBe("Invalid request body");
        assert.instanceOf(error.cause, z.core.$ZodError);
        expect(error.cause.issues).toMatchObject(requestIssues(format));
      } else {
        expect(events.at(-1)?.action).toBe("authorize");
        expect(error.message).toBe("Missing credentials for save");
      }

      step("reject", { outcome: error.name });

      return;
    }

    if (reply.body.kind === "invalid") {
      assert.instanceOf(reply.body.cause, z.core.$ZodError);
      expect(reply.body.cause.issues).toMatchObject(
        responseIssues(response, format)
      );
    }

    const result = {
      status: reply.status,
      ok: reply.ok,
      branch: `Status${reply.match}`,
      revision: reply.headers.get("X-Revision"),
      body:
        reply.body.kind === "decoded"
          ? { decoded: amount(reply.body.data) }
          : reply.body.kind,
    };

    step("resolve", { outcome: { Reply: result } });
  }

  for (const reply of replies()) {
    for (const body of amounts.keys()) {
      await submit(nextBody, false, reply);
      await submit(body, true, reply);
    }
  }

  return events;
}

function consumer(format: Format) {
  const calls = [
    "type Amount = Assert<Equal<Reply<typeof client.totals.save>, bigint>>;",
    call("totals.save", "{}", [
      format.name === "application/*" || format.name === "toJSON" ? 2345 : 2741,
      "{}",
    ]),
  ];

  function input(value: string) {
    if (isForm(format.type)) {
      return `{body: {payment: {amount: ${value}}}}`;
    }

    if (format.name === "application/*") {
      return `{contentType: "${format.type}", body: ${value}}`;
    }

    return `{body: ${value}}`;
  }

  for (const value of amounts.keys()) {
    calls.push(call("totals.save", input(`${value}n`)));
  }

  if (format.name === "toJSON") {
    calls.push(call("totals.save", "{body: {toJSON: () => 1n}}"));
  }

  calls.push(
    call("totals.save", input("1"), [
      2322,
      isForm(format.type) ? "amount" : "body",
    ])
  );

  return calls.join("\n");
}

const suites = schemaVersions.map((openapi, index) => ({
  title:
    index === 0
      ? "generated client conformance"
      : `generated client conformance in ${openapi}`,
  openapi,
}));

describe.each(suites)("$title", ({ openapi }) => {
  it.each(formats)(
    "covers every int64 exchange transition with $name on a reused client",
    { timeout: 60_000 },
    async (format) => {
      const source = totalsApi(
        openapi,
        format.request,
        "response" in format ? format.response : content(int64)
      );

      const { url, check } = await modelClient(source);
      await check(consumer(format));

      const { createClient } = await vi.importActual<{
        createClient: CreateClient;
      }>(url);

      const traces = await Promise.all(
        [...amounts.keys()].map(
          async (nextBody) => await exchanges(createClient, nextBody, format)
        )
      );

      const [first] = traces;
      assert.isDefined(first);

      const qualified = first.map((event) => ({
        ...event,
        action: `State::${event.action}`,
      }));

      await expect(
        checkAllTransitions("exchange", ...traces, qualified)
      ).resolves.toBe(321);
    }
  );
});
