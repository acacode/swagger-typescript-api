import { assert, describe, expect, it, vi } from "vitest";
import * as z from "zod/mini";

import * as Sta from "../../src/index.ts";
import type { JsonValue, Raw } from "../../src/ir.ts";
import type {
  ClientOptions,
  Decoded,
  HttpCase,
} from "../../src/runtime/types.ts";
import { doc } from "../support.ts";
import { call, modelClient } from "./client.ts";
import { invalidType, validationIssues } from "./issues.ts";
import { parameterTrace } from "./parameter-client.ts";
import { checkAllTransitions } from "./trace.ts";
import { modelTransport, parts, transport } from "./transport.ts";

const form = "application/x-www-form-urlencoded";
const multipart = "multipart/form-data";
const json = "application/json";
const targets = ["Form", "Query", "Multipart"] as const;

type Target = (typeof targets)[number];

type RecordStep = ReturnType<typeof parameterTrace>["record"];

const text = { type: "string" };
const strings = { type: "array", items: text };
const rows = { type: "array", items: strings };
const packed = { style: "form", explode: false };
const quoted = { contentType: json };

function field(v: JsonValue, encoding?: Raw) {
  return {
    schema: {
      type: "object",
      required: ["v"],
      properties: { v, unused: strings },
    },
    encoding: { unused: quoted, ...(encoding && { v: encoding }) },
  };
}

const layouts = {
  Single: field(text, packed),
  Packed: field(strings, packed),
  Quoted: field(strings, quoted),
  Rows: field(rows),
  Pipes: field(rows, { style: "pipeDelimited", explode: false }),
  Split: field(rows, { style: "form", explode: true }),
};

function operation(target: Target, media: JsonValue) {
  const content = { [target === "Multipart" ? multipart : form]: media };

  return target === "Query"
    ? {
        parameters: [
          { name: "filter", in: "querystring", required: true, content },
        ],
      }
    : { requestBody: { required: true, content } };
}

// Invert complete fields. A space in a styled item is %20, whereas JSON
// content uses the form serializer and escapes the quotes as data.
const fields = new Map([
  ["v=a%20b%2B", "A"],
  ["v=%E9%9B%AA%26", "B"],
  ["v=%22a+b%2B%22", "QuotedA"],
  ["v=%22%E9%9B%AA%26%22", "QuotedB"],
  ["v=%5B%22a+b%2B%22%2C%22x%22%5D", "RowA"],
  ["v=%5B%22%E9%9B%AA%26%22%2C%22y%22%5D", "RowB"],
  ["v=a%20b%2B%7Cx", "PipeA"],
  ["v=%E9%9B%AA%26%7Cy", "PipeB"],
  ["v=a%20b%2B,%E9%9B%AA%26", "Joined"],
]);

const values = new Map([
  ["a b+", "A"],
  ["雪&", "B"],
  ['"a b+"', "QuotedA"],
  ['"雪&"', "QuotedB"],
  ['["a b+","x"]', "RowA"],
  ['["雪&","y"]', "RowB"],
  ["a b+|x", "PipeA"],
  ["雪&|y", "PipeB"],
  ["a b+,雪&", "Joined"],
]);

function token(table: Map<string, string>, raw: string) {
  const found = table.get(raw);
  assert.isDefined(found, raw);

  return found;
}

async function capture(request: Request, target: Target, index: number) {
  const url = `https://wire.test/op${index}`;

  if (target === "Query") {
    assert.isNull(request.body);
    assert.isNull(request.headers.get("content-type"));
    assert.isTrue(request.url.startsWith(`${url}?`));

    return request.url
      .slice(url.length + 1)
      .split("&")
      .map((pair) => token(fields, pair));
  }

  assert.strictEqual(request.url, url);

  if (target === "Form") {
    assert.strictEqual(request.headers.get("content-type"), form);
    const raw = Buffer.from(await request.arrayBuffer()).toString("latin1");

    return raw.split("&").map((pair) => token(fields, pair));
  }

  const entries = await parts(request);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

  return entries.map(({ bytes, headers }) => {
    const value = token(values, decoder.decode(bytes));

    const typed = value.startsWith("Quoted") || value.startsWith("Row");
    expect({ ...headers }).toStrictEqual({
      "content-disposition": 'form-data; name="v"',
      ...(typed && { "content-type": json }),
    });

    return value;
  });
}

const order = { One: [0], Pair: [0, 1], Reverse: [1, 0] };

