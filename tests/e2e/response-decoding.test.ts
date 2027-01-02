import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import type { Raw } from "../../src/ir.ts";
import type { DecodedBody, HttpCase } from "../../src/runtime/types.ts";
import { compileConsumer } from "../consumer.ts";
import type { FetchMode } from "../support.ts";
import { doc, fetchModes, generateForMode } from "../support.ts";

const response = (schema: Raw, type = "text/plain") => ({
  description: "Result",
  content: { [type]: { schema } },
});

const flag = { type: "boolean" };
const count = { type: "integer" };
const wide = { ...count, format: "int64" };
const list = { type: "array", items: count };

const collection = (item: Raw, value: Raw) => ({
  oneOf: [
    { type: "array", items: item },
    { type: "object", additionalProperties: value },
  ],
});

const record = { type: "object", properties: { id: count } };
const code = { $ref: "#/components/schemas/Code" };

const tag = (name: string) => ({ $ref: `#/components/schemas/${name}` });

const repository = {
  type: "object",
  required: ["id", "url"],
  properties: { id: wide, url: { type: "string" } },
};

const projectItem = {
  oneOf: [
    {
      type: "object",
      required: ["id", "base"],
      properties: {
        id: wide,
        base: {
          type: "object",
          required: ["repo"],
          properties: { repo: tag("Repository") },
        },
      },
    },
    {
      type: "object",
      required: ["id", "title"],
      properties: { id: count, title: { type: "string" } },
    },
  ],
};

const reviewRule = {
  anyOf: [
    { type: "object", required: ["id"], properties: { id: count } },
    {
      type: "object",
      properties: {
        reviewers: {
          type: "array",
          items: {
            type: "object",
            properties: { reviewer: { anyOf: [tag("User"), tag("Team")] } },
          },
        },
      },
    },
  ],
};

const variant = (kind: Raw, id: Raw) => ({
  type: "object",
  required: ["kind", "id"],
  properties: { kind, id },
});

const splitVariant = (kind: Raw, id: Raw) => ({
  allOf: [
    { type: "object", required: ["kind"], properties: { kind } },
    { type: "object", required: ["id"], properties: { id } },
  ],
});

function taggedIds(small: Raw, large: Raw) {
  return response(
    { oneOf: [variant(small, count), variant(large, wide)] },
    "application/json"
  );
}

const exactTag = (kind: Raw) =>
  response(
    { oneOf: [variant(kind, wide), variant(wide, count)] },
    "application/json"
  );

