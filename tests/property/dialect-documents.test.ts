import { describe, expect, it } from "vitest";

import { generateApi } from "../../src/index.ts";
import type { JsonValue, Raw } from "../../src/ir.ts";
import swagger from "../../vendor/openapi/2.0.json" with { type: "json" };
import openapi30 from "../../vendor/openapi/3.0.json" with { type: "json" };
import openapi31 from "../../vendor/openapi/3.1.json" with { type: "json" };
import openapi32 from "../../vendor/openapi/3.2.json" with { type: "json" };
import { profiles, rowsDocument } from "../conformance/equivalence.ts";
import { doc } from "../support.ts";
import { useJsonSchemaRs, validateBatch } from "./jsonschema-rs.ts";
import { validateBase } from "./schema-base.ts";

const schemas = [
  [profiles.Swagger, swagger, "4"],
  [profiles.OpenAPI30, openapi30, "4"],
  [profiles.OpenAPI31, openapi31, "2020-12"],
  [profiles.OpenAPI320, openapi32, "2020-12"],
  [profiles.OpenAPI321, openapi32, "2020-12"],
] as const;

const text = { type: "string" };

const querystring = {
  name: "q",
  in: "querystring",
  content: { "application/json": { schema: text } },
};

const query = { name: "q", in: "query", schema: text };
const cookie = { name: "key", in: "cookie", style: "cookie", schema: text };
const responses = { 204: { description: "Done" } };

function operation(path: Raw) {
  return {
    openapi: "3.2.1",
    info: { title: "Jobs", version: "1" },
    paths: { "/jobs": path },
  };
}

const parameters = (...items: Raw[]) =>
  operation({ get: { parameters: items, responses } });

const method = (name: string) =>
  operation({
    post: { responses },
    additionalOperations: { [name]: { responses } },
  });

const media = (type: string, entry: JsonValue) =>
  operation({
    post: {
      requestBody: { content: { [type]: entry } },
      responses,
    },
  });

const form = {
  schema: { type: "object", properties: { label: text } },
  encoding: { label: { contentType: "text/plain" } },
};

const ranges = (schema: JsonValue) => ({
  schema: { type: "array" },
  itemEncoding: { headers: { "Content-Range": { schema } } },
});

const parameterMedia = (entry: JsonValue) => ({
  ...parameters({
    name: "filter",
    in: "query",
    content: {
      "application/jsonl": { $ref: "#/components/mediaTypes/Filter" },
    },
  }),
  components: { mediaTypes: { Filter: entry } },
});

function mediaRule(
  name: string,
  type: string,
  valid: Raw,
  invalid: JsonValue,
  code: string,
  suffix: string,
  structurallyValid = false
) {
  const key = type.replaceAll("/", "~1");

  return {
    name,
    good: media(type, valid),
    bad: media(type, invalid),
    structurallyValid,
    code,
    pointer: `/paths/~1jobs/post/requestBody/content/${key}${suffix}`,
  };
}