function* attempts(layout: string, target: Target) {
  const a = "a b+";
  const b = "雪&";

  if (layout === "Single") {
    yield { input: { Single: target }, v: a };

    return;
  }

  if (layout === "Split") {
    yield {
      input: { Reject: [target, "SplitRow"] },
      v: [[a, b]],
      reason: "Expected one field named v per item",
    };

    return;
  }

  const items =
    layout === "Pipes" || layout === "Rows"
      ? [
          [a, "x"],
          [b, "y"],
        ]
      : [a, b];

  for (const [sequence, indices] of Object.entries(order)) {
    yield {
      input: { Encode: [target, layout, sequence] },
      v: indices.map((i) => items[i]),
    };
  }

  if (layout !== "Quoted") {
    return;
  }

  const reason =
    target === "Query"
      ? "Invalid querystring parameter filter"
      : "Invalid request body";

  const sparse = [a];
  sparse.length = 2;
  Object.setPrototypeOf(sparse, Object.assign([], { 1: b }));

  yield {
    input: { Reject: [target, "Sparse"] },
    v: sparse,
    reason: "Missing array item for v",
  };
  yield {
    input: { Reject: [target, "WrongItem"] },
    v: [a, false],
    reason,
    inspect: validationIssues(invalidType("string", "v", 1)),
  };
  yield {
    input: { Reject: [target, "Empty"] },
    v: [],
    ...(target === "Multipart"
      ? { reason: "Expected at least one multipart value for v" }
      : { reason, inspect: validationIssues(invalidType("array", "v")) }),
  };
}

function consumer(target: Target, layout: string, index: number) {
  const method = `wire.op${index}`;
  const slot = target === "Query" ? "query" : "body";

  // The number of pairs emitted by a row is a runtime constraint.
  if (layout === "Split") {
    return [call(method, `{${slot}: {v: [["a"]]}}`)];
  }

  return [...attempts(layout, target)].map(({ input, v, reason }) => {
    const items =
      input.Reject?.[1] === "Sparse" ? '["a",,]' : JSON.stringify(v);

    return call(
      method,
      `{${slot}: {v: ${items}}}`,
      reason === undefined ? undefined : [2322, "v"]
    );
  });
}

async function requests(record: RecordStep) {
  const cases = targets.flatMap((target) =>
    Object.entries(layouts).map(([layout, media]) => ({
      target,
      layout,
      plan: operation(target, media),
    }))
  );

  const { send, check } = await modelTransport(
    "3.2.1",
    cases.map((c) => c.plan)
  );

  for (const [index, { target, layout }] of cases.entries()) {
    for (const { input, v, reason, inspect } of attempts(layout, target)) {
      const data = target === "Query" ? { query: { v } } : { body: { v } };
      const { hooks, request } = await send(index, data, reason, inspect);

      const result = request
        ? { Sent: await capture(request, target, index) }
        : "Refused";

      assert.strictEqual(hooks, request ? "authorize,fetch" : "");
      record(input, result, request ? ["Authorize", "Fetch"] : []);
    }
  }

  await check(
    cases
      .flatMap(({ target, layout }, index) => consumer(target, layout, index))
      .join("\n")
  );

  const legacy = await transport(
    "3.1.2",
    [operation("Form", layouts.Packed), operation("Multipart", layouts.Packed)],
    [0, 1]
      .map((index) => call(`wire.op${index}`, '{body: {v: ["a b+", "雪&"]}}'))
      .join("\n")
  );

  for (const [index, media] of ["UrlBody", "MimeBody"].entries()) {
    const { request, hooks } = await legacy(index, {
      body: { v: ["a b+", "雪&"] },
    });

    assert.isDefined(request);
    assert.strictEqual(hooks, "authorize,fetch");

    const sent = await capture(
      request,
      index === 0 ? "Form" : "Multipart",
      index
    );

    record({ Legacy: media }, { Sent: sent }, ["Authorize", "Fetch"]);
  }
}

const readersByName = {
  Scalar: field(text),
  Strings: layouts.Packed,
  JsonStrings: layouts.Quoted,
  JsonRows: layouts.Rows,
};

type Reply = HttpCase<
  string,
  number,
  Decoded<string, { v: string | string[] | string[][] }>
>;

type CreateClient = (options: ClientOptions) => {
  wire: Record<string, () => Promise<Reply>>;
};

async function readers() {
  const paths: Raw = {};

  for (const [reader, media] of Object.entries(readersByName)) {
    const content = { [form]: media, [multipart]: media };
    const responses = { "2XX": { description: "Read", content } };
    const operationId = `read${reader}`;
    paths[`/${operationId}`] = {
      get: { operationId, tags: ["wire"], responses },
    };
  }

  const source = doc({ openapi: "3.2.1", paths });
  const { url, check } = await modelClient(source);
  await check(`
    type Response<T> = {v: T; unused?: string[]};
    type Scalar = Assert<Equal<Reply<typeof client.wire.readScalar>, Response<string>>>;
    type Strings = Assert<Equal<Reply<typeof client.wire.readStrings>, Response<string[]>>>;
    type Quoted = Assert<Equal<Reply<typeof client.wire.readJsonStrings>, Response<string[]>>>;
    type Rows = Assert<Equal<Reply<typeof client.wire.readJsonRows>, Response<string[][]>>>;
  `);

  const { createClient } = await vi.importActual<{
    createClient: CreateClient;
  }>(url);

  return createClient;
}

