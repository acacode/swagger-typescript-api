import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";
import * as z from "zod";
import type * as mini from "zod/mini";

import type { Source } from "../../src/index.ts";
import { generateApi, writeFiles } from "../../src/index.ts";
import { jsonDocument } from "../../src/input/values.ts";
import { schemaVersions, success } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";

const exampleCounts = {
  additionalProperties: 21,
  allOf: 30,
  anchor: 18,
  anyOf: 18,
  boolean_schema: 18,
  const: 54,
  contains: 68,
  content: 18,
  default: 7,
  dependentRequired: 24,
  dependentSchemas: 20,
  dynamicRef: 48,
  enum: 57,
  id: 66,
  "if-then-else": 30,
  "infinite-loop-detection": 2,
  items: 40,
  maxItems: 6,
  maxLength: 7,
  maxProperties: 10,
  maximum: 14,
  minItems: 6,
  minLength: 7,
  minProperties: 10,
  minimum: 15,
  multipleOf: 16,
  not: 40,
  oneOf: 27,
  pattern: 15,
  patternProperties: 26,
  properties: 28,
  propertyNames: 22,
  ref: 52,
  required: 18,
  type: 80,
  unevaluatedItems: 71,
  unevaluatedProperties: 131,
  uniqueItems: 65,
};

const draft2020 = z
  .union([
    z.enum(["3", "4", "6", "7", "2019", "2020", "=2020"]).transform(() => true),
    z
      .enum([
        "=3",
        "=2019",
        "<=3",
        "<=7",
        "<=2019",
        "3,<=4",
        "3,<=7",
        "4,<=7",
        "4,<=2019",
        "6,<=7",
        "6,<=2019",
        "9999",
      ])
      .transform(() => false),
  ])
  .default(true);

const example = z.object({
  description: z.string(),
  data: jsonDocument,
  valid: z.boolean(),
});

const group = z.object({
  description: z.string(),
  compatibility: draft2020,
  tags: z.never().optional(),
  schema: jsonDocument,
  externalSchemas: z.record(z.string(), jsonDocument).optional(),
  tests: z.array(example).min(1),
});

const suite = z.object({ tests: z.array(group) });
const schemaUri = "http://localhost:1234/base-schema.json";

const document = (openapi: string): Source => ({
  kind: "document",
  baseUri: "http://localhost:1234/openapi.json",
  value: {
    openapi,
    info: { title: "JSON Schema", version: "1" },
    paths: {},
    components: { schemas: { Model: { $ref: schemaUri } } },
  },
});

async function generate(
  source: Source,
  { schema, externalSchemas }: z.infer<typeof group>
) {
  const documents = new Map(Object.entries(externalSchemas ?? {}));
  documents.set(schemaUri, schema);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const value = documents.get(new Request(input).url);

    return await Promise.resolve(
      value === undefined
        ? new Response(null, { status: 404 })
        : Response.json(value)
    );
  });

  const result = success(await generateApi({ source }));
  const directory = await temporaryClientDirectory();
  await writeFiles(result, { directory });

  const { ModelSchema } = await vi.importActual<{
    ModelSchema: mini.ZodMiniType;
  }>(pathToFileURL(join(directory, "index.ts")).href);

  return ModelSchema;
}

describe.each(Object.entries(exampleCounts))(
  "JSON Schema 2020-12 %s",
  async (keyword, count) => {
    const path = `vendor/json-schema-test-suite/validation/tests/${keyword}.json`;
    const file = suite.safeParse(JSON.parse(await readFile(path, "utf-8")));

    if (!file.success) {
      throw new Error(`Invalid JSON Schema tests in ${path}`, {
        cause: file.error,
      });
    }

    const groups = file.data.tests.filter(({ compatibility }) => compatibility);
    const total = groups.flatMap(({ tests }) => tests).length;

    if (total !== count) {
      throw new Error(
        `${path} has ${total} applicable examples, expected ${count}`
      );
    }

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.resetModules();
    });

    describe.each(schemaVersions)("OpenAPI %s", (openapi) => {
      const source = document(openapi);

      it.each(groups)("%# $description", async (testCase) => {
        const validator = await generate(source, testCase);
        expect.assertions(testCase.tests.length);

        for (const { description, data, valid } of testCase.tests) {
          const message = `${description} (${JSON.stringify(data)})`;
          expect.soft(validator.safeParse(data).success, message).toBe(valid);
        }
      });
    });
  }
);
