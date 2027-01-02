import { describe, expect, it } from "vitest";

import { invalidType, validationIssues } from "../conformance/issues.ts";
import { transport } from "../conformance/transport.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, pets } from "../support.ts";

const text = { type: "string" };
const int64 = { type: "integer", format: "int64" };
const form = "application/x-www-form-urlencoded";
const query = { in: "querystring", name: "metadata" };
const cookie = { in: "cookie", name: "greeting", schema: text };

const json = {
  "application/json": {
    schema: { type: ["integer", "null"], format: "int64" },
  },
};

describe("OpenAPI 3.2 parameters", () => {
  it("types the entire query from the overriding media reference after a plugin pass", async () => {
    const mediaTypes = { Selector: { schema: text } };

    const content = {
      "application/jsonpath": { $ref: "#/components/mediaTypes/Selector" },
    };

    const get = {
      operationId: "select",
      parameters: [{ ...query, content, required: true }],
      responses: { 204: { description: "Done" } },
    };

    const source = doc({
      openapi: "3.2.1",
      components: { mediaTypes },
      paths: { "/items": { parameters: [{ ...query, content: json }], get } },
    });

    const result = await pets({
      source,
      plugins: [
        {
          name: "identity",
          transformOperation(op) {
            expect(op.parameters).toStrictEqual([{ ...query, required: true }]);

            return {};
          },
        },
      ],
    });

    await expect(
      consumerDiagnostics(
        result,
        `
      type Query = Assert<Equal<api.SelectInput, {query: string}>>;
      const client = api.createClient({});
      void client.items.select({query: "$.a.b[1:1]"});
      // the parameter name is metadata only
      void client.items.select({/*TS2322*/query/*end*/: {metadata: "x"}});
    `
      )
    ).resolves.toStrictEqual([]);
  });

  it("encodes form, JSON and JSONPath without a name or an extra escaping pass", async () => {
    const schema = {
      type: "object",
      properties: {
        foo: text,
        bar: { type: "boolean" },
        ids: { type: "array", items: int64 },
        rows: { type: "array", items: { type: "array", items: int64 } },
      },
      required: ["foo"],
    };

    const encoded = { contentType: "application/json" };
    const encoding = { ids: encoded, rows: encoded };
    const content = { [form]: { schema, encoding } };
    const selector = { "application/jsonpath": { schema: text } };

    const send = await transport("3.2.1", [
      { parameters: [{ ...query, content, required: true }] },
      { parameters: [{ ...query, content: json }] },
      { parameters: [{ ...query, content: selector }] },
      {
        parameters: [
          {
            ...query,
            content: { "application/json": { schema: { type: "object" } } },
          },
        ],
      },
    ]);

    const id = 9_223_372_036_854_775_807n;

    const fields = {
      foo: "a + b",
      bar: true,
      ids: [id, 1n],
      rows: [[id], [1n, 2n]],
    };

    const requests = [
      await send(0, { query: fields }),
      await send(1, {}),
      await send(1, { query: null }),
      await send(1, { query: id }),
      await send(2, { query: "$.a.b[1:1]" }),
      await send(2, { query: "" }),
      await send(3, { query: { numbers: [1, 2], flag: null } }),
    ];

    expect(requests.map(({ request }) => request?.url)).toStrictEqual([
      "https://wire.test/op0?foo=a+%2B+b&bar=true&ids=9223372036854775807&ids=1&rows=%5B9223372036854775807%5D&rows=%5B1%2C2%5D",
      "https://wire.test/op1",
      "https://wire.test/op1?null",
      "https://wire.test/op1?9223372036854775807",
      "https://wire.test/op2?%24.a.b%5B1%3A1%5D",
      "https://wire.test/op2?",
      "https://wire.test/op3?%7B%22numbers%22%3A%5B1%2C2%5D%2C%22flag%22%3Anull%7D",
    ]);

    const missing = await send(0, {}, "Missing querystring parameter metadata");
    expect(missing.hooks).toBe("");

    const rejected = await send(
      0,
      { query: { foo: false } },
      "Invalid querystring parameter metadata",
      validationIssues(invalidType("string", "foo"))
    );

    expect(rejected.hooks).toBe("");
  });

  it("validates the serialised query before authorisation", async () => {
    const schema = {
      type: "object",
      properties: { key: text },
      required: ["key"],
    };

    const content = { "application/json": { schema } };

    const send = await transport("3.2.1", [
      { parameters: [{ ...query, content }] },
    ]);

    const value = { key: "valid", toJSON: () => ({ key: false }) };

    const rejected = await send(
      0,
      { query: value },
      "Invalid querystring parameter metadata",
      validationIssues(invalidType("string", "key"))
    );

    expect(rejected.hooks).toBe("");
  });

  it("percent-encodes JSON cookie content once and preserves text escapes", async () => {
    const array = { type: "array", items: int64 };
    const data = { "application/json": { schema: { type: "object" } } };
    const ids = { "application/vnd.api+json": { schema: array } };
    const raw = { "text/plain": { schema: text } };

    const parameters = [
      { in: "cookie", name: "data", content: data },
      { in: "cookie", name: "ids", content: ids },
      { in: "cookie", name: "raw", content: raw },
    ];

    const send = await transport("3.2.1", [{ parameters }]);

    const { cookieHeader, cookies } = await send(0, {
      cookies: {
        data: { label: "a; %2F" },
        ids: [9_007_199_254_740_993n, 1n],
        raw: "%2F",
      },
    });

    const encoded = "%7B%22label%22%3A%22a%3B%20%252F%22%7D";
    const list = "%5B9007199254740993%2C1%5D";
    expect(cookies).toStrictEqual({ data: encoded, ids: list, raw: "%2F" });
    expect(cookieHeader).toBe(`data=${encoded}; ids=${list}; raw=%2F`);
  });

  it("keeps exploded pairs interleaved and rejects forbidden cookie bytes before authorisation", async () => {
    const raw = {
      ...cookie,
      name: "data",
      style: "cookie",
      schema: { type: "object" },
    };

    const send = await transport("3.2.1", [{ parameters: [cookie, raw] }]);
    const data = { code: 42, greeting: "Hello%2C%20world!" };

    const { cookieHeader, cookies } = await send(0, {
      cookies: { greeting: "Hello, world!", data },
    });

    expect(cookieHeader).toBe(
      "greeting=Hello%2C%20world%21; code=42; greeting=Hello%2C%20world!"
    );
    expect(cookies).toStrictEqual({
      greeting: ["Hello%2C%20world%21", data.greeting],
      code: "42",
    });

    for (const bad of [" ", ",", ";", "\\", '"', "\n", "é"]) {
      const invalid = await send(
        0,
        { cookies: { data: { bad } } },
        "Cannot encode cookie parameter bad"
      );

      expect(invalid.hooks).toBe("");
    }

    const invalid = await send(
      0,
      { cookies: { data: { "a=b": "ok" } } },
      "Cannot encode cookie parameter a=b"
    );

    expect(invalid.hooks).toBe("");
  });
});

