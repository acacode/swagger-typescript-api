import { describe, expect, it } from "vitest";

import { generateApi } from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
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

const media = (type: string, entry: Raw) =>
  operation({
    post: {
      requestBody: { content: { [type]: entry } },
      responses,
    },
  });

const controls = [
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
        diagnostics: [{ code, source: { pointer } }],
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

  const form = {
    schema: { type: "object", properties: { label: text } },
    encoding: { label: { contentType: "text/plain" } },
  };

  it.each([
    ...controls,
    {
      name: "named and positional encodings together",
      good: media("multipart/form-data", form),
      bad: media("multipart/form-data", { ...form, prefixEncoding: [] }),
      structurallyValid: false,
    },
    {
      name: "a number in place of an item schema",
      good: media("application/jsonl", { itemSchema: text }),
      bad: media("application/jsonl", { itemSchema: 1 }),
      structurallyValid: false,
    },
  ])(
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