const source = doc({
  openapi: "3.1.2",
  info: { title: "Decoding", version: "1" },
  components: {
    schemas: {
      Repository: repository,
      User: {
        type: "object",
        required: ["id", "login"],
        properties: { id: wide, login: { type: "string" } },
      },
      Team: {
        type: "object",
        required: ["id", "slug"],
        properties: { id: count, slug: { type: "string" } },
      },
      LongCode: { ...wide, enum: [3, 4] },
      ShortCode: { ...count, enum: [5, 6] },
      ShortList: { type: "array", items: wide, maxItems: 1 },
      Code: {
        type: "integer",
        enum: [1, 2],
        anyOf: [{ format: "int64" }, { const: 2 }],
      },
    },
  },
  paths: {
    "/items": {
      get: {
        operationId: "read",
        responses: {
          200: response(flag),
          201: response(count),
          202: response(wide),
          203: response(record),
          206: response(list),
          207: response({ anyOf: [flag, count, record] }),
          208: response({ type: ["integer", "string"] }),
          209: response(code, "application/json"),
          210: response({ type: "array", items: code }, "application/json"),
          211: response(code),
          212: response({ type: "null" }),
          213: response(
            {
              anyOf: [
                { $ref: "#/components/schemas/LongCode" },
                { $ref: "#/components/schemas/ShortCode" },
              ],
            },
            "application/json"
          ),
          214: response({ type: "number" }),
          215: response({ type: ["integer", "null"] }),
          216: response({ type: "object" }, "application/json"),
          217: response(
            {
              type: "array",
              items: {
                anyOf: [
                  { $ref: "#/components/schemas/User" },
                  { $ref: "#/components/schemas/Team" },
                ],
              },
            },
            "application/json"
          ),
          218: response(collection(wide, count), "application/json"),
          219: response(collection(count, wide), "application/json"),
          220: response(
            { $ref: "#/components/schemas/User" },
            "application/json"
          ),
          221: exactTag({ type: "integer", enum: [2 ** 53] }),
          222: exactTag({ const: 2 ** 53 }),
          223: response(projectItem, "application/json"),
          224: response(reviewRule, "application/json"),
          225: taggedIds(
            { const: { flags: ["short"] } },
            { const: { flags: ["long"] } }
          ),
          226: taggedIds({ const: 0.5 }, count),
          227: taggedIds({ type: "number" }, count),
          228: response(
            {
              oneOf: [tag("ShortList"), { ...list, minItems: 2 }],
            },
            "application/json"
          ),
          229: taggedIds({ maxItems: 1 }, { minItems: 2 }),
          230: response(tag("ShortList"), "application/json"),
          231: response(
            {
              type: "object",
              properties: { count },
              patternProperties: { "^n-.$": count },
              additionalProperties: wide,
            },
            "application/json"
          ),
          232: response(
            { type: "array", contains: { ...wide, minimum: 0 } },
            "application/json"
          ),
          233: response(
            {
              type: "object",
              dependentSchemas: { flag: { properties: { id: wide } } },
            },
            "application/json"
          ),
          234: response(
            {
              type: "array",
              allOf: [{ prefixItems: [count] }],
              contains: { const: 2 },
              unevaluatedItems: wide,
            },
            "application/json"
          ),
          235: response(
            {
              type: "object",
              allOf: [record],
              unevaluatedProperties: wide,
            },
            "application/json"
          ),
          236: response(
            {
              type: "object",
              properties: { id: wide },
              required: ["id"],
              patternProperties: { "^id": { type: "number" } },
            },
            "application/json"
          ),
          237: taggedIds(
            { enum: ["b", "abc"] },
            { type: "string", pattern: "^a", not: { const: "abc" } }
          ),
          238: response(
            { anyOf: [wide, { const: 1 }], not: { const: 0 } },
            "application/json"
          ),
          239: response({ ...list, contains: wide }, "application/json"),
          240: response(
            { type: "array", contains: { anyOf: [wide, { const: 1 }] } },
            "application/json"
          ),
          241: response(
            {
              type: "array",
              contains: {
                type: "object",
                required: ["a", "b"],
                anyOf: [
                  { properties: { a: count, b: wide } },
                  { properties: { a: wide, b: count } },
                ],
              },
            },
            "application/json"
          ),
          242: response(
            {
              type: "object",
              patternProperties: { "^id": { type: "number" } },
              dependentSchemas: {
                flag: { properties: { id: { anyOf: [wide, { const: 1 }] } } },
              },
            },
            "application/json"
          ),
          243: response(
            { ...list, oneOf: [{ items: wide }, { maxItems: 1 }] },
            "application/json"
          ),
          244: response(
            { type: "array", items: { anyOf: [wide, count] } },
            "application/json"
          ),
        },
      },
    },
  },
});

type Read = (
  status: number,
  value: string
) => Promise<HttpCase<string, number, DecodedBody>["body"]>;

async function consumer(mode: FetchMode) {
  const result = await generateForMode(source, mode);

  const path = await compileConsumer(
    result,
    `
      type Data<K> = Extract<Extract<api.ReadResult, { match: K }>["body"], { kind: "decoded" }>["data"];
      type Flag = Assert<Equal<Data<"200">, boolean>>;
      type Count = Assert<Equal<Data<"201">, number>>;
      type Wide = Assert<Equal<Data<"202">, bigint>>;
      type Structured = Assert<Equal<Data<"203" | "206" | "212">, never>>;
      type Mixed = Assert<Equal<Data<"207">, number | boolean>>;
      type Literal = Assert<Equal<Data<"209" | "211">, 1n | 2>>;
      type Nested = Assert<Equal<Data<"210">, (1n | 2)[]>>;
      type Choices = Assert<Equal<Data<"213">, 3n | 4n | 5 | 6>>;
      type Users = Assert<Equal<Data<"217">, (api.User | api.Team)[]>>;
      type Nullable = Assert<Equal<Data<"215">, number>>;
      type NamedCount = Assert<Equal<Data<"231">["count"], number | undefined>>;

      export async function read(status: number, value: string) {
        const { items } = api.createClient({
          baseUrl: "https://example.test",
          fetch: async () => new Response(value, {
            status,
            headers: { "content-type": status >= 216 || [209, 210, 213].includes(status) ? "application/json" : "text/plain" }
          }),
        });
        const {body} = await items.read();
        return body;
      }
    `
  );

  return await vi.importActual<{ read: Read }>(pathToFileURL(path).href);
}