describe("OpenAPI 3.2 reserved expansion", () => {
  it("expands object keys and values but escapes fixed names in queries and forms", async () => {
    const map = { type: "object", additionalProperties: text };
    const reserved = { style: "form", allowReserved: true };

    const fields = [
      ["expanded", map, reserved],
      ["ordinary", map, { style: "form" }],
      ["deep%2F", map, { style: "deepObject", allowReserved: true }],
      ["fixed%2F", { type: "array", items: text }, reserved],
    ] as const;

    const properties = Object.fromEntries(
      fields.map(([name, type]) => [name, type])
    );

    const schema = { type: "object", properties };

    const encoding = Object.fromEntries(
      fields.map(([name, , style]) => [name, style])
    );

    const content = { [form]: { schema, encoding } };

    const parameters = fields.map(([name, field, style]) => ({
      name,
      in: "query",
      schema: field,
      ...style,
    }));

    const send = await transport("3.2.1", [
      { parameters, requestBody: { content } },
      { parameters: [{ ...query, content }] },
      {
        parameters: [
          { ...cookie, schema: map, ...reserved },
          { ...cookie, name: "fixed%2F", ...reserved },
        ],
      },
    ]);

    const expanded = { "a%2Fb%zz&+": "b%2fc%" };

    const input = {
      expanded,
      ordinary: expanded,
      "deep%2F": expanded,
      "fixed%2F": ["%2F"],
    };

    const { request } = await send(0, { query: input, body: input });
    const whole = await send(1, { query: input });

    const cookies = await send(2, {
      cookies: { greeting: { "a%2Fb%zz=": "b%2fc%" }, "fixed%2F": "%2F" },
    });

    const expected = [
      "a%2Fb%25zz%26%2B=b%2fc%25",
      "a%252Fb%25zz%26%2B=b%252fc%25",
      "deep%252F%5Ba%2Fb%25zz%26%2B%5D=b%2fc%25",
      "fixed%252F=%2F",
    ].join("&");

    expect(request?.url).toBe(`https://wire.test/op0?${expected}`);
    await expect(request?.text()).resolves.toBe(expected);
    expect(whole.request?.url).toBe(`https://wire.test/op1?${expected}`);
    expect(cookies.cookieHeader).toBe("a%2Fb%25zz%3D=b%2fc%25; fixed%252F=%2F");
  });

  it("preserves valid triples and allowed reserved characters in path segments and form cookies", async () => {
    const path = {
      in: "path",
      name: "x",
      schema: text,
      required: true,
      allowReserved: true,
    };

    const parameters = [path, { ...cookie, allowReserved: true }];
    const send = await transport("3.2.1", [{ suffix: "/{x}", parameters }]);
    const value = "!$&'()*+,;=:@/?#[]%2f%zz\\";

    const { request, cookieHeader } = await send(0, {
      path: { x: value },
      cookies: { greeting: value },
    });

    expect(request?.url).toBe(
      "https://wire.test/op0/!$&'()*+,;=:@%2F%3F%23%5B%5D%2f%25zz%5C"
    );
    expect(cookieHeader).toBe("greeting=!$&'()*+%2C%3B=:@/?#[]%2f%25zz%5C");

    for (const x of [".", "%2E", ".%2e", "%2E%2e"]) {
      const rejected = await send(
        0,
        { path: { x } },
        "A dot segment would change the request path"
      );

      expect(rejected.hooks).toBe("");
    }
  });

  it("ignores explode on deepObject parameter and encoding declarations", async () => {
    const value = { type: "object", properties: { color: text } };
    const schema = { type: "object", properties: { filter: value } };

    const formats = [
      { style: "deepObject" },
      { style: "deepObject", explode: false },
    ];

    const operations = formats.flatMap((filter) => [
      {
        parameters: [{ in: "query", name: "filter", schema: value, ...filter }],
      },
      {
        parameters: [
          { ...query, content: { [form]: { schema, encoding: { filter } } } },
        ],
      },
    ]);

    const send = await transport("3.2.1", operations);

    for (const index of operations.keys()) {
      const { request } = await send(index, {
        query: { filter: { color: "red blue" } },
      });

      expect(request?.url).toBe(
        `https://wire.test/op${index}?filter%5Bcolor%5D=red%20blue`
      );
    }
  });
});
