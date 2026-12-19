import { rejects } from "node:assert/strict";
import { pathToFileURL } from "node:url";

import { assert, describe, expect, it, vi } from "vitest";
import * as z from "zod/mini";

import type { Raw } from "../../src/ir.ts";
import type {
  ClientOptions,
  DecodedBody,
  HttpCase,
} from "../../src/runtime/types.ts";
import { compileConsumer } from "../consumer.ts";
import { mark } from "../diagnostics.ts";
import { channels, exchanges } from "../property/projections.ts";
import type { Projection } from "../property/projections.ts";
import { schemaDocument } from "../schema.ts";
import { doc, pets, schemaVersions } from "../support.ts";

// Compile and run the same caller. Both directions must be inhabited and
// reject a number, including when a literal intersects a wider field.
function caller({ name, literal }: Projection, event: boolean) {
  const field = event ? "retry" : "id";
  const value = literal ? "7n" : "bigint";
  const send = literal || event ? "7n" : "9007199254740993n";
  const other = event ? "8n" : "-9223372036854775808n";
  const receive = literal ? "7n" : other;

  const sample = (id: string, label: string, key = field) =>
    event
      ? `{${key}: ${id}, data: "${label}"}`
      : `{${key}: ${id}, label: "${label}", count: 3}`;

  const rounded = sample("7", "雪", mark(2322, field));

  return `
    type Input${name} = api.Send${name}Input["body"][number];
    type Output${name} = Extract<api.Send${name}Result["body"], {kind: "decoded"}>["data"][number];
    type In${name} = Assert<Equal<Input${name}["${field}"], ${value}>>;
    type Out${name} = Assert<Equal<Output${name}["${field}"], ${value}>>;
    type Model${name} = Assert<Equal<ReturnType<typeof api.${name}ValueSchema.parse>["${field}"], ${value}>>;
    // A plain number is invalid in both directions.
    const bad${name}: Input${name} = ${rounded};
    const wrong${name}: Output${name} = ${rounded};
    export const ${name} = {
      input: ${sample(send, "雪")} satisfies Input${name},
      output: ${sample(receive, literal ? "雪" : "猫")} satisfies Output${name},
      schema: api.${name}ValueSchema,
      connect(options: api.ClientOptions) {
        const client = api.createClient(options);
        return (input: api.Send${name}Input): Promise<api.Send${name}Result> =>
          client.batch.send${name}(input);
      }
    };
  `;
}

interface Probe {
  input: object;
  output: object;
  schema: z.ZodMiniType;
  connect: (
    options: ClientOptions
  ) => (input: {
    body: object[];
  }) => Promise<HttpCase<string, number, DecodedBody>>;
}

// Expected frames use independent decimal tokens. Echoing the client's
// request here could let a pair of compensating codec errors pass.
function frame(type: string, token: string, label: string, boundary: string) {
  const record = `{"id":${token},"label":"${label}","count":3}`;

  switch (type) {
    case "application/json": {
      return `[${record}]`;
    }

    case "text/event-stream": {
      return `retry: ${token}\ndata: ${label}\n\n`;
    }

    case "multipart/mixed": {
      return `--${boundary}\r\nContent-Type: application/json\r\n\r\n${record}\r\n--${boundary}--\r\n`;
    }

    case "application/json-seq": {
      return `\u001E${record}\n`;
    }

    default: {
      return `${record}\n`;
    }
  }
}

function issueAt(
  cause: Error["cause"],
  expectedPath: (number | string)[],
  { name, literal }: Projection
) {
  const expectedCode = literal ? "invalid_value" : "invalid_type";
  assert.instanceOf(cause, z.core.$ZodError, name);
  assert.deepInclude(
    cause.issues.map(({ code, path }) => ({ code, path })),
    { code: expectedCode, path: expectedPath },
    `${name} expected ${expectedCode}`
  );
}