const formType = "application/x-www-form-urlencoded";

function formSource(openapi: string) {
  const schema = { $ref: "#/components/schemas/Entry" };

  const encoding =
    openapi === "3.2.1" ? {} : { name: { contentType: "application/json" } };

  const post = {
    operationId: "exchange",
    requestBody: { required: true, content: { [formType]: { schema } } },
    responses: {
      200: {
        description: "Object",
        content: { [formType]: { schema, encoding } },
      },
      201: response(count, formType),
      202: { description: "Raw", content: { [formType]: {} } },
    },
  };

  const Entry = {
    type: "object",
    required: ["id", "name", "active", "tags"],
    properties: {
      id: wide,
      name: { type: "string" },
      active: flag,
      tags: { type: "array", items: { type: "string" } },
    },
  };

  return doc({
    openapi,
    components: { schemas: { Entry } },
    paths: { "/forms": { post } },
  });
}

describe.each(fetchModes)("URL-encoded responses (%s)", (mode) => {
  it.each(["3.0.4", "3.1.2", "3.2.1"])(
    "round-trips typed fields and preserves raw text in %s",
    async (openapi) => {
      const result = await generateForMode(formSource(openapi), mode);

      const path = await compileConsumer(
        result,
        `
      type Data<K> = Extract<Extract<api.ExchangeResult, { match: K }>["body"], { kind: "decoded" }>["data"];
      type ObjectReply = Assert<Equal<Data<"200">, api.Entry>>;
      type Scalar = Assert<Equal<Data<"201">, number>>;
      type Raw = Assert<Equal<Data<"202">, string>>;
      export async function read(status: number, value?: string) {
        const {forms} = api.createClient({
          baseUrl: "https://wire.test",
          fetch: async (request, init) => new Response(value ?? await new Request(request, init).text(), {
            status, headers: {"content-type": "application/x-www-form-urlencoded; charset=utf-8"},
          }),
        });
        const {body} = await forms.exchange({body:{
          id: 9007199254740993n, name: "Alice + Bob", active: true, tags: ["a", "b"]
        }});
        return body;
      }
    `
      );

      const { read } = await vi.importActual<{
        read: (status: number, value?: string) => ReturnType<Read>;
      }>(pathToFileURL(path).href);

      await expect(read(200)).resolves.toStrictEqual({
        kind: "decoded",
        contentType: formType,
        data: {
          id: 9_007_199_254_740_993n,
          name: "Alice + Bob",
          active: true,
          tags: ["a", "b"],
        },
      });
      await expect(read(200, "id=%ZZ")).resolves.toMatchObject({
        kind: "invalid",
      });
      await expect(read(201, "42")).resolves.toMatchObject({
        kind: "decoded",
        data: 42,
      });
      await expect(read(202, "id=42+1")).resolves.toMatchObject({
        kind: "decoded",
        data: "id=42+1",
      });
    }
  );
});

