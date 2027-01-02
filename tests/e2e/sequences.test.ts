import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import * as Sta from "../../src/index.ts";
import type { JsonValue, Raw } from "../../src/ir.ts";
import type {
  CallOptions,
  ClientOptions,
  Decoded,
  HttpCase,
} from "../../src/runtime/types.ts";
import { consumerDiagnostics } from "../consumer.ts";
import type { FetchMode } from "../support.ts";
import { doc, fetchModes, generateForMode, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
import { runExample } from "./process.ts";

const lines = "application/x-ndjson";
const seq = "application/json-seq";
const sse = "text/event-stream";
const integer = { type: "integer" };
const int64 = { ...integer, format: "int64" };
const string = { type: "string" };

const dataOnly = {
  type: "object",
  required: ["data"],
  properties: { data: string },
  additionalProperties: false,
};

const item = { $ref: "#/components/schemas/Entry" };
const batch = { type: "array", minItems: 2, maxItems: 2 };

const withRetry = (retry: JsonValue) => ({
  type: "object",
  properties: { data: string, retry },
  required: ["data", "retry"],
});

const row = (properties: Raw) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
});

const alternatives = {
  anyOf: [
    row({ a: int64, b: integer, c: int64 }),
    row({ a: integer, b: int64, c: integer }),
  ],
};

const ordinary = row({ a: integer });

function requiredEventField(key: "event" | "id") {
  return {
    schema: { type: "array" },
    itemSchema: {
      ...dataOnly,
      required: ["data", key],
      properties: { data: string, [key]: string },
    },
  };
}

function source(type: string, media: JsonValue) {
  const content = { [type]: { $ref: "#/components/mediaTypes/Stream" } };

  return doc({
    openapi: "3.2.1",
    components: {
      schemas: {
        Entry: {
          type: "object",
          required: ["id", "token", "name"],
          properties: {
            id: { type: "integer", format: "int64", readOnly: true },
            token: { type: "string", writeOnly: true },
            name: { type: "string" },
          },
        },
      },
      mediaTypes: { Stream: media },
    },
    paths: {
      "/feed": {
        post: {
          operationId: "exchange",
          requestBody: { content },
          responses: { "2XX": { description: "Feed", content } },
        },
      },
    },
  });
}

type Exchange = (
  input: { body?: unknown },
  call?: CallOptions
) => Promise<
  HttpCase<"2XX", number, Decoded<string, AsyncIterable<unknown> | unknown[]>>
>;

async function client(
  type: string,
  media: JsonValue,
  response: BodyInit,
  mode: FetchMode = "zod"
) {
  const authorize = vi.fn<NonNullable<ClientOptions["authorize"]>>(() => ({}));
  const directory = await temporaryClientDirectory();
  await Sta.write(await generateForMode(source(type, media), mode), {
    directory,
  });

  const { createClient } = await vi.importActual<{
    createClient: (options: ClientOptions) => { feed: { exchange: Exchange } };
  }>(pathToFileURL(join(directory, "index.ts")).href);

  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
    new Response(response, {
      status: 201,
      headers: { "Content-Type": type, "X-Trace": "feed" },
    })
  );

  const { exchange } = createClient({
    baseUrl: "https://example.test",
    fetch,
    authorize,
  }).feed;

  return { exchange, fetch, authorize };
}

async function collect(stream: AsyncIterable<unknown> | unknown[]) {
  const values = [];

  for await (const value of stream) {
    values.push(value);
  }

  return values;
}

function open(text: string) {
  const cancel = vi.fn<() => void>();

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of new TextEncoder().encode(text)) {
        controller.enqueue(Uint8Array.of(byte));
      }
    },
    cancel,
  });

  return { stream, cancel };
}

function iterator(reply: Awaited<ReturnType<Exchange>>) {
  if (reply.body.kind !== "decoded" || Array.isArray(reply.body.data)) {
    throw new Error("Expected a decoded stream");
  }

  return reply.body.data[Symbol.asyncIterator]();
}