async function observe(type: string, row: Projection, probe: Probe) {
  const { name, literal, exactFirst } = row;
  const event = type === "text/event-stream";
  const field = event ? "retry" : "id";
  const multipart = type === "multipart/mixed";
  const expected = literal || event ? "7" : "9007199254740993";
  const other = event ? "8" : "-9223372036854775808";
  const token = literal ? "7" : other;
  const label = literal ? "雪" : "猫";
  // 8 is a valid int64. Only the literal side can reject it.
  const invalidToken = literal ? "8" : '"bad"';

  const headers = {
    "Content-Type": multipart ? "multipart/mixed; boundary=server" : type,
    "X-Probe": name,
  };

  const authorize = vi.fn<NonNullable<ClientOptions["authorize"]>>(() => ({
    session: { headers: { "X-Session": name } },
  }));

  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      new Response(frame(type, token, label, "server"), { headers })
    )
    .mockResolvedValueOnce(
      new Response(frame(type, invalidToken, label, "server"), { headers })
    );

  const call = probe.connect({
    baseUrl: "https://example.test",
    fetch,
    authorize,
  });

  const { input, output, schema } = probe;

  assert.deepStrictEqual(schema.safeParse(input).data, input, name);
  assert.deepStrictEqual(schema.safeParse(output).data, output, name);

  // Requests validate the array first. Responses validate each record as
  // it arrives. The failing layer owns the location of the error.
  const split = type !== "application/json";
  const itemOnly = split && literal && exactFirst;
  const arrayOnly = !split || (literal && !exactFirst);
  const wrong = { ...input, [field]: literal ? 8n : "bad" };
  const rejected = schema.safeParse(wrong);

  assert(!rejected.success, name);
  issueAt(rejected.error, [field], row);

  await rejects(call({ body: [wrong] }), (error) => {
    assert.instanceOf(error, Error, name);
    issueAt(error.cause, itemOnly ? [field] : [0, field], row);

    return true;
  });
  assert.isEmpty(authorize.mock.calls, name);
  assert.isEmpty(fetch.mock.calls, name);

  const reply = await call({ body: [input] });

  assert.deepStrictEqual(
    reply.body,
    {
      kind: "decoded",
      contentType: type,
      data: [output],
    },
    name
  );
  assert.lengthOf(authorize.mock.calls, 1, name);
  assert.lengthOf(fetch.mock.calls, 1, name);
  const [request] = fetch.mock.calls[0] ?? [];

  assert.instanceOf(request, Request, name);
  assert.equal(request.headers.get("X-Session"), name);
  assert.equal(request.method, "POST", name);
  assert.equal(request.url, `https://example.test/${name}`);

  const contentType = request.headers.get("Content-Type");
  const boundary = contentType?.split("; boundary=")[1] ?? "";

  if (multipart) {
    assert.isNotEmpty(boundary);
  }

  assert.equal(
    contentType,
    multipart ? `${type}; boundary=${boundary}` : type,
    name
  );
  const bytes = new TextEncoder().encode(frame(type, expected, "雪", boundary));
  assert.deepStrictEqual(
    await request.bytes(),
    bytes,
    `${name} sent unexpected ${type} bytes`
  );

  const invalid = await call({ body: [input] });

  assert.equal(invalid.status, 200, name);
  assert.equal(invalid.match, "200", name);
  assert.equal(invalid.headers.get("X-Probe"), name);
  assert(
    invalid.body.kind === "invalid",
    `${name} accepted an invalid response`
  );
  issueAt(invalid.body.cause, arrayOnly ? [0, field] : [field], row);
}

const expectedRows = [
  "Direct",
  "Inclusive",
  "Exclusive",
  "Grouped",
  "Conditional",
  "Nested",
  "Inner",
  "Guarded",
  "Leaf",
].flatMap((prefix) => [
  `${prefix}IntegerFirst`,
  `${prefix}IntegerSecond`,
  `${prefix}LiteralFirst`,
  `${prefix}LiteralSecond`,
]);

const dictionary = (value: Raw) => ({
  type: "object",
  properties: { ids: { type: "object", unevaluatedProperties: value } },
});

describe("Equivalent integer schemas", () => {
  it.each(schemaVersions)(
    "keeps the shared integer type in an unevaluated dictionary inside a choice in %s",
    async (version) => {
      const source = schemaDocument(version, {
        Guard: dictionary({ type: "integer" }),
        Choice: {
          ...dictionary({ type: "integer", format: "int64" }),
          anyOf: [{ $ref: "#/components/schemas/Guard" }, { type: "null" }],
        },
      });

      const consumer = await compileConsumer(
        await pets({ source }),
        `
      const exact: api.Choice = { ids: { a: 9007199254740993n } };
      const ordinary: api.Guard = { ids: { a: 7 } };
      // The exact value must use bigint.
      const rounded: api.Choice = { ids: { /*TS2322*/a/*end*/: 7 } };
      // The standalone guard does not declare int64.
      const leaked: api.Guard = { ids: { /*TS2322*/a/*end*/: 7n } };
      export const values = [api.ChoiceSchema.parse(exact), api.GuardSchema.parse(ordinary)];
    `
      );

      const { values } = await vi.importActual<{ values: unknown }>(
        pathToFileURL(consumer).href
      );

      expect(values).toStrictEqual([
        { ids: { a: 9_007_199_254_740_993n } },
        { ids: { a: 7 } },
      ]);
    }
  );

  it("covers every supported combination of version and framing", () => {
    expect(
      channels.map(({ version, type }) => `${version} ${type}`).toSorted()
    ).toStrictEqual([
      "3.1.2 application/json",
      "3.2.1 application/json",
      "3.2.1 application/json-seq",
      "3.2.1 application/jsonl",
      "3.2.1 application/x-ndjson",
      "3.2.1 multipart/mixed",
      "3.2.1 text/event-stream",
    ]);
  });

  it.each(channels)(
    "agrees across types, validators and HTTP in $version $type",
    { timeout: 30_000 },
    async ({ version, type }) => {
      const { paths, schemas, rows } = exchanges(type);

      const source = doc({
        openapi: version,
        info: { title: "Integer projections", version: "1" },
        components: {
          schemas,
          securitySchemes: {
            session: { type: "apiKey", in: "header", name: "X-Session" },
          },
        },
        security: [{ session: [] }],
        paths,
      });

      const result = await pets({ source });

      const code = rows
        .map((row) => caller(row, type === "text/event-stream"))
        .join("\n");

      const consumer = await compileConsumer(result, code);

      const client = await vi.importActual<Record<string, Probe>>(
        pathToFileURL(consumer).href
      );

      const observed: string[] = [];

      for (const row of rows) {
        const probe = client[row.name];
        assert.isDefined(probe, row.name);
        await observe(type, row, probe);
        observed.push(row.name);
      }

      expect(observed.toSorted()).toStrictEqual(expectedRows.toSorted());
    }
  );
});