describe.each(fetchModes)("Fetch response decoding (%s)", (mode) => {
  it.each(["3.0.3", "3.1.2"])(
    "selects the integer representation by enum and literal tags in %s",
    async (openapi) => {
      const choices =
        openapi === "3.0.3"
          ? taggedIds(
              { type: "boolean", enum: [false] },
              { type: "boolean", enum: [true] }
            )
          : taggedIds({ const: false }, { const: true });

      const sourceWithTags = doc({
        openapi,
        info: { title: "Tags", version: "1" },
        components: {
          schemas: {
            Both: { type: "string", enum: ["tiny", "small", "large"] },
            Narrow: splitVariant(tag("Small"), count),
            Wide: splitVariant(tag("Large"), wide),
            Small: { type: "string", enum: ["small", "tiny"] },
            Large:
              openapi === "3.0.3"
                ? { type: "string", enum: ["large"] }
                : { const: "large" },
          },
        },
        paths: {
          "/items": {
            get: {
              operationId: "read",
              responses: {
                200: taggedIds(
                  { type: "string", enum: ["small"] },
                  { type: "string", enum: ["large"] }
                ),
                201: taggedIds(tag("Small"), tag("Large")),
                202: taggedIds(
                  { type: "integer", enum: [1, 2] },
                  { type: "integer", enum: [3] }
                ),
                203: choices,
                206: response(
                  { oneOf: [tag("Wide"), tag("Narrow")] },
                  "application/json"
                ),
                207: response(
                  {
                    oneOf: [
                      { ...variant(tag("Small"), count), required: ["id"] },
                      { ...variant(tag("Large"), wide), required: ["id"] },
                    ],
                  },
                  "application/json"
                ),
                208: taggedIds(
                  { allOf: [tag("Small"), tag("Both")] },
                  { allOf: [tag("Both"), tag("Large")] }
                ),
              },
            },
          },
        },
      });

      const path = await compileConsumer(
        await generateForMode(sourceWithTags, mode),
        `
      export async function increment(status: number, text: string) {
        const client = api.createClient({
          baseUrl: "https://example.test",
          fetch: async () => new Response(text, {status, headers: {"content-type":"application/json"}}),
        });
        const { body } = await client.items.read();
        if (body.kind !== "decoded") throw new Error(body.kind);
        const item = body.data;
        if (item.kind === "large" || item.kind === 3 || item.kind === true) return item.id + 1n;
        if (item.kind === "small" || item.kind === "tiny" || item.kind === 1 || item.kind === 2 || item.kind === false) {
          return item.id + 1;
        }
        throw new Error("Missing tag");
      }
    `
      );

      const { increment } = await vi.importActual<{
        increment: (status: number, text: string) => Promise<bigint | number>;
      }>(pathToFileURL(path).href);

      for (const [status, small, large] of [
        [200, '"small"', '"large"'],
        [201, '"tiny"', '"large"'],
        [202, "2.0", "3e0"],
        [203, "false", "true"],
        [206, '"small"', '"large"'],
        [207, '"tiny"', '"large"'],
        [208, '"small"', '"large"'],
      ] as const) {
        await expect(
          increment(status, `{"kind":${small},"id":42}`)
        ).resolves.toBe(43);
        await expect(
          increment(status, `{"id":9007199254740993,"kind":${large}}`)
        ).resolves.toBe(9_007_199_254_740_994n);
      }
    }
  );

  it("compares numeric tags before rounding to the nearest enum or constant", async () => {
    const { read } = await consumer(mode);

    for (const status of [221, 222]) {
      for (const number of [
        "9007199254740993",
        "9007199254740993.0",
        "9.007199254740993e15",
      ]) {
        await expect(
          read(status, `{"kind":${number},"id":1}`)
        ).resolves.toMatchObject({
          kind: "decoded",
          data: { kind: 9_007_199_254_740_993n, id: 1 },
        });
      }
    }
  });

  it("decodes only scalar text and preserves strings when allowed", async () => {
    const { read } = await consumer(mode);

    for (const [status, value, data] of [
      [200, "false", false],
      [201, "42", 42],
      [202, "9007199254740993", 9_007_199_254_740_993n],
      [207, "true", true],
      [207, "7", 7],
      [208, "42", "42"],
      [214, "-2.5e1", -25],
      [215, "7", 7],
    ] as const) {
      await expect(read(status, value)).resolves.toMatchObject({
        kind: "decoded",
        data,
      });
    }

    for (const [status, value] of [
      [203, '{"id":1}'],
      [206, "[1]"],
      [207, "{}"],
      [212, "null"],
      [200, '"false"'],
      [200, "true!"],
      [201, "false"],
      [201, "42oops"],
      [203, "1"],
      [215, "null"],
      [216, '{"id":'],
    ] as const) {
      const body = await read(status, value);
      expect(body.kind).toBe("invalid");
      expect(body).toHaveProperty("cause");
    }
  });

  it("distinguishes named, patterned and additional integer fields from array items", async () => {
    const { read } = await consumer(mode);

    for (const [status, value, data] of [
      [218, "[1]", [1n]],
      [218, '{"id":1}', { id: 1 }],
      [219, "[2]", [2]],
      [219, '{"id":2}', { id: 2n }],
      [
        231,
        '{"count":1,"n-🚀":2,"id":9007199254740993}',
        { count: 1, "n-🚀": 2, id: 9_007_199_254_740_993n },
      ],
    ] as const) {
      await expect(read(status, value)).resolves.toMatchObject({
        kind: "decoded",
        data,
      });
    }

    const body = await read(
      217,
      '[{"id":2,"slug":"docs"},{"id":9007199254740993,"login":"ada"}]'
    );

    expect(body).toMatchObject({
      kind: "decoded",
      data: [
        { id: 2, slug: "docs" },
        { id: 9_007_199_254_740_993n, login: "ada" },
      ],
    });

    const incomplete = await read(220, '{"id":7}');

    expect(incomplete).toMatchObject(
      mode === "default"
        ? { kind: "decoded", data: { id: 7n } }
        : { kind: "invalid" }
    );
  });

  it("applies nested integer conversions only at the matching positions", async () => {
    const { read } = await consumer(mode);

    for (const [status, value, data] of [
      [232, "[-1,1,9.007199254740993e15]", [-1, 1n, 9_007_199_254_740_993n]],
      [233, '{"id":1}', { id: 1 }],
      [
        233,
        '{"id":9007199254740993,"flag":false}',
        { id: 9_007_199_254_740_993n, flag: false },
      ],
      [234, "[1,2,3]", [1, 2, 3n]],
      [235, '{"id":1,"extra":2}', { id: 1, extra: 2n }],
      [239, "[1]", [1]],
    ] as const) {
      await expect(read(status, value)).resolves.toMatchObject({
        kind: "decoded",
        data,
      });
    }
  });

  it("combines a named int64 with the number pattern covering it", async () => {
    const { read } = await consumer(mode);

    await expect(read(236, '{"id":1,"id2":2}')).resolves.toMatchObject({
      kind: "decoded",
      data: { id: 1n, id2: 2 },
    });
  });

  it("keeps literal and correlated choices within contains", async () => {
    const { read } = await consumer(mode);

    for (const [status, wire, data] of [
      [240, "[1,2]", [1, 2n]],
      [241, '[{"a":1,"b":2}]', [{ a: 1, b: 2n }]],
    ] as const) {
      await expect(read(status, wire)).resolves.toMatchObject({
        kind: "decoded",
        data,
      });
    }
  });

  it("shares dictionary constraints with fields declared only in a dependency", async () => {
    const { read } = await consumer(mode);

    for (const [wire, data] of [
      ['{"id":2}', { id: 2 }],
      ['{"flag":true,"id":2,"id2":3}', { flag: true, id: 2n, id2: 3 }],
      ['{"flag":true,"id":1}', { flag: true, id: 1 }],
    ] as const) {
      await expect(read(242, wire)).resolves.toMatchObject({
        kind: "decoded",
        data,
      });
    }
  });

  it("retains sibling patterns and literal priorities alongside not", async () => {
    const { read } = await consumer(mode);

    for (const [status, value, data] of [
      [237, '{"kind":"a","id":1}', { kind: "a", id: 1n }],
      [237, '{"kind":"b","id":1}', { kind: "b", id: 1 }],
      [237, '{"kind":"abc","id":1}', { kind: "abc", id: 1 }],
      [238, "1", 1],
      [238, "2", 2n],
    ] as const) {
      await expect(read(status, value)).resolves.toMatchObject({
        kind: "decoded",
        data,
      });
    }
  });

  it("checks nested required keys before converting any fields of a oneOf branch", async () => {
    const { read } = await consumer(mode);
    const partial = { id: 1, title: "Draft", base: { repo: { id: 2 } } };

    await expect(read(223, JSON.stringify(partial))).resolves.toMatchObject({
      kind: "decoded",
      data: partial,
    });
    await expect(
      read(223, '{"id":1,"base":{"repo":{"id":2,"url":"example"}}}')
    ).resolves.toMatchObject({
      kind: "decoded",
      data: { id: 1n, base: { repo: { id: 2n, url: "example" } } },
    });
  });

  it("checks every item before merging an anyOf branch with nested alternatives", async () => {
    const { read } = await consumer(mode);
    const user = { reviewer: { id: 7, login: "ada" } };
    const incomplete = { id: 1, reviewers: [user, { reviewer: { id: 2 } }] };

    await expect(read(224, JSON.stringify(incomplete))).resolves.toMatchObject({
      kind: "decoded",
      data: incomplete,
    });

    const team = { reviewer: { id: 2, slug: "docs" } };
    const complete = { id: 1, reviewers: [user, team] };

    await expect(read(224, JSON.stringify(complete))).resolves.toMatchObject({
      kind: "decoded",
      data: {
        id: 1,
        reviewers: [{ reviewer: { id: 7n, login: "ada" } }, team],
      },
    });
  });

  it("selects the integer representation by a nested constant", async () => {
    const { read } = await consumer(mode);

    for (const [size, id] of [
      ["short", 3],
      ["long", 3n],
    ] as const) {
      const kind = { flags: [size] };

      await expect(
        read(225, JSON.stringify({ kind, id: 3 }))
      ).resolves.toMatchObject({ kind: "decoded", data: { kind, id } });
    }
  });

  it("excludes an integer alternative for a fractional tag", async () => {
    const { read } = await consumer(mode);

    await expect(read(226, '{"kind":0.5,"id":3}')).resolves.toMatchObject({
      kind: "decoded",
      data: { kind: 0.5, id: 3 },
    });
    await expect(read(226, '{"kind":1e0,"id":3}')).resolves.toMatchObject({
      kind: "decoded",
      data: { kind: 1, id: 3n },
    });
  });

  it("uses the wire digits when a fractional tag rounds to an integer", async () => {
    const { read } = await consumer(mode);

    for (const token of [
      "1.0000000000000001",
      "10000000000000001e-16",
      "1e-400",
    ]) {
      await expect(
        read(227, `{"kind":${token},"id":3}`)
      ).resolves.toMatchObject({
        kind: "decoded",
        data: { kind: Number(token), id: 3 },
      });
    }
  });

  it("skips an out-of-range int64 branch in oneOf", async () => {
    const { read } = await consumer(mode);
    const overflow = 2n ** 63n;

    await expect(read(202, String(overflow))).resolves.toMatchObject(
      mode === "default"
        ? { kind: "decoded", data: overflow }
        : { kind: "invalid" }
    );
    await expect(read(243, `[${overflow}]`)).resolves.toMatchObject({
      kind: "decoded",
      data: [2 ** 63],
    });
  });

  it("checks both signed int64 limits before selecting an anyOf item", async () => {
    const { read } = await consumer(mode);
    const max = 9_223_372_036_854_775_807n;
    const min = -9_223_372_036_854_775_808n;
    const wire = `[${max},${max + 1n},${min},${min - 2048n}]`;

    await expect(read(244, wire)).resolves.toMatchObject({
      kind: "decoded",
      data: [max, 2 ** 63, min, -(2 ** 63) - 2048],
    });
  });

  it("checks array bounds before converting the items", async () => {
    const { read } = await consumer(mode);

    await expect(read(228, "[1,2]")).resolves.toMatchObject({
      kind: "decoded",
      data: [1, 2],
    });
    await expect(read(228, "[9007199254740993]")).resolves.toMatchObject({
      kind: "decoded",
      data: [9_007_199_254_740_993n],
    });
    await expect(read(230, "[1,2]")).resolves.toMatchObject(
      mode === "default"
        ? { kind: "decoded", data: [1n, 2n] }
        : { kind: "invalid" }
    );
  });

  it("checks the length of a nested array before converting a sibling", async () => {
    const { read } = await consumer(mode);

    for (const [kind, id] of [
      [[1], 3],
      [[1, 2], 3n],
    ] as const) {
      await expect(
        read(229, JSON.stringify({ kind, id: 3 }))
      ).resolves.toMatchObject({ kind: "decoded", data: { kind, id } });
    }
  });

  it("converts only int64 enum members across references and alternatives", async () => {
    const { read } = await consumer(mode);

    for (const [status, value, data] of [
      [209, "1", 1n],
      [209, "2", 2],
      [210, "[2, 1, 2.0, 1e0]", [2, 1n, 2, 1n]],
      [211, "2", 2],
      [211, "1", 1n],
      [213, "3", 3n],
      [213, "5", 5],
    ] as const) {
      await expect(read(status, value)).resolves.toMatchObject({
        kind: "decoded",
        data,
      });
    }
  });
});