const controls = [
  mediaRule(
    "named and positional encodings together",
    "multipart/form-data",
    form,
    { ...form, prefixEncoding: [] },
    "INPUT_MULTIPART",
    "/prefixEncoding"
  ),
  mediaRule(
    "named and positional encodings on a URL-encoded form",
    "application/x-www-form-urlencoded",
    form,
    { ...form, prefixEncoding: [] },
    "INPUT_MULTIPART",
    "/prefixEncoding"
  ),
  mediaRule(
    "named and positional encodings on ordinary JSON",
    "application/json",
    { itemEncoding: {} },
    { encoding: {}, itemEncoding: {} },
    "INPUT_MULTIPART",
    "/itemEncoding"
  ),
  mediaRule(
    "conflicting nested encodings on a scalar",
    "text/plain",
    { schema: text, itemEncoding: {} },
    { schema: text, itemEncoding: { encoding: {}, prefixEncoding: [] } },
    "INPUT_MULTIPART",
    "/itemEncoding/prefixEncoding"
  ),
  mediaRule(
    "a non-object encoding map",
    "application/json",
    { encoding: {} },
    { encoding: [] },
    "INPUT_MULTIPART",
    "/encoding"
  ),
  mediaRule(
    "a non-array positional encoding",
    "application/json",
    { prefixEncoding: [] },
    { prefixEncoding: {} },
    "INPUT_MULTIPART",
    "/prefixEncoding"
  ),
  mediaRule(
    "a non-object prefix encoding entry",
    "application/json",
    { prefixEncoding: [{}] },
    { prefixEncoding: [true] },
    "INPUT_MULTIPART",
    "/prefixEncoding/0"
  ),
  mediaRule(
    "a number in place of an item schema",
    "application/jsonl",
    { itemSchema: true },
    { itemSchema: 1 },
    "SCHEMA_INVALID",
    "/itemSchema"
  ),
  mediaRule(
    "null in place of an item schema",
    "text/event-stream",
    { itemSchema: false },
    { itemSchema: null },
    "SCHEMA_INVALID",
    "/itemSchema"
  ),
  mediaRule(
    "a malformed MIME header schema",
    "multipart/mixed",
    ranges(text),
    ranges(null),
    "SCHEMA_INVALID",
    "/itemEncoding/headers/Content-Range/schema"
  ),
  mediaRule(
    "a number in place of a whole schema",
    "application/json",
    { schema: false },
    { schema: 1 },
    "SCHEMA_INVALID",
    "/schema"
  ),
  mediaRule(
    "null in place of a media type",
    "application/json",
    { schema: text },
    null,
    "INPUT_MEDIA",
    ""
  ),
  mediaRule(
    "a sequence on a non-sequential media type",
    "application/json",
    { schema: text },
    { itemSchema: text },
    "INPUT_ITEM_SCHEMA",
    "/itemSchema",
    true
  ),
  mediaRule(
    "an object schema for an ordered multipart body",
    "multipart/mixed",
    { schema: { type: "array" }, itemSchema: false },
    { schema: { type: "object" }, itemSchema: false },
    "INPUT_MULTIPART",
    "/schema",
    true
  ),
  {
    name: "a malformed schema in a reusable parameter media type",
    good: parameterMedia({ schema: text }),
    bad: parameterMedia({ schema: null }),
    structurallyValid: false,
    code: "SCHEMA_INVALID",
    pointer: "/components/mediaTypes/Filter/schema",
  },
  {
    name: "a sequential parameter unsupported by the client",
    good: parameterMedia({ schema: text }),
    bad: parameterMedia({ itemSchema: false }),
    structurallyValid: true,
    code: "INPUT_ITEM_SCHEMA",
    pointer: "/components/mediaTypes/Filter/itemSchema",
  },
  {
    name: "a whole query and a named query",
    good: parameters(querystring),
    bad: parameters(querystring, query),
    structurallyValid: false,
    code: "INPUT_PARAMETER",
    pointer: "/paths/~1jobs/get/parameters/1",
  },
  {
    name: "a fixed method in additionalOperations",
    good: method("SEARCH"),
    bad: method("POST"),
    structurallyValid: false,
    code: "INPUT_OPERATION",
    pointer: "/paths/~1jobs/additionalOperations/POST",
  },
  {
    name: "a cookie with explode disabled",
    good: parameters({ ...cookie, explode: true }),
    bad: parameters({ ...cookie, explode: false }),
    structurallyValid: true,
    code: "INPUT_PARAMETER",
    pointer: "/paths/~1jobs/get/parameters/0/explode",
  },
];

describe("OpenAPI 3.2 declaration rules", () => {
  it.each(controls)(
    "rejects $name at its source",
    async ({ good, bad, code, pointer }) => {
      await expect(generateApi({ source: doc(good) })).resolves.toMatchObject({
        ok: true,
      });
      await expect(generateApi({ source: doc(bad) })).resolves.toMatchObject({
        ok: false,
        diagnostics: [{ code, severity: "error", source: { pointer } }],
      });
    }
  );
});

describe.runIf(useJsonSchemaRs)("Published document schemas", () => {
  it.each([
    [profiles.OpenAPI31, "3.1"],
    [profiles.OpenAPI320, "3.2"],
    [profiles.OpenAPI321, "3.2"],
  ] as const)(
    "checks the embedded Schema Objects for %s",
    async (openapi, version) => {
      await expect(
        validateBase(version, [
          rowsDocument(openapi),
          rowsDocument(openapi, true),
        ])
      ).resolves.toStrictEqual([true, true]);
    }
  );

  it.each(schemas)(
    "checks operation and path parameters for %s",
    async (version, schema, draft) => {
      const local = rowsDocument(version);
      const inherited = rowsDocument(version, true);
      const wrongLocation = rowsDocument(version);
      const [parameter] = wrongLocation.paths["/rows/{batch}"].post.parameters;

      if (!parameter) {
        throw new Error("Missing path parameter");
      }

      parameter["in"] = "fragment";
      const wrongResponses = rowsDocument(version, true);
      const path = wrongResponses.paths["/rows/{batch}"];

      const invalid = {
        ...wrongResponses,
        paths: {
          "/rows/{batch}": { ...path, post: { ...path.post, responses: [] } },
        },
      };

      const documents = [local, inherited, wrongLocation, invalid];
      await expect(
        validateBatch(schema, documents, draft)
      ).resolves.toStrictEqual([true, true, false, false]);
    }
  );

  it.each(controls)(
    "checks the structural rule for $name",
    async ({ good, bad, structurallyValid }) => {
      const documents = [good, bad];
      const expected = [true, structurallyValid];
      await expect(validateBatch(openapi32, documents)).resolves.toStrictEqual(
        expected
      );
      await expect(validateBase("3.2", documents)).resolves.toStrictEqual(
        expected
      );
    }
  );
});