const plain = [
  ["a+b%2B", "a b+"],
  ["%E9%9B%AA%26", "雪&"],
] as const;

const stringsOnWire = [
  ["%22a+b%2B%22", '"a b+"'],
  ["%22%E9%9B%AA%26%22", '"雪&"'],
] as const;

const rowsOnWire = [
  ["%5B%22a+b%2B%22%2C%22x%22%5D", '["a b+","x"]'],
  ["%5B%22%E9%9B%AA%26%22%2C%22y%22%5D", '["雪&","y"]'],
] as const;

function* messages(media: string) {
  for (const [reader, pair] of Object.entries({
    Scalar: plain,
    Strings: plain,
    JsonStrings: stringsOnWire,
    JsonRows: rowsOnWire,
  })) {
    for (const [sequence, indices] of Object.entries(order)) {
      const items = indices.map((i) => (i === 0 ? pair[0] : pair[1]));
      yield { input: { Decode: [media, reader, sequence] }, reader, items };
    }
  }

  for (const valid of [false, true]) {
    const last = valid
      ? (["false", "false"] as const)
      : (["%5B", "["] as const);

    yield {
      input: { BadJson: [media, valid] },
      reader: "JsonStrings",
      items: [stringsOnWire[0], last],
    };
  }
}

function responseBytes(
  items: readonly (readonly [string, string])[],
  type: string,
  typed: boolean
) {
  if (type === form) {
    return items.map(([value]) => `v=${value}`).join("&");
  }

  const header = typed ? "Content-Type: application/json\r\n" : "";

  const partsOnWire = items.map(
    ([, value]) =>
      `--Named\r\nContent-Disposition: form-data; name="v"\r\n${header}\r\n${value}\r\n`
  );

  return `${partsOnWire.join("")}--Named--\r\n`;
}

function item(value: string | string[]) {
  if (Array.isArray(value)) {
    return token(values, JSON.stringify(value));
  }

  assert.include(["a b+", "雪&"], value);

  return token(values, value);
}

function decoded(body: Reply["body"], type: string) {
  if (body.kind === "invalid") {
    assert.notProperty(body, "data");

    if (body.cause instanceof z.core.$ZodError) {
      validationIssues(invalidType("string", "v", 1))(body);

      return "Schema";
    }

    if (body.cause instanceof SyntaxError) {
      return "Syntax";
    }

    assert.instanceOf(body.cause, TypeError);
    const format = type === form ? "URL-encoded" : "multipart";
    assert.strictEqual(
      body.cause.message,
      `Unexpected repeated ${format} field v`
    );

    return "Duplicate";
  }

  assert(body.kind === "decoded");
  assert.strictEqual(body.contentType, type);
  assert.deepStrictEqual(Object.keys(body.data), ["v"]);
  const { v } = body.data;

  return Array.isArray(v) ? { List: v.map(item) } : { Atom: item(v) };
}

async function replies(record: RecordStep) {
  const createClient = await readers();

  for (const [media, type] of Object.entries({
    UrlBody: form,
    MimeBody: multipart,
  })) {
    const contentType = type === form ? form : `${multipart}; boundary=Named`;
    const headers = { "Content-Type": contentType, "X-Revision": "named" };

    for (const { input, reader, items } of messages(media)) {
      const bytes = responseBytes(items, type, reader.startsWith("Json"));
      const hooks: string[] = [];
      const operationId = `read${reader}`;

      const { wire } = createClient({
        baseUrl: "https://wire.test",
        async fetch(request) {
          hooks.push("Fetch");
          assert.instanceOf(request, Request);
          assert.strictEqual(request.method, "GET");
          assert.strictEqual(request.url, `https://wire.test/${operationId}`);

          return await Promise.resolve(
            new Response(bytes, { status: 207, headers })
          );
        },
      });

      const read = wire[operationId];
      assert.isDefined(read);
      const reply = await read();
      expect(reply).toMatchObject({ status: 207, ok: true, match: "2XX" });
      expect([...reply.headers]).toStrictEqual([...new Headers(headers)]);
      record(input, decoded(reply.body, type), hooks);
    }
  }
}

