import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import * as Sta from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import { compileConsumer } from "../consumer.ts";
import { doc, fetchModes, success } from "../support.ts";
import type { FetchMode } from "../support.ts";

type Value = string | boolean | number | bigint | null | Blob | string[];

const reply = (type: string, schema: Raw) => ({
  description: "Value",
  content: { [type]: { schema } },
});

async function consumer(
  mode: FetchMode,
  responses: Raw,
  example: string,
  schemas: Raw = {},
  options: Pick<Sta.GenerateOptions, "enumStyle" | "plugins"> = {}
) {
  const source = doc({
    openapi: "3.1.2",
    components: { schemas },
    paths: { "/items": { get: { operationId: "getValue", responses } } },
  });

  const result = success(
    await Sta.generate({
      source,
      ...(mode === "zod" && { validation: mode }),
      ...options,
    })
  );

  const path = await compileConsumer(
    result,
    `
      type Data<K> = Extract<Extract<api.GetValueResult, {match: K}>["body"], {kind: "decoded"}>["data"];
      export async function read(response: Response) {
        const {items} = api.createClient({baseUrl: "https://example.test", fetch: async () => response});
        const result = await items.getValue();
        if (result.body.kind !== "decoded") return result.body.kind;
        ${example}
      }
    `
  );

  const { read } = await vi.importActual<{
    read: (response: Response) => Promise<Value>;
  }>(pathToFileURL(path).href);

  return async (status: number, type: string, body: string) =>
    await read(
      new Response(body, { status, headers: { "content-type": type } })
    );
}

describe.each([false, true])("Zod with int64 enabled (%s)", (wide) => {
  it("checks multipleOf against the original integer digits", async () => {
    const json = "application/json";
    const integer = { type: "integer" };

    const get = await consumer(
      "zod",
      {
        200: reply(json, { ...integer, multipleOf: 2 }),
        201: reply(json, integer),
        ...(wide && { 202: reply(json, { ...integer, format: "int64" }) }),
        203: reply(json, { allOf: [integer, { multipleOf: 2 }] }),
      },
      `
        type Count = Assert<Equal<Data<"200">, number>>;
        return result.body.data;
      `
    );

    for (const status of [200, 203]) {
      for (const [wire, expected] of [
        ["3", "invalid"],
        ["9007199254740992.0", 2 ** 53],
        ["10000000000000000001.0", "invalid"],
        ["10000000000000000002.0", 1e19],
        ["9007199254740993.0", "invalid"],
        ["9.007199254740993e15", "invalid"],
      ] as const) {
        await expect(get(status, json, wire)).resolves.toBe(expected);
      }
    }

    for (const wire of ["9007199254740993.0", "9.007199254740993e15"]) {
      await expect(get(201, json, wire)).resolves.toBe(2 ** 53);
    }
  });
});

