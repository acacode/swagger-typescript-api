import { describe, expect, it } from "vitest";

import { encoded } from "../../../src/dialects/encoding.ts";
import type { Raw } from "../../../src/ir.ts";
import { document, read } from "./helpers.ts";

const text = { type: "string" };
const filter = { type: "object", properties: { nested: text } };
const reference = { $ref: "#/components/schemas/Value" };
const content = { "application/json": { schema: filter } };
const deep = { style: "deepObject", explode: true };

describe("Nested multipart", () => {
  it("identifies the incompatible media type on a nested multipart message", () => {
    const contentType = "application/json";

    const location = {
      uri: "memory:/openapi",
      pointer: "/encoding/rows/contentType",
    };

    const source = { id: location.pointer, location, value: contentType };

    expect(() =>
      encoded(
        { source, contentType },
        { kind: "multipart", nested: { fields: {} } }
      )
    ).toThrow(
      expect.objectContaining({
        code: "INPUT_MULTIPART",
        source: location,
        message:
          'A nested multipart message requires a multipart/* content type. Received "application/json".',
      })
    );
  });
});

async function query(openapi: string, fields: Raw, value: Raw = text) {
  const parameter = { name: "q", in: "query", ...fields };
  const parameters = [{ $ref: "#/components/parameters/Filter" }];

  return await read(
    document({
      openapi,
      paths: { "/": { get: { parameters } } },
      components: {
        parameters: { Filter: parameter },
        schemas: { Value: value },
      },
    })
  );
}

describe.each(["3.0.4", "3.1.2"])("OpenAPI %s serialisation", (openapi) => {
  it.each([
    [{}, ""],
    [{ schema: text, style: "custom" }, "/style"],
    [{ schema: text, style: null }, "/style"],
    [{ schema: text, explode: "true" }, "/explode"],
    [{ schema: text, allowEmptyValue: 1 }, "/allowEmptyValue"],
    [{ schema: text, allowReserved: "false" }, "/allowReserved"],
    [{ in: "header", schema: text, allowReserved: false }, "/allowReserved"],
    [{ in: "cookie", schema: text, allowEmptyValue: true }, "/allowEmptyValue"],
    [{ content, style: "form" }, "/style"],
    [{ content, explode: false }, "/explode"],
    [{ content, allowReserved: false }, "/allowReserved"],
    [{ content: { "text/*": {} } }, "/content/text~1*"],
    [{ content: { invalid: {} } }, "/content/invalid"],
    [{ content: { "a/b;x=1;X=2": {} } }, "/content/a~1b;x=1;X=2"],
    [
      { content: { "text/plain;charset=iso-8859-1": {} } },
      "/content/text~1plain;charset=iso-8859-1",
    ],
    [
      { content: { "application/json;CHARSET=utf-16": {} } },
      "/content/application~1json;CHARSET=utf-16",
    ],
  ] satisfies [Raw, string][])(
    "reports the offending declaration for %j",
    async (parameter, suffix) => {
      await expect(query(openapi, parameter)).rejects.toMatchObject({
        code: "INPUT_PARAMETER",
        source: { pointer: `/components/parameters/Filter${suffix}` },
      });
    }
  );

  it("keeps query options and custom media for pre-serialised content", async () => {
    const custom = { 'application/xml; profile="p,q"': { schema: text } };

    await expect(
      query(openapi, {
        content: custom,
        allowEmptyValue: true,
        "x-style": "custom",
      })
    ).resolves.toMatchObject({ diagnostics: [] });
  });

  it("rejects incompatible choices through references and intersections", async () => {
    const schema = { allOf: [reference, { description: "Filters" }] };
    const value = { oneOf: [text, { type: "array", items: text }] };

    await expect(
      query(openapi, { ...deep, schema }, value)
    ).rejects.toMatchObject({
      code: "INPUT_PARAMETER",
      source: { pointer: "/components/parameters/Filter/style" },
    });
  });

  it("keeps open and mixed branches that could supply an object", async () => {
    for (const schema of [
      {},
      { anyOf: [text, {}] },
      { oneOf: [reference, filter] },
      {
        oneOf: [
          { type: "object", required: ["a"] },
          { type: "object", required: ["b"] },
        ],
      },
    ]) {
      await expect(query(openapi, { ...deep, schema })).resolves.toMatchObject({
        diagnostics: [],
      });
    }
  });

  it.each(["value", "nested"])(
    "checks only top-level URL-encoded field %s",
    async (name) => {
      const form = {
        type: "object",
        properties: { value: reference, object: filter },
      };

      const schema = { anyOf: [{ $ref: "#/components/schemas/Form" }, form] };
      const encoding = { [name]: deep };

      const media = {
        "application/x-www-form-urlencoded": { schema, encoding },
      };

      const post = { requestBody: { content: media } };

      const source = document({
        openapi,
        paths: { "/": { post } },
        components: { schemas: { Form: form, Value: { allOf: [text] } } },
      });

      await expect(read(source)).rejects.toMatchObject({
        code: "INPUT_BODY",
        source: {
          pointer: `/paths/~1/post/requestBody/content/application~1x-www-form-urlencoded/encoding/${name}`,
        },
      });
    }
  );
});

describe("OpenAPI schema composition", () => {
  it("applies schema reference siblings only in OpenAPI 3.1", async () => {
    const parameter = { ...deep, schema: { ...reference, type: "string" } };

    await expect(query("3.0.4", parameter, {})).resolves.toMatchObject({
      diagnostics: [],
    });
    await expect(query("3.1.2", parameter, {})).rejects.toMatchObject({
      code: "INPUT_PARAMETER",
    });
  });

  it.each([{ enum: ["a", "b"] }, { const: 1 }])(
    "rejects deepObject for a scalar-only literal schema %j",
    async (schema) => {
      await expect(query("3.1.2", { ...deep, schema })).rejects.toMatchObject({
        code: "INPUT_PARAMETER",
      });
    }
  );

  it("recognises conditionally declared URL-encoded properties", async () => {
    const branch = { properties: { value: filter } };
    const encoding = { value: deep };

    for (const schema of [
      { if: { required: ["flag"] }, else: branch },
      { dependentSchemas: { flag: branch } },
      { anyOf: [{ properties: { value: text } }, {}] },
    ]) {
      const media = {
        "application/x-www-form-urlencoded": { schema, encoding },
      };

      const post = { requestBody: { content: media } };
      const source = document({ openapi: "3.1.2", paths: { "/": { post } } });

      await expect(read(source)).resolves.toMatchObject({ diagnostics: [] });
    }
  });

  it("keeps conditional and recursive candidates undecided", async () => {
    const schemas = [
      { if: { required: ["a"] }, else: text },
      { type: ["string", "object"] },
      { enum: ["value", {}] },
      { anyOf: [reference, text] },
    ];

    for (const value of schemas) {
      await expect(
        query("3.1.2", { ...deep, schema: reference }, value)
      ).resolves.toMatchObject({ diagnostics: [] });
    }
  });
});