describe("Encoding by name", () => {
  it.each(["pipeDelimited", "spaceDelimited"])(
    "rejects named fields whose literals cannot use %s",
    async (style) => {
      const type = ["array", "string"];
      const encoding = { style, explode: false };

      for (const declaration of [
        { type, enum: ["a", "b"] },
        { type, const: "a" },
        { type, const: ["a", "b"] },
        { type, const: { key: "a" } },
        { enum: [["a"], "b"] },
        { type, items: { const: "a" } },
        { type: ["array", "object"], const: [["a"]], items: text },
        { type, const: [[]] },
        { type, enum: [[{}]] },
        { type, items: { const: [] } },
        { type, items: { enum: [{}] } },
        { type, prefixItems: [text], items: strings },
        { type, prefixItems: [strings, text], minItems: 2 },
        { type, prefixItems: [strings], items: text, const: [["a"], ["b"]] },
        { const: [["a"], "b"] },
        { const: [{ key: ["a"] }] },
      ]) {
        for (const target of ["Form", "Query"] as const) {
          const post = operation(target, field(declaration, encoding));
          const source = doc({ openapi: "3.2.1", paths: { "/": { post } } });
          const location = target === "Form" ? "requestBody" : "parameters/0";
          await expect(Sta.generate({ source })).resolves.toMatchObject({
            ok: false,
            diagnostics: [
              {
                code: "INPUT_BODY",
                source: {
                  pointer: `/paths/~1/post/${location}/content/application~1x-www-form-urlencoded/encoding/v`,
                },
              },
            ],
          });
        }
      }
    }
  );

  it.each(["Form", "Query"] as const)(
    "omits an empty optional %s field but preserves array cardinality",
    async (target) => {
      const encoding = { style: "pipeDelimited", explode: false };
      const emptyFields = [{}, []];

      function optional(declaration: Raw) {
        const media = field(declaration, encoding);

        return operation(target, {
          ...media,
          schema: {
            type: "object",
            required: ["keep"],
            properties: { ...media.schema.properties, keep: text },
          },
        });
      }

      const send = await transport("3.2.1", [
        optional({ type: "object", const: {} }),
        optional({ type: "array", enum: [[]], items: false }),
        optional(rows),
      ]);

      function input(v: JsonValue) {
        const payload = { keep: "one", v };

        return target === "Form" ? { body: payload } : { query: payload };
      }

      for (const [index, value] of emptyFields.entries()) {
        const { request } = await send(index, input(value));
        assert.isDefined(request);
        expect(
          target === "Form"
            ? await request.text()
            : new URL(request.url).search.slice(1)
        ).toBe("keep=one");
      }

      const refused = await send(
        2,
        input([["first"], [], ["last"]]),
        "Expected one field named v per item"
      );

      expect(refused.hooks).toBe("");
    }
  );

  it("encodes a compatible object or one delimited value per outer array item", async () => {
    const row = ["a", "b"];
    const record = { key: "c" };
    const encoding = { style: "pipeDelimited", explode: false };

    const cases = [
      {
        declaration: { type: "array", prefixItems: [strings], items: false },
        v: [row],
        wire: "v=a%7Cb",
      },
      {
        declaration: {
          type: "array",
          prefixItems: [strings],
          items: text,
          const: [row],
        },
        v: [row],
        wire: "v=a%7Cb",
      },
      {
        declaration: { type: ["object", "array"], const: record, items: text },
        v: record,
        wire: "v=key%7Cc",
      },
      {
        declaration: { type: ["array", "string"], enum: ["no", [row, record]] },
        v: [row, record],
        wire: "v=a%7Cb&v=key%7Cc",
      },
    ];

    for (const target of ["Form", "Query"] as const) {
      const send = await transport(
        "3.2.1",
        cases.map(({ declaration }) =>
          operation(target, field(declaration, encoding))
        )
      );

      for (const [index, { v, wire }] of cases.entries()) {
        const { request } = await send(
          index,
          target === "Form" ? { body: { v } } : { query: { v } }
        );

        assert.isDefined(request);
        expect(
          target === "Form"
            ? await request.text()
            : new URL(request.url).search.slice(1)
        ).toBe(wire);
      }
    }
  });

  it("keeps flat literal arrays intact for query parameters and 3.1 form properties", async () => {
    const v = ["a", "b"];
    const schema = { type: ["array", "string"], const: v };
    const style = { style: "pipeDelimited", explode: false };

    const formClient = await transport("3.1.2", [
      operation("Form", field(schema, style)),
    ]);

    const queryClient = await transport("3.2.1", [
      { parameters: [{ name: "v", in: "query", schema, ...style }] },
    ]);

    const body = await formClient(0, { body: { v } });
    const query = await queryClient(0, { query: { v } });
    await expect(body.request?.text()).resolves.toBe("v=a%7Cb");
    expect(query.request?.url).toBe("https://wire.test/op0?v=a%7Cb");
  });

  it(
    "checks one encoded value per named array item",
    { timeout: 60_000 },
    async () => {
      const { trace, record } = parameterTrace();
      await requests(record);
      await replies(record);
      await expect(checkAllTransitions("named", trace)).resolves.toBe(162);
    }
  );
});