describe.each(fetchModes)("decoded response values (%s)", (mode) => {
  it("preserves leading U+FEFF in multipart form text and decodes JSON parts", async () => {
    const text = { type: "string" };
    const tags = { type: "array", items: text };

    const schema = {
      type: "object",
      properties: { title: text, tags, meta: text },
      required: ["title", "tags", "meta"],
    };

    const get = await consumer(
      mode,
      { 200: reply("multipart/form-data", schema) },
      `
        const { title, tags, meta } = result.body.data;
        return [title, ...tags, meta];
      `
    );

    const form = new FormData();
    form.set("title", "\uFEFFx");
    form.append("tags", "\uFEFF");
    form.append("tags", "\uFEFF\uFEFFy");
    const meta = new Blob(['\uFEFF"\uFEFFjson"'], { type: "application/json" });
    form.set("meta", meta, "");
    const response = new Response(form);
    const type = response.headers.get("content-type") ?? "";

    await expect(get(200, type, await response.text())).resolves.toStrictEqual([
      "\uFEFFx",
      "\uFEFF",
      "\uFEFF\uFEFFy",
      "\uFEFFjson",
    ]);
  });

  it("keeps matching strings before decoding other text alternatives", async () => {
    const text = "text/plain";

    const responses = {
      200: reply(text, { enum: ["one", 2] }),
      201: reply("text/*", {
        anyOf: [{ const: "ready" }, { type: "integer" }],
      }),
      202: reply("*/*", { enum: ["1", 1, "false", false, true] }),
      203: reply("application/xml", {
        oneOf: [
          { $ref: "#/components/schemas/Status" },
          { type: "integer", format: "int64" },
        ],
      }),
      206: reply(text, { type: ["string", "integer"] }),
      207: reply(text, { not: { not: { enum: ["one", 42] } } }),
      208: reply(text, {
        anyOf: [
          { not: { not: { const: "1" } } },
          { type: "integer", format: "int64" },
        ],
      }),
      209: reply(text, {
        anyOf: [{ not: { const: "1" } }, { type: "integer" }],
      }),
      210: reply(text, { type: "string", contentEncoding: "binary" }),
      211: reply(text, {
        type: ["string", "integer"],
        if: { contentEncoding: "binary" },
        else: { type: "integer" },
      }),
    };

    const get = await consumer(
      mode,
      responses,
      `
        type Finite = Assert<Equal<Data<"207">, "one" | 42>>;
        type Alternative = Assert<Equal<Data<"208">, "1" | bigint>>;
        if (result.match === "200" && result.body.kind === "decoded") {
          const value = result.body.data;
          return value === "one" ? value : value.toFixed(1);
        }
        return result.body.data;
      `,
      { Status: { enum: ["0", "1", "done"], not: { const: "1" } } }
    );

    for (const [status, type, wire, expected] of [
      [200, text, "2", "2.0"],
      [200, text, "one", "one"],
      [201, text, "2", 2],
      [201, text, "ready", "ready"],
      [202, text, "true", true],
      [202, text, "false", "false"],
      [202, text, "1", "1"],
      [203, "application/xml", "0", "0"],
      [203, "application/xml", "1", 1n],
      [203, "application/xml", "9007199254740993", 9_007_199_254_740_993n],
      [206, text, "42", "42"],
      [207, text, "42", 42],
      [207, text, "one", "one"],
      [208, text, "42", 42n],
      [208, text, "1", "1"],
      [209, text, "42", "42"],
      [210, text, "42", "42"],
      [211, text, "42", "42"],
    ] as const) {
      await expect(get(status, type, wire)).resolves.toBe(expected);
    }
  });

  it("uses string constraints to choose between text and other scalars", async () => {
    const text = "text/plain";
    const integer = { type: "integer" };
    const flag = { type: "boolean" };
    const code = { $ref: "#/components/schemas/Code" };

    const get = await consumer(
      mode,
      {
        200: reply(text, {
          anyOf: [{ type: "string", pattern: "^a" }, integer],
        }),
        201: reply("text/*", {
          oneOf: [code, { ...integer, format: "int64" }],
        }),
        202: reply(text, { type: ["boolean", "string"], minLength: 5 }),
        203: reply(text, {
          anyOf: [{ type: "string", not: { const: "false" } }, flag],
        }),
        206: reply("*/*", {
          if: { type: "string", maxLength: 1 },
          else: integer,
        }),
      },
      `
        type Count = Assert<Equal<Data<"200">, number | string>>;
        type Id = Assert<Equal<Data<"201">, bigint | string>>;
        type Flag = Assert<Equal<Data<"202">, boolean | string>>;
        return result.body.data;
      `,
      { Code: { type: "string", pattern: "^0" } }
    );

    for (const [status, wire, expected] of [
      [200, "42", 42],
      [200, "abc", "abc"],
      [201, "9007199254740993", 9_007_199_254_740_993n],
      [201, "0", "0"],
      [202, "true", true],
      [202, "false", "false"],
      [203, "false", false],
      [203, "true", "true"],
      [206, "42", 42],
      [206, "1", "1"],
    ] as const) {
      await expect(get(status, text, wire)).resolves.toBe(expected);
    }

    await expect(get(206, "application/json", "1")).resolves.toBe(1);
    await expect(get(206, "application/json", '"42"')).resolves.toBe(
      mode === "zod" ? "invalid" : "42"
    );
  });

  it("decodes opaque bytes as Blob even when the JSON value can only be null", async () => {
    const bytes = "application/octet-stream";
    const nil = { type: "null" };
    const ref = { $ref: "#/components/schemas/Nil" };

    const get = await consumer(
      mode,
      {
        200: reply(bytes, nil),
        201: reply("application/*", ref),
        202: reply(bytes, { enum: [null] }),
        203: reply(bytes, { const: null }),
        206: reply("application/json", ref),
        207: reply(bytes, { type: ["string", "null"] }),
      },
      `
        type Raw = Assert<Equal<Data<"200" | "202" | "203">, Blob>>;
        type Range = Assert<Equal<Data<"201">, Blob | null>>;
        type Json = Assert<Equal<Data<"206">, null>>;
        type Nullable = Assert<Equal<Data<"207">, Blob | null>>;
        return result.body.data;
      `,
      { Nil: nil }
    );

    for (const status of [200, 201, 202, 203, 207]) {
      const data = await get(status, bytes, "abc");
      expect(data).toBeInstanceOf(Blob);
      expect(data instanceof Blob && (await data.text())).toBe("abc");
    }

    await expect(get(201, "application/json", "null")).resolves.toBeNull();
    await expect(get(206, "application/json", "null")).resolves.toBeNull();
  });

  it("reserves Object when a plugin names inputs and enums", async () => {
    const json = "application/json";

    const item = {
      type: "object",
      properties: {
        id: { type: "integer" },
        constructor: { type: "string" },
        color: { $ref: "#/components/schemas/Color" },
      },
      required: ["id"],
    };

    const get = await consumer(
      mode,
      { 200: reply(json, item) },
      `
        const absent: Data<"200"> = {id: 1};
        const value = result.body.data.constructor;
        function unsafe(data: Data<"200">) {
          data.constructor?./*TS2339*/toUpperCase/*end*/();
        }
        return typeof value === "string" ? value.toUpperCase() : typeof value;
      `,
      { Color: { enum: ["red", "blue"] } },
      {
        enumStyle: "enum",
        plugins: [
          {
            name: "rename",
            proposeName: ({ role }) =>
              role === "input" || role === "model" ? "Object" : undefined,
          },
        ],
      }
    );

    await expect(get(200, json, '{"id":1}')).resolves.toBe("function");
    await expect(get(200, json, '{"id":1,"constructor":"a"}')).resolves.toBe(
      "A"
    );
  });

  it("requires narrowing when an omitted field exposes an inherited member", async () => {
    const json = "application/json";
    const text = { type: "string" };

    const properties = {
      id: { type: "integer" },
      constructor: text,
      toString: text,
      hasOwnProperty: text,
      valueOf: text,
      __lookupGetter__: text,
      ["__proto__"]: text,
      state: text,
      toLocaleString: { ...text, writeOnly: true },
    };

    const item = { type: "object", properties, required: ["id"] };

    const get = await consumer(
      mode,
      {
        200: reply(json, { $ref: "#/components/schemas/Object" }),
        201: reply(json, { ...item, required: ["id", "constructor"] }),
        202: reply(json, {
          ...item,
          properties: { ...properties, ["__proto__"]: { writeOnly: true } },
        }),
        203: reply(json, {
          ...item,
          properties: {
            ...properties,
            ["__proto__"]: { ...text, writeOnly: true },
          },
        }),
      },
      `
        type Item = Data<"200">;
        const absent: Item = {id: 1};
        const present: Item = {id: 1, constructor: "a", toString: "b", hasOwnProperty: "c", valueOf: "d", ["__proto__"]: "e"};
        const wrong: Item = {id: 1, /*TS2322*/constructor/*end*/: 2};
        const hidden: Item = {id: 1, /*TS2322*/toLocaleString/*end*/: "hidden"};
        const invalid: Data<"202"> = {id: 1, /*TS2322*/["__proto__"]/*end*/: {}};
        const omitted: Data<"203"> = {id: 1};
        const explicit: Data<"203"> = {id: 1, ["__proto__"]: {/*TS2322*/constructor/*end*/: "x"}};
        const forbidden: Data<"203"> = {id: 1, /*TS2322*/["__proto__"]/*end*/: "x"};
        if (result.match === "203" && result.body.kind === "decoded") {
          const /*TS2322*/missing/*end*/: undefined = result.body.data.__proto__;
          return result.body.data.__proto__?.constructor.name;
        }
        type Required = Assert<Equal<Data<"201">["constructor"], string>>;
        type State = Assert<Equal<Item["state"], string | undefined>>;
        function unsafe(data: Item) {
          data.constructor?./*TS2339*/toUpperCase/*end*/();
          data.toString?./*TS2339*/toUpperCase/*end*/();
          data.hasOwnProperty?./*TS2339*/toUpperCase/*end*/();
          data.valueOf?./*TS2339*/toUpperCase/*end*/();
          data.__lookupGetter__?./*TS2339*/toUpperCase/*end*/();
          data.__proto__?./*TS2339*/toUpperCase/*end*/();
        }
        const data = result.body.data;
        return [data.constructor, data.toString, data.hasOwnProperty, data.valueOf, data.__proto__]
          .map(value => typeof value === "string" ? value.toUpperCase() : typeof value);
      `,
      { Object: item }
    );

    const inherited = [
      "function",
      "function",
      "function",
      "function",
      "object",
    ];

    await expect(get(200, json, '{"id":1}')).resolves.toStrictEqual(inherited);
    await expect(
      get(
        200,
        json,
        '{"id":1,"constructor":"a","toString":"b","hasOwnProperty":"c","valueOf":"d","__proto__":"e"}'
      )
    ).resolves.toStrictEqual(["A", "B", "C", "D", "E"]);
    await expect(
      get(200, json, '{"id":1,"constructor":2}')
    ).resolves.toStrictEqual(
      mode === "zod" ? "invalid" : ["number", ...inherited.slice(1)]
    );
    await expect(get(201, json, '{"id":1}')).resolves.toStrictEqual(
      mode === "zod" ? "invalid" : inherited
    );
    await expect(get(203, json, '{"id":1}')).resolves.toBe("Object");
  });
});
