import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { assert, expect, vi } from "vitest";
import type * as z from "zod/mini";

import * as Sta from "../../src/index.ts";
import type { JsonValue } from "../../src/ir.ts";
import type {
  ClientOptions,
  RequestInput,
  WireResult,
} from "../../src/runtime/types.ts";
import { compileExample, writeClient } from "../consumer.ts";
import { mark } from "../diagnostics.ts";
import { hasBody } from "./documents.ts";
import type { Operation, Scenario } from "./documents.ts";

export function payloadSamples(op: Operation) {
  const { bound, field } = op;

  const leaves = {
    integer: [bound, bound + 1, bound - 1, bound + 2],
    string: [
      "水".repeat(bound),
      "é".repeat(bound + 1),
      "",
      "x".repeat(bound + 2),
    ],
    enum: ["red", "blue", "green", "RED"],
  } as const;

  function wrap(value: JsonValue) {
    let child = value;

    for (const layer of op.layers) {
      child = layer === "array" ? [child] : { child };
    }

    return { [field]: child };
  }

  const [send, receive, low, high] = leaves[op.kind];

  return {
    send: wrap(send),
    receive: wrap(receive),
    candidates: [
      wrap(op.token),
      wrap(op.token.length),
      wrap(null),
      wrap(bound + 0.5),
    ],
    invalid: [
      wrap(low),
      wrap(high),
      wrap(false),
      {},
      { ...wrap(send), extra: true },
    ],
  };
}

function input(op: Operation, swagger: boolean, fields: "all" | "required") {
  const filter = op.query === "repeated" ? [op.token, "a&b"] : op.token;
  const all = fields === "all";

  return {
    path: { [op.field]: `key${op.token}` },
    ...((all || op.query !== "optional") && { query: { filter } }),
    headers: { "X-Trace": "trace" },
    ...(!swagger && { cookies: { session: "abc" } }),
    ...(hasBody(op) &&
      (all || !op.optionalBody) && { body: payloadSamples(op).send }),
  };
}

function modelType(op: Operation) {
  let type = { integer: "number", string: "string", enum: '"red" | "blue"' }[
    op.kind
  ];

  for (const layer of op.layers) {
    type = layer === "array" ? `Array<${type}>` : `{ child: ${type} }`;
  }

  return `{ ${JSON.stringify(op.field)}: ${type} }`;
}

function consumerChecks(op: Operation, index: number, swagger: boolean) {
  const args = JSON.stringify(input(op, swagger, "all"));
  const required = JSON.stringify(input(op, swagger, "required"));
  const body = op.optionalBody ? "Expected | undefined" : "Expected";
  const field = mark(2322, JSON.stringify(op.field));
  const method = `send${index}`;
  const model = `Payload${index}`;
  const type = `Send${index}`;

  return `
    function check${index}() {
      type Expected = ${modelType(op)};
      type Model = Assert<Equal<api.${model}, Expected>>;
      type Input = Assert<Equal<api.${type}Input, inline.${type}Input>>;
      type Output = Assert<Equal<api.${type}Result, inline.${type}Result>>;
      ${hasBody(op) ? `type Body = Assert<Equal<api.${type}Input["body"], ${body}>>;` : ""}
      const bad: api.${model} = { ${field}: null };
      for (const create of [api.createClient, inline.createClient]) {
        const send = create().probe.${method};
        send({ ...${args}, path: { ${field}: false } });
        send({ ...${args}, query: { ${mark(2322, "filter")}: false } });
        ${args === required ? "" : `send(${required});`}
        const reply = send(${args});
        type Success = Extract<Awaited<typeof reply>, {match: "${op.status}"}>;
        type Status = Assert<Equal<Success["status"], ${op.status}>>;
        type Data = Assert<Equal<Extract<Success["body"], {kind:"decoded"}>["data"], ${op.list ? "Expected[]" : "Expected"}>>;
        type Other = Extract<Awaited<typeof reply>, {match:"${swagger ? "203" : "2XX"}"}>;
        type Acknowledged = Assert<Equal<Extract<Other["body"], {kind:"decoded"}>["data"], boolean>>;
        type Failure = Extract<Awaited<typeof reply>, {match:"default"}>;
        type Problem = Assert<Equal<Extract<Failure["body"], {kind:"decoded"}>["data"], ${swagger ? "bigint" : "bigint | null"}>>;
      }
    }`;
}

interface Probe {
  model: z.ZodMiniType;
  connect: (
    config: ClientOptions
  ) => (request: RequestInput) => Promise<WireResult>;
}