describe("OpenAPI 3.2 sequential media", () => {
  it.each(fetchModes)(
    "uses the referenced item schema in each direction and preserves int64 (%s)",
    async (mode) => {
      const { exchange, fetch } = await client(
        lines,
        { itemSchema: item },
        '{"name":"猫","id":9223372036854775807,"other":true}\r\n',
        mode
      );

      const reply = await exchange({ body: [{ name: "猫", token: "key" }] });
      const [request] = fetch.mock.calls[0] ?? [];
      await expect(new Request(request ?? "").text()).resolves.toBe(
        '{"name":"猫","token":"key"}\n'
      );

      if (reply.body.kind !== "decoded") {
        throw new Error("Expected decoded items");
      }

      await expect(collect(reply.body.data)).resolves.toStrictEqual([
        { name: "猫", id: 9_223_372_036_854_775_807n, other: true },
      ]);
    }
  );

  it.each([...fetchModes, "standalone"] as const)(
    "types the item and complete array independently (%s)",
    async (mode) => {
      const result = await generateForMode(
        source(lines, { itemSchema: item }),
        mode
      );

      await expect(
        consumerDiagnostics(
          result,
          `
    const body: api.ExchangeInput = {body: [{name:"cat",token:"auth"}]};
    // The write-only token is required in requests.
    const invalid: api.ExchangeInput = {body: [/*TS2741*/{name:"cat"}/*end*/]};
    declare const reply: api.ExchangeResult;
    if (reply.body.kind === "decoded") {
      for await (const record of reply.body.data) {
        const id: bigint = record.id;
        const name: string = record.name;
        const token: undefined = record.token;
      }
    }
    `
        )
      ).resolves.toStrictEqual([]);

      const complete = await generateForMode(
        source(seq, { schema: batch, itemSchema: integer }),
        mode
      );

      await expect(
        consumerDiagnostics(
          complete,
          `
    const body: api.ExchangeInput = {body:[1,2]};
    // Per-item schema forbids strings.
    const invalid: api.ExchangeInput = {body:[1,/*TS2322*/"2"/*end*/]};
    declare const reply: api.ExchangeResult;
    if (reply.body.kind === "decoded") {
      const items: number[] = reply.body.data;
      const first: number | undefined = reply.body.data[0];
    }
    `
        )
      ).resolves.toStrictEqual([]);
    }
  );

  it("skips schema checks by default but still rejects malformed NDJSON and releases the reader", async () => {
    const { stream, cancel } = open('{"id":3}\n{"id":\n');

    const { exchange } = await client(
      lines,
      { itemSchema: item },
      stream,
      "default"
    );

    const reader = iterator(
      await exchange({ body: [{ name: "missing token" }] })
    );

    await expect(reader.next()).resolves.toStrictEqual({
      done: false,
      value: { id: 3n },
    });
    await expect(reader.next()).rejects.toBeInstanceOf(SyntaxError);
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBeFalsy();
  });

  it("keeps complete sequence decoding and framing checks in the default client", async () => {
    const media = { schema: batch, itemSchema: int64 };
    const short = await client(lines, media, "9007199254740993\n", "default");
    await expect(short.exchange({})).resolves.toMatchObject({
      body: { kind: "decoded", data: [9_007_199_254_740_993n] },
    });

    const broken = await client(lines, media, "1\n2", "default");
    await expect(broken.exchange({})).resolves.toMatchObject({
      body: { kind: "invalid", cause: { name: "SyntaxError" } },
    });
  });

  it.each(fetchModes)(
    "selects the batch by an integer tag already decoded by itemSchema (%s)",
    async (mode) => {
      const variant = (kind: number, id: Raw) => ({
        type: "array",
        items: row({ kind: { const: kind }, id }),
      });

      const media = {
        itemSchema: row({ kind: int64 }),
        schema: { oneOf: [variant(1, int64), variant(2, integer)] },
      };

      const wide = await client(
        lines,
        media,
        '{"kind":1,"id":3}\n{"kind":1,"id":9007199254740993}\n',
        mode
      );

      await expect(wide.exchange({})).resolves.toMatchObject({
        body: {
          kind: "decoded",
          data: [
            { kind: 1n, id: 3n },
            { kind: 1n, id: 9_007_199_254_740_993n },
          ],
        },
      });

      const narrow = await client(lines, media, '{"kind":2,"id":3}\n', mode);

      await expect(narrow.exchange({})).resolves.toMatchObject({
        body: { kind: "decoded", data: [{ kind: 2n, id: 3 }] },
      });
    }
  );

  it("rejects itemSchema on non-sequential media at the referenced source", async () => {
    const result = await Sta.generate({
      source: source("application/json", { itemSchema: integer }),
    });

    expect(result).toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: "INPUT_ITEM_SCHEMA",
          source: { pointer: "/components/mediaTypes/Stream/itemSchema" },
        },
      ],
    });
  });

  it.each([lines, "application/jsonl", seq, "application/geo+json-seq"])(
    "frames %s and preserves false, null and zero",
    async (type) => {
      const prefix = type.endsWith("-seq") ? "\u001E" : "";
      const wire = `${prefix}false\n${prefix}null\n${prefix}0\n${prefix}"a\\nb"\n`;
      const { exchange, fetch } = await client(type, { schema: true }, wire);
      const values = [false, null, 0, "a\nb"];
      const reply = await exchange({ body: values });
      expect(reply.body).toStrictEqual({
        kind: "decoded",
        contentType: type,
        data: values,
      });
      const [request] = fetch.mock.calls[0] ?? [];
      const sent = new Request(request ?? "");
      expect(sent.headers.get("Content-Type")).toBe(type);
      expect(new Uint8Array(await sent.arrayBuffer())).toStrictEqual(
        new TextEncoder().encode(wire)
      );
    }
  );

  it("checks composed item schemas with no explicit array or item type", async () => {
    const media = {
      schema: { items: { anyOf: [integer, { type: "string" }] } },
      itemSchema: { allOf: [{ anyOf: [{ const: 1 }, { const: "two" }] }] },
    };

    const result = await pets({ source: source(lines, media) });
    await expect(
      consumerDiagnostics(
        result,
        `
        const input: api.ExchangeInput = { body: [1, "two"] };
        // The item constraints exclude other integers.
        const invalid: api.ExchangeInput = { body: [/*TS2322*/2/*end*/] };
        declare const result: api.ExchangeResult;
        if (result.body.kind === "decoded") {
          const values: (1 | "two")[] = result.body.data;
        }
        `
      )
    ).resolves.toStrictEqual([]);

    const { exchange, fetch, authorize } = await client(
      lines,
      media,
      '1\n"two"\n'
    );

    await expect(exchange({ body: [2] })).rejects.toThrow(TypeError);
    expect(fetch).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
    await expect(exchange({ body: [1, "two"] })).resolves.toMatchObject({
      body: { kind: "decoded", data: [1, "two"] },
    });
  });

  it("enforces a false item schema in both directions", async () => {
    const { exchange, fetch, authorize } = await client(
      lines,
      { itemSchema: false },
      "1\n"
    );

    await expect(exchange({ body: [1] })).rejects.toThrow(TypeError);
    expect(fetch).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();

    const reader = iterator(await exchange({ body: [] }));
    await expect(reader.next()).rejects.toMatchObject({
      issues: [{ path: [] }],
    });
  });

  it.each([
    { items: integer, itemSchema: int64 },
    { items: int64, itemSchema: integer },
  ])(
    "shares int64 across $items and $itemSchema",
    async ({ items, itemSchema }) => {
      const media = {
        schema: { type: "array", items: { ...items, minimum: 0 } },
        itemSchema: { ...itemSchema, maximum: 8 },
      };

      const result = await pets({ source: source(lines, media) });
      await expect(
        consumerDiagnostics(
          result,
          `
        const input: api.ExchangeInput = { body: [1n] };
        // The integer is represented by a bigint.
        const invalid: api.ExchangeInput = { body: [/*TS2322*/1/*end*/] };
        declare const result: api.ExchangeResult;
        if (result.body.kind === "decoded") {
          const values: bigint[] = result.body.data;
        }
        `
        )
      ).resolves.toStrictEqual([]);

      const { exchange, fetch } = await client(lines, media, "1\n");
      await expect(exchange({ body: [-1n] })).rejects.toThrow(TypeError);
      await expect(exchange({ body: [9n] })).rejects.toThrow(TypeError);
      await expect(exchange({ body: [1n] })).resolves.toMatchObject({
        body: { kind: "decoded", data: [1n] },
      });
      const [request] = fetch.mock.calls[0] ?? [];
      await expect(new Request(request ?? "").text()).resolves.toBe("1\n");
    }
  );

  it("applies itemSchema to the fields of a literal NDJSON item", async () => {
    const media = {
      schema: { type: "array", items: { const: { id: 1 } } },
      itemSchema: {
        type: "object",
        required: ["id"],
        properties: { id: int64 },
      },
    };

    const result = await pets({ source: source(lines, media) });
    await expect(
      consumerDiagnostics(
        result,
        `
      const input: api.ExchangeInput = { body: [{ id: 1n }] };
      // The conversion preserves the literal constraint.
      const invalid: api.ExchangeInput = { body: [{ /*TS2322*/id/*end*/: 2n }] };
      declare const reply: api.ExchangeResult;
      if (reply.body.kind === "decoded") {
        type Id = Assert<Equal<typeof reply.body.data[number]["id"], 1n>>;
      }
    `
      )
    ).resolves.toStrictEqual([]);
    const wire = '{"id":1}\n';
    const { exchange, fetch } = await client(lines, media, wire);
    await expect(exchange({ body: [{ id: 2n }] })).rejects.toThrow(TypeError);
    const body = [{ id: 1n }];
    await expect(exchange({ body })).resolves.toMatchObject({
      body: { kind: "decoded", data: body },
    });
    const [request] = fetch.mock.calls[0] ?? [];
    await expect(new Request(request ?? "").text()).resolves.toBe(wire);
  });

  it("projects mixed int64 prefixes at their own positions", async () => {
    const media = {
      schema: { ...batch, prefixItems: [int64], items: integer },
      itemSchema: { ...integer, minimum: 0 },
    };

    const result = await pets({ source: source(lines, media) });
    await expect(
      consumerDiagnostics(
        result,
        `
        const input: api.ExchangeInput = { body: [1n, 2] };
        // Only the first slot has an int64 format.
        const invalid: api.ExchangeInput = { body: [1n, /*TS2322*/2n/*end*/] };
        declare const result: api.ExchangeResult;
        if (result.body.kind === "decoded") {
          const values: [bigint, number] = result.body.data;
        }
        `
      )
    ).resolves.toStrictEqual([]);

    const { exchange } = await client(lines, media, "1\n2\n");
    await expect(exchange({ body: [-1n, 2] })).rejects.toThrow(TypeError);
    await expect(exchange({ body: [1n, -2] })).rejects.toThrow(TypeError);
    await expect(exchange({ body: [1n, 2] })).resolves.toMatchObject({
      body: { kind: "decoded", data: [1n, 2] },
    });
  });

  it("keeps a shared item constraint on both streamed and projected sequences", async () => {
    const itemSchema = { $ref: "#/components/schemas/Count" };

    const mediaTypes = {
      Mixed: {
        schema: { ...batch, prefixItems: [int64], items: integer },
        itemSchema,
      },
      Uniform: { schema: { type: "array", items: int64 }, itemSchema },
      Stream: { itemSchema },
    };

    const content = {
      [lines]: { $ref: "#/components/mediaTypes/Mixed" },
      "application/ndjson": { $ref: "#/components/mediaTypes/Uniform" },
      "application/jsonl": { $ref: "#/components/mediaTypes/Stream" },
    };

    const post = {
      operationId: "exchange",
      requestBody: { content },
      responses: { 200: { description: "Counts", content } },
    };

    const result = await pets({
      source: doc({
        openapi: "3.2.1",
        components: {
          mediaTypes,
          schemas: { Count: { ...integer, minimum: 0 } },
        },
        paths: { "/feed": { post } },
      }),
    });

    const inputs = `
      const mixed: api.ExchangeInput = { contentType: "application/x-ndjson", body: [1n, 2] };
      const uniform: api.ExchangeInput = { contentType: "application/ndjson", body: [1n, 2n] };
      const stream: api.ExchangeInput = { contentType: "application/jsonl", body: [1, 2] };
    `;

    const diagnostics = await consumerDiagnostics(
      result,
      `
      ${inputs}
      // The standalone item schema has no int64 projection.
      const /*TS2322*/invalid/*end*/: api.ExchangeInput = { contentType: "application/jsonl", body: [1n] };
      declare const reply: api.ExchangeResult;
      if (reply.body.kind === "decoded" && reply.body.contentType === "application/jsonl") {
        const values: AsyncIterable<number> = reply.body.data;
      }
    `
    );

    expect(diagnostics).toStrictEqual([]);
    const directory = await temporaryClientDirectory();
    await Sta.write(result, { directory });

    const { stdout } = await runExample(
      directory,
      `
      import assert from "node:assert/strict";
      import * as z from "zod/mini";
      import { createClient } from "./index.ts";
      import type * as api from "./index.ts";
      let wire = "1\\n2\\n";
      let calls = 0;
      const { exchange } = createClient({
        baseUrl: "https://example.test",
        fetch(input, init) {
          calls++;
          const type = new Request(input, init).headers.get("content-type");
          return new Response(wire, { headers: { "Content-Type": type } });
        },
      }).feed;
      ${inputs}

      function belowMinimum(error, input) {
        assert.ok(error instanceof z.core.$ZodError);
        assert.deepEqual(error.issues, [{
          code: "too_small",
          origin: input === uniform ? "bigint" : "number",
          path: input === mixed ? [1] : [],
          minimum: 0,
          inclusive: true,
          message: "Invalid input",
        }]);
        return true;
      }

      for (const input of [mixed, uniform, stream]) {
        const body = [input.body[0], -input.body[1]];
        await assert.rejects(exchange({ ...input, body }), error => {
          assert.ok(error instanceof TypeError);
          assert.equal(error.message, input === mixed ? "Invalid request body" : "Invalid request body item 1");
          return belowMinimum(error.cause, input);
        });
      }
      assert.equal(calls, 0);
      for (const input of [mixed, uniform]) {
        const { body } = await exchange(input);
        assert.deepEqual(body.data, input.body);
      }
      wire = "1\\n-1\\n";
      for (const input of [mixed, uniform]) {
        const { body } = await exchange(input);
        assert.equal(body.kind, "invalid");
        belowMinimum(body.cause, input);
      }
      const { body } = await exchange(stream);
      const records = body.data[Symbol.asyncIterator]();
      assert.deepEqual(await records.next(), { done: false, value: 1 });
      await assert.rejects(records.next(), error => belowMinimum(error, stream));
    `
    );

    expect(stdout).toBe("");
  });

  it.each([lines, "application/jsonl", seq])(
    "selects compatible integer representations across both schemas in %s",
    async (type) => {
      const wire = `${type === seq ? "\u001E" : ""}{"a":1,"b":9007199254740993,"c":3}\n`;
      const expected = [{ a: 1, b: 9_007_199_254_740_993n, c: 3 }];

      for (const [items, itemSchema] of [
        [ordinary, alternatives],
        [alternatives, ordinary],
      ] as const) {
        const media = { schema: { type: "array", items }, itemSchema };
        const { exchange, fetch } = await client(type, media, wire);
        const reply = await exchange({ body: expected });
        expect(reply.body).toStrictEqual({
          kind: "decoded",
          contentType: type,
          data: expected,
        });
        const [request] = fetch.mock.calls[0] ?? [];
        await expect(new Request(request ?? "").text()).resolves.toBe(wire);
      }
    }
  );

  it.each(fetchModes)(
    "keeps the number required by either sequence schema (%s)",
    async (mode) => {
      const choice = { anyOf: [ordinary, row({ a: int64 })] };

      for (const [items, itemSchema] of [
        [choice, ordinary],
        [ordinary, choice],
      ] as const) {
        const media = { schema: { type: "array", items }, itemSchema };
        const { exchange } = await client(lines, media, '{"a":42}\n', mode);
        const reply = await exchange({});
        expect(reply.body).toStrictEqual({
          kind: "decoded",
          contentType: lines,
          data: [{ a: 42 }],
        });
      }
    }
  );

  it("rejects conflicting item choices before sending or returning a complete sequence", async () => {
    const items = {
      anyOf: [row({ a: integer, b: integer }), row({ a: int64, b: int64 })],
    };

    const media = {
      schema: { type: "array", items },
      itemSchema: alternatives,
    };

    const { exchange, fetch, authorize } = await client(
      lines,
      media,
      '{"a":1,"b":2,"c":3}\n'
    );

    await expect(exchange({ body: [{ a: 1, b: 2, c: 3 }] })).rejects.toThrow(
      "Invalid request body"
    );
    expect(authorize).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    const reply = await exchange({});
    expect(reply.body).toMatchObject({
      kind: "invalid",
      cause: { issues: [{ path: [0] }] },
    });
  });

  it("preserves the raw token for both whole and item validators", async () => {
    const { exchange } = await client(
      lines,
      { schema: batch, itemSchema: { type: "integer", format: "int64" } },
      "9223372036854775807\n9223372036854775806\n"
    );

    const values = [9_223_372_036_854_775_807n, 9_223_372_036_854_775_806n];
    const reply = await exchange({ body: values });
    expect(reply.body).toStrictEqual({
      kind: "decoded",
      contentType: lines,
      data: values,
    });
  });

  it.each(["1\n", "1\n2\n3\n", '1\n"x"\n'])(
    "rejects a complete response that violates either schema with %j",
    async (wire) => {
      const { exchange } = await client(
        lines,
        { schema: batch, itemSchema: integer },
        wire
      );

      const reply = await exchange({});
      expect(reply).toMatchObject({
        status: 201,
        match: "2XX",
        ok: true,
        body: { kind: "invalid", cause: { issues: [{}] } },
      });
      expect(reply.headers.get("X-Trace")).toBe("feed");
    }
  );

  it.each([lines, seq, sse])(
    "rejects inherited sequence items in %s",
    async (type) => {
      const event = type === sse;
      const entry = event ? { data: "own" } : "own";

      const { exchange, fetch, authorize } = await client(
        type,
        {
          schema: { type: "array" },
          itemSchema: { type: event ? "object" : "string" },
        },
        ""
      );

      const sparse: unknown[] = [];
      sparse[1] = entry;
      const inherited: unknown[] = [];
      inherited[1] = entry;
      const get = vi.fn<() => typeof entry>(() => entry);
      Object.setPrototypeOf(inherited, Object.defineProperty([], 0, { get }));

      for (const body of [inherited, sparse, [undefined, entry]]) {
        await expect(exchange({ body })).rejects.toThrow(TypeError);
      }

      expect(get).not.toHaveBeenCalled();
      expect(authorize).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();

      const body = Object.assign([entry], {
        [Symbol.iterator]: () => ["other"].values(),
      });

      await exchange({ body });
      const [request] = fetch.mock.lastCall ?? [];
      const actual = await new Request(request ?? "").text();
      expect(actual).toContain("own");
    }
  );

  it("checks original and projected items and arrays before authorising or sending", async () => {
    const { exchange, fetch, authorize } = await client(
      lines,
      { schema: batch, itemSchema: integer },
      ""
    );

    for (const body of [[1], [1, 2, 3], [1, "two"], "x"]) {
      await expect(exchange({ body })).rejects.toThrow(TypeError);
    }

    expect(authorize).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("validates the serialised array and its individual items before sending", async () => {
    const other = await client(
      lines,
      {
        schema: {
          type: "array",
          items: {
            type: "object",
            properties: { v: { type: "integer", minimum: 1 } },
          },
        },
        itemSchema: { type: "object", required: ["v"] },
      },
      ""
    );

    await expect(
      other.exchange({ body: [{ v: 1 }, { v: 2, toJSON: () => ({}) }] })
    ).rejects.toMatchObject({ cause: { issues: [{ path: ["v"] }] } });
    await expect(
      other.exchange({ body: [{ v: 1 }, { v: 2, toJSON: () => ({ v: 0 }) }] })
    ).rejects.toMatchObject({
      cause: { issues: [{ code: "too_small", path: [1, "v"] }] },
    });
    expect(other.authorize).not.toHaveBeenCalled();
    expect(other.fetch).not.toHaveBeenCalled();
  });

  it("handles a pretty-printed JSON text across chunks, then rejects the second item", async () => {
    const { stream, cancel } = open(
      '\u001E\u001E{\n  "name":"猫}\\"[",\n  "id":12\n}\n\u001E{"id":3}\n'
    );

    const { exchange } = await client(seq, { itemSchema: item }, stream);
    const reply = await exchange({});
    const reader = iterator(reply);
    await expect(reader.next()).resolves.toMatchObject({
      value: { name: '猫}"[', id: 12n },
    });
    await expect(reader.next()).rejects.toMatchObject({
      issues: [{ path: ["name"] }],
    });
    expect(reply.headers.get("X-Trace")).toBe("feed");
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBeFalsy();
  });

  it.each([
    "1\n",
    "\u001Etrue",
    "\u001E123\u001E2\n",
    "\u001E{",
    "\u001E1 2\n",
  ])("refuses malformed or truncated JSON text sequence %j", async (wire) => {
    const { exchange } = await client(seq, { schema: {} }, wire);
    const reply = await exchange({});
    expect(reply.body).toMatchObject({
      kind: "invalid",
      cause: { name: "SyntaxError" },
    });
  });

  it("accepts a closed data-only SSE record without adding fields", async () => {
    const media = {
      schema: { type: "array", items: dataOnly },
      itemSchema: dataOnly,
    };

    const { exchange, fetch } = await client(sse, media, "data: just\n\n");
    const body = [{ data: "just" }];
    const reply = await exchange({ body });
    expect(reply.body).toStrictEqual({
      kind: "decoded",
      contentType: sse,
      data: body,
    });
    const [request] = fetch.mock.calls[0] ?? [];
    await expect(new Request(request ?? "").text()).resolves.toBe(
      "data: just\n\n"
    );

    const extra = await client(sse, media, "event: message\ndata: just\n\n");
    await expect(extra.exchange({})).resolves.toMatchObject({
      body: {
        kind: "invalid",
        cause: { issues: [{ code: "invalid_type", path: ["event"] }] },
      },
    });
  });

  it("matches the OpenAPI 3.2.1 event stream example when the schema excludes id", async () => {
    const media = {
      itemSchema: {
        ...dataOnly,
        required: ["data", "event"],
        properties: {
          data: string,
          event: { enum: ["addString", "addInt64", "addJSON"] },
          retry: integer,
        },
      },
    };

    const wire =
      "event: addString\ndata: This data is formatted\ndata: across two lines\nretry: 5\n\n" +
      "event: addInt64\ndata: 1234\nunknownField: this is ignored\n\n" +
      ': This is a comment\nevent: addJSON\ndata: {"foo": 42}\n\n';

    const body = [
      {
        event: "addString",
        data: "This data is formatted\nacross two lines",
        retry: 5,
      },
      { event: "addInt64", data: "1234" },
      { event: "addJSON", data: '{"foo": 42}' },
    ];

    const { exchange, fetch } = await client(sse, media, wire);
    const reply = await exchange({ body });

    if (reply.body.kind !== "decoded") {
      throw new Error("Expected a decoded event stream");
    }

    await expect(collect(reply.body.data)).resolves.toStrictEqual(body);
    const [request] = fetch.mock.calls[0] ?? [];
    await expect(new Request(request ?? "").text()).resolves.toBe(
      "event: addString\nretry: 5\ndata: This data is formatted\ndata: across two lines\n\n" +
        "event: addInt64\ndata: 1234\n\n" +
        'event: addJSON\ndata: {"foo": 42}\n\n'
    );
  });

  it.each(["event", "id"] as const)(
    "rejects omitted required SSE %s in both directions",
    async (key) => {
      const { exchange, fetch, authorize } = await client(
        sse,
        requiredEventField(key),
        "data: missing\n\n"
      );

      const failure = { issues: [{ code: "invalid_type", path: [key] }] };
      await expect(
        exchange({ body: [{ data: "missing" }] })
      ).rejects.toMatchObject({ cause: failure });
      expect(authorize).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      await expect(exchange({})).resolves.toMatchObject({
        body: { kind: "invalid", cause: failure },
      });
    }
  );

  it("preserves required SSE ids in the generated input and output types", async () => {
    const result = await pets({
      source: source(sse, requiredEventField("id")),
    });

    await expect(
      consumerDiagnostics(
        result,
        `
        const input: api.ExchangeInput = { body: [{id:"x", data:"one"}] };
        // This schema requires an explicit id for each input record.
        const invalid: api.ExchangeInput = { body: [{id:"x", data:"one"}, /*TS2322*/{data:"two"}/*end*/] };
        declare const reply: api.ExchangeResult;
        if (reply.body.kind === "decoded") {
          for (const event of reply.body.data) {
            const id: string = event.id;
            const data: string = event.data;
          }
        }
        `
      )
    ).resolves.toStrictEqual([]);
  });

  it("requires explicit input ids while accepting effective ids in the parsed response", async () => {
    const wire = "id: x\n\ndata: one\n\ndata: two\n\nid:\ndata: reset\n\n";

    const { exchange, fetch, authorize } = await client(
      sse,
      requiredEventField("id"),
      wire
    );

    const first = { id: "x", data: "one" };
    await expect(
      exchange({ body: [first, { data: "two" }] })
    ).rejects.toMatchObject({
      message: "Invalid request body item 1",
      cause: { issues: [{ code: "invalid_type", path: ["id"] }] },
    });
    expect(authorize).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();

    const body = [first, { id: "x", data: "two" }, { id: "", data: "reset" }];
    const reply = await exchange({ body });
    expect(reply.body).toStrictEqual({
      kind: "decoded",
      contentType: sse,
      data: body,
    });
    const [request] = fetch.mock.calls[0] ?? [];
    await expect(new Request(request ?? "").text()).resolves.toBe(
      "id: x\ndata: one\n\nid: x\ndata: two\n\nid: \ndata: reset\n\n"
    );
  });

  it("distinguishes absent, inherited and explicitly empty SSE fields", async () => {
    const wire =
      "\uFEFFid: first\nevent: ignored\nretry: 8\n\n" +
      "data\n\nid: second\nevent: before\nevent:\ndata: changed\n\n" +
      "id: bad\0value\ndata: kept\n\nid\nevent\ndata: cleared\n\n" +
      "data: missing\n\nid: third\n\nid:\n\ndata: reset\n\n";

    const { exchange } = await client(sse, { schema: true }, wire);
    const reply = await exchange({});
    expect(reply.body).toStrictEqual({
      kind: "decoded",
      contentType: sse,
      data: [
        { id: "first", data: "" },
        { id: "second", event: "", data: "changed" },
        { id: "second", data: "kept" },
        { id: "", event: "", data: "cleared" },
        { data: "missing" },
        { data: "reset" },
      ],
    });
  });

  it("checks inherited ids against the second item and the complete SSE array", async () => {
    const wire = "id: first\ndata: one\n\ndata: two\n\n";
    const body = [{ id: "first", data: "one" }, { data: "two" }];

    const second = {
      type: "object",
      if: { properties: { data: { const: "one" } } },
      else: dataOnly,
    };

    const array = { type: "array", prefixItems: [true, dataOnly] };

    for (const [media, path] of [
      [{ itemSchema: second, schema: { type: "array" } }, ["id"]],
      [{ schema: array }, [1, "id"]],
    ] as const) {
      const { exchange, fetch, authorize } = await client(sse, media, wire);
      const failure = { issues: [{ code: "invalid_type", path }] };
      await expect(exchange({ body })).rejects.toMatchObject({
        cause: failure,
      });
      expect(authorize).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      await expect(exchange({})).resolves.toMatchObject({
        body: { kind: "invalid", cause: failure },
      });
    }
  });

  it("parses SSE fields before validation and never dispatches partial data at EOF", async () => {
    const media = {
      schema: { type: "array", minItems: 2 },
      itemSchema: {
        type: "object",
        required: ["data"],
        properties: { data: string, event: { const: "edit" }, retry: integer },
      },
    };

    const wire =
      '\uFEFF: hello\r\nid: 42\r\nevent: edit\r\nretry: 003\r\nretry: -2\r\nother: x\r\ndata: {"x":\r\ndata: 1}\r\n\r\nid: bad\0id\nretry: 3.5\ndata\n\ndata: missing\n';

    const { exchange, fetch } = await client(sse, media, wire);

    const body = [
      { id: "42", event: "edit", retry: 3, data: '{"x":\n1}' },
      { data: "" },
    ];

    const reply = await exchange({ body });
    expect(reply.body).toStrictEqual({
      kind: "decoded",
      contentType: sse,
      data: [body[0], { id: "42", data: "" }],
    });
    const [request] = fetch.mock.calls[0] ?? [];
    await expect(new Request(request ?? "").text()).resolves.toBe(
      'id: 42\nevent: edit\nretry: 3\ndata: {"x":\ndata: 1}\n\ndata: \n\n'
    );
  });

  it.each(fetchModes)(
    "streams SSE records before EOF and releases the reader on return (%s)",
    async (mode) => {
      const { stream, cancel } = open("data: 猫\r\ndata: 🐾\r\n\r\n");
      const { exchange } = await client(sse, {}, stream, mode);
      const reader = iterator(await exchange({}));
      await expect(reader.next()).resolves.toStrictEqual({
        done: false,
        value: { data: "猫\n🐾" },
      });
      await reader.return?.();
      expect(cancel).toHaveBeenCalledOnce();
      expect(stream.locked).toBeFalsy();
    }
  );

  it.each(fetchModes)("aborts a pending stream read (%s)", async (mode) => {
    const { stream, cancel } = open("");

    const { exchange } = await client(
      lines,
      { itemSchema: integer },
      stream,
      mode
    );

    const controller = new AbortController();
    const reader = iterator(await exchange({}, { signal: controller.signal }));
    const pending = reader.next();
    controller.abort();
    await expect(pending).rejects.toBe(controller.signal.reason);
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBeFalsy();
  });

  it.each([true, false])(
    "cancels on iterator return (pending read=%s)",
    async (pending) => {
      const { stream, cancel } = open("");
      const { exchange } = await client(lines, { itemSchema: integer }, stream);
      const reader = iterator(await exchange({}));
      const read = pending ? reader.next() : undefined;
      await reader.return?.();
      await expect(read ?? reader.next()).resolves.toMatchObject({
        done: true,
      });
      expect(cancel).toHaveBeenCalledOnce();
      expect(stream.locked).toBeFalsy();
    }
  );

  it("bounds complete sequences even for an unconstrained schema", async () => {
    const { exchange } = await client(
      lines,
      { schema: true },
      "0\n".repeat(100_001)
    );

    await expect(exchange({})).resolves.toMatchObject({
      body: { kind: "invalid", cause: { name: "RangeError" } },
    });
  });

  it("validates complete sequences without an item schema", async () => {
    const { exchange, fetch, authorize } = await client(
      seq,
      { schema: { type: "array", items: integer } },
      "\u001E1\n\u001Efalse\n"
    );

    await expect(exchange({ body: ["wrong"] })).rejects.toMatchObject({
      cause: { issues: [{ code: "invalid_type", path: [0] }] },
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
    await expect(exchange({ body: [1] })).resolves.toMatchObject({
      body: {
        kind: "invalid",
        cause: { issues: [{ code: "invalid_type", path: [1] }] },
      },
    });
  });

  it("checks the parsed SSE record at each read and releases the stream on failure", async () => {
    const { stream, cancel } = open(
      "event: create\ndata: 1\n\nevent: remove\ndata: 2\n\n"
    );

    const { exchange } = await client(
      sse,
      {
        itemSchema: {
          type: "object",
          required: ["event"],
          properties: { event: { const: "create" } },
        },
      },
      stream
    );

    const reader = iterator(await exchange({}));
    await expect(reader.next()).resolves.toMatchObject({
      value: { event: "create", data: "1" },
    });
    await expect(reader.next()).rejects.toMatchObject({
      issues: [{ path: ["event"] }],
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBeFalsy();
  });

  it("rejects invalid SSE fields and validates the projected event before hooks", async () => {
    const { exchange, fetch, authorize } = await client(
      sse,
      {
        itemSchema: {
          type: "object",
          required: ["event"],
          properties: { event: { const: "create" } },
        },
      },
      ""
    );

    for (const fields of [
      { event: "create", id: "line\nbreak" },
      { event: "create", retry: 1.2 },
      { event: "create", data: "a\rb" },
      { data: "missing event" },
    ]) {
      await expect(
        exchange({ body: [{ data: "ok", ...fields }] })
      ).rejects.toThrow(TypeError);
    }

    expect(fetch).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
  });

  it("keeps a complete JSON line before malformed UTF-8 in the same chunk", async () => {
    const { exchange } = await client(
      lines,
      {},
      Uint8Array.of(49, 10, 255, 10)
    );

    const reader = iterator(await exchange({}));
    await expect(reader.next()).resolves.toMatchObject({ value: 1 });
    await expect(reader.next()).rejects.toThrow(TypeError);
  });

  it("allows CR as JSON Lines whitespace but not inside a JSON string", async () => {
    const { exchange } = await client(
      "Application/JSONL; charset=utf-8",
      { itemSchema: true },
      '{"a":\r1}\r\n"a\rb"\n'
    );

    const reader = iterator(await exchange({}));
    await expect(reader.next()).resolves.toMatchObject({ value: { a: 1 } });
    await expect(reader.next()).rejects.toThrow(SyntaxError);
  });

  it("requires a final LF for the NDJSON alias with parameters", async () => {
    const type = "Application/NDJSON; charset=utf-8";

    const { exchange } = await client(
      type,
      { itemSchema: true },
      '"a\\rb"\r\n0'
    );

    const reader = iterator(await exchange({}));
    await expect(reader.next()).resolves.toMatchObject({ value: "a\rb" });
    await expect(reader.next()).rejects.toMatchObject({
      name: "SyntaxError",
      message: "Missing final newline in NDJSON",
    });

    const complete = await client(type, { schema: true }, '{"a":\r1}\n');
    await expect(complete.exchange({})).resolves.toMatchObject({
      body: {
        kind: "invalid",
        cause: {
          name: "SyntaxError",
          message: "Unexpected carriage return in JSON line",
        },
      },
    });
  });

  it("accepts an optional final JSONL newline and self-delimited JSON text sequences", async () => {
    const jsonl = await client(
      "application/jsonl",
      { schema: true },
      "null\n0"
    );

    const records = await client(
      "application/vnd.example+json-seq",
      { schema: true },
      '\u001E1\n  \n\u001E{}\u001E"end"'
    );

    await expect(jsonl.exchange({})).resolves.toMatchObject({
      body: { kind: "decoded", data: [null, 0] },
    });
    await expect(records.exchange({})).resolves.toMatchObject({
      body: { kind: "decoded", data: [1, {}, "end"] },
    });
  });

  it("checks the complete byte budget before parsing records", async () => {
    const { exchange } = await client(
      lines,
      { schema: {} },
      new Uint8Array(16 * 1024 * 1024 + 1)
    );

    await expect(exchange({})).resolves.toMatchObject({
      body: {
        kind: "invalid",
        cause: {
          name: "RangeError",
          message: "Response sequence exceeds its size limit",
        },
      },
    });
  });

  it("can send an event with the int64 retry returned by the iterator", async () => {
    const media = { itemSchema: withRetry(int64) };

    const result = await pets({ source: source(sse, media) });
    await expect(
      consumerDiagnostics(
        result,
        `
      const input: api.ExchangeInput = { body: [{ data: "ok", retry: 1n }] };
      // This schema projects the delay to bigint.
      const bad: api.ExchangeInput = { body: [{ data: "ok", /*TS2322*/retry/*end*/: 1 }] };
      declare const reply: api.ExchangeResult;
      if (reply.body.kind === "decoded") {
        for await (const event of reply.body.data) {
          type Delay = Assert<Equal<typeof event.retry, bigint>>;
          await api.createClient().feed.exchange({ body: [event] });
        }
      }
    `
      )
    ).resolves.toStrictEqual([]);
    const wire = "retry: 1\ndata: ok\n\n";
    const { exchange, fetch } = await client(sse, media, wire);
    const reader = iterator(await exchange({}));
    const first = await reader.next();
    const value: unknown = first.value;
    expect(value).toStrictEqual({ data: "ok", retry: 1n });
    await reader.return?.();

    for (const retry of [-1n, 9_007_199_254_740_992n]) {
      await expect(exchange({ body: [{ data: "ok", retry }] })).rejects.toThrow(
        "non-negative safe integer"
      );
    }

    expect(fetch).toHaveBeenCalledOnce();
    fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await exchange({
      body: [value, { data: "last", retry: 9_007_199_254_740_991n }],
    });
    const [request] = fetch.mock.calls[1] ?? [];
    await expect(new Request(request ?? "").text()).resolves.toBe(
      `${wire}retry: 9007199254740991\ndata: last\n\n`
    );
  });

  it.each([
    {},
    { itemSchema: { type: "object", properties: { data: string } } },
  ])(
    "keeps the default SSE fields when retry has no schema (%j)",
    async (media) => {
      const result = await pets({ source: source(sse, media) });

      await expect(
        consumerDiagnostics(
          result,
          `
        const input: api.ExchangeInput = { body: [{data:"hi"}] };
        // Only an int64 schema projects retry to bigint.
        const delay: api.ExchangeInput = { body: [{data:"hi", /*TS2322*/retry/*end*/: 1n}] };
        // Event data stays a string.
        const invalid: api.ExchangeInput = { body: [{/*TS2322*/data/*end*/:42}] };
        declare const reply: api.ExchangeResult;
        if (reply.body.kind === "decoded") {
          for await (const event of reply.body.data) {
            const data: string = event.data;
            const name: string | undefined = event.event;
            const id: string | undefined = event.id;
            // Event names are optional without a required field.
            const /*TS2322*/requiredName/*end*/: string = event.event;
            // The stream may never set an ID.
            const /*TS2322*/requiredId/*end*/: string = event.id;
            const retry: number | undefined = event.retry;
          }
        }
        `
        )
      ).resolves.toStrictEqual([]);
    }
  );

  it("retains each position's retry type when the complete SSE schema is a tuple", async () => {
    const media = {
      schema: {
        type: "array",
        prefixItems: [withRetry(int64), withRetry(integer)],
        minItems: 2,
        items: false,
      },
    };

    const result = await pets({ source: source(sse, media) });
    await expect(
      consumerDiagnostics(
        result,
        `
      const input: api.ExchangeInput = { body: [{ data: "a", retry: 1n }, { data: "b", retry: 2 }] };
      declare const reply: api.ExchangeResult;
      if (reply.body.kind === "decoded") {
        const [first, second] = reply.body.data;
        type First = Assert<Equal<typeof first.retry, bigint>>;
        type Second = Assert<Equal<typeof second.retry, number>>;
      }
    `
      )
    ).resolves.toStrictEqual([]);
  });

  it.each([false, true])(
    "counts the LF in an SSE record, including across chunks (split %s)",
    async (split) => {
      const prefix = "data: ok\r\n";
      const limit = 1024 * 1024;
      const comment = ":".padEnd(limit - prefix.length - 2, "x");
      const exact = `${prefix}${comment}\n\n`;
      const oversized = `${prefix}${comment}x\n\n`;

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          // An LF after dispatch on CR must not count towards the next event.
          controller.enqueue(encoder.encode(`data: first\r\n\r\n${exact}`));
          const bytes = encoder.encode(oversized);

          if (split) {
            controller.enqueue(bytes.subarray(0, prefix.length - 1));
            controller.enqueue(bytes.subarray(prefix.length - 1));
          } else {
            controller.enqueue(bytes);
          }

          controller.close();
        },
      });

      const { exchange } = await client(sse, {}, stream);
      const reader = iterator(await exchange({}));
      await expect(reader.next()).resolves.toMatchObject({
        value: { data: "first" },
      });
      await expect(reader.next()).resolves.toMatchObject({
        value: { data: "ok" },
      });
      await expect(reader.next()).rejects.toThrow(
        "Response record exceeds its size limit"
      );
    }
  );

  it("bounds an unterminated record without waiting for EOF", async () => {
    const cancel = vi.fn<() => void>();

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024 + 1));
      },
      cancel,
    });

    const { exchange } = await client(lines, {}, stream);
    const reader = iterator(await exchange({}));
    await expect(reader.next()).rejects.toThrow(RangeError);
    expect(cancel).toHaveBeenCalledOnce();
  });
});