export async function compilePair(
  source: Sta.Success,
  other: Sta.Success,
  example: Scenario
) {
  const directory = await writeClient(source);
  await Sta.write(other, { directory: join(directory, "inline") });

  const checks = example.operations.map((op, i) =>
    consumerChecks(op, i, example.version === "2.0")
  );

  const probes = example.operations.map(
    (_, i) => `
    [api, inline].map(client => ({
      model: client.Payload${i}Schema,
      connect: (config: api.ClientOptions) => client.createClient(config).probe.send${i}
    }))`
  );

  const consumer = await compileExample(
    directory,
    `
    import * as inline from "./inline/index.ts";
    ${checks.join("\n")}
    export const probes = [${probes.join(",")}];
  `
  );

  const loaded = await vi.importActual<{ probes: [Probe, Probe][] }>(
    pathToFileURL(consumer).href
  );

  return loaded.probes;
}

async function checkRequest(
  message: Request,
  op: Operation,
  index: number,
  swagger: boolean,
  request: RequestInput
) {
  const suffix = encodeURIComponent(op.token);
  const query = request.query === undefined ? "" : `?filter=${suffix}`;
  const extra = op.query === "repeated" ? "&filter=a%26b" : "";

  expect(message.url, `send${index} request URL`).toBe(
    `https://example.test/api/items${index}/key${suffix}${query}${extra}`
  );
  expect(message.method).toBe(op.method.toUpperCase());
  expect(Object.fromEntries(message.headers)).toStrictEqual({
    "x-trace": "trace",
    ...(op.secured && { "x-key": "test" }),
    ...(!swagger && { cookie: "session=abc" }),
    ...(request.body !== undefined && { "content-type": op.media }),
  });

  const body =
    request.body === undefined ? "" : JSON.stringify(payloadSamples(op).send);

  expect(await message.text()).toBe(body);
}

export async function exchange(probe: Probe, example: Scenario, index: number) {
  const op = example.operations[index];
  assert.isDefined(op);
  const swagger = example.version === "2.0";
  const args = input(op, swagger, "all");
  const required = input(op, swagger, "required");

  const {
    receive,
    invalid: [invalid],
  } = payloadSamples(op);

  const hooks: string[] = [];
  let calls = 0;
  let response: Response;
  let request = args;

  const send = probe.connect({
    authorize(context) {
      hooks.push(context.operationId);
      expect(context.security).toStrictEqual([{ key: [] }]);

      return { key: { headers: { "X-Key": "test" } } };
    },
    applyCookies(_url, cookies, headers) {
      expect(cookies).toStrictEqual({ session: "abc" });
      headers.set("Cookie", `session=${String(cookies["session"])}`);
    },
    async fetch(message) {
      calls += 1;
      assert.instanceOf(message, Request);
      await checkRequest(message, op, index, swagger, request);

      return response;
    },
  });

  if (hasBody(op)) {
    const rejected = send({ ...args, body: invalid });
    await expect(rejected).rejects.toBeInstanceOf(TypeError);
    await expect(rejected).rejects.toHaveProperty("cause.issues.0.code");

    if (!op.optionalBody) {
      const missing = { ...args };
      delete missing.body;
      await expect(send(missing)).rejects.toThrow("Missing request body");
    }
  }

  await expect(
    send({ ...args, path: { [op.field]: 1 } })
  ).rejects.toBeInstanceOf(TypeError);
  expect(hooks).toStrictEqual([]);
  expect(calls).toBe(0);

  const exact = String(op.status);

  for (const [status, match, media, value, valid] of [
    [op.status, exact, op.media, op.list ? [receive] : receive, true],
    [op.status, exact, op.media, op.list ? [invalid] : invalid, false],
    [409, "default", "application/json", 9_007_199_254_740_993n, true],
    [410, "default", "application/json", null, !swagger],
    [203, swagger ? "203" : "2XX", "application/json", true, true],
  ] as const) {
    const json = status === 409 ? "9007199254740993" : JSON.stringify(value);
    response = new Response(json, {
      status,
      headers: { "Content-Type": media, "X-Revision": "server" },
    });
    const reply = await send(request);
    request = required;

    expect(hooks.splice(0)).toStrictEqual(op.secured ? [`send${index}`] : []);
    expect(calls).toBe(1);
    calls = 0;

    expect(reply.status).toBe(status);
    expect(reply.match, `send${index} response at HTTP ${status}`).toBe(match);
    expect(reply.ok).toBe(status < 300);
    expect(reply.headers.get("x-revision")).toBe("server");

    if (valid) {
      expect(reply.body).toStrictEqual({
        kind: "decoded",
        contentType: media,
        data: value,
      });
    } else {
      expect(reply.body.kind).toBe("invalid");
      expect(reply.body).toHaveProperty("cause.issues.0.code");
    }
  }
}
