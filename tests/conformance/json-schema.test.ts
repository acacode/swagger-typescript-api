import { readdir, readFile } from "node:fs/promises";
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
  "format-date": 7,
  "format-date-time": 7,
  "format-duration": 7,
  "format-email": 7,
  "format-hostname": 7,
  "format-idn-email": 7,
  "format-idn-hostname": 7,
  "format-ipv4": 7,
  "format-ipv6": 7,
  "format-iri": 7,
  "format-iri-reference": 7,
  "format-json-pointer": 7,
  "format-regex": 7,
  "format-relative-json-pointer": 7,
  "format-time": 7,
  "format-unknown": 7,
  "format-uri": 7,
  "format-uri-reference": 7,
  "format-uri-template": 7,
  "format-uuid": 7,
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
  "optional/dynamicRef": 2,
  "optional/ecmascript-regex": 79,
  "optional/float-overflow": 1,
  "optional/non-bmp-regex": 12,
  "optional/non-schemas": 20,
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

// The suite's validation/README.md ends the range at the first release
// at or above the draft under test. For example, "=3,7" includes 2020-12.
const draft2020 = z
  .string()
  .regex(/^(?:<=|=)?\d+(?:,(?:<=|=)?\d+)*$/u)
  .transform((selector) => {
    let matches = true;

    for (const term of selector.split(",")) {
      const version = Number(term.replace(/^(?:<=|=)/u, ""));

      if (term.startsWith("<=")) {
        matches = version >= 2020;
      } else if (term.startsWith("=")) {
        matches = version === 2020;
      } else {
        matches = version <= 2020;
      }

      if (version >= 2020) {
        break;
      }
    }

    return matches;
  })
  .default(true);

const example = z.object({
  description: z.string(),
  data: jsonDocument,
  valid: z.boolean(),
});

const group = z.object({
  description: z.string(),
  compatibility: draft2020,
  tags: z.array(z.enum(["format-annotation", "format-assertion"])).default([]),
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

const directory = "vendor/json-schema-test-suite/validation/tests";
const inventory = new Map(Object.entries(exampleCounts));

// Custom meta-schemas have a separate rejection test. Check that every
// other unlisted file still has zero cases for this draft.
for (const file of await readdir(directory)) {
  const key = file.slice(0, -5);

  if (file.endsWith(".json") && key !== "vocabulary" && !inventory.has(key)) {
    inventory.set(key, 0);
  }
}

const suites = await Promise.all(
  [...inventory].map(async ([keyword, count]) => {
    const path = join(directory, `${keyword}.json`);
    const file = suite.safeParse(JSON.parse(await readFile(path, "utf-8")));

    if (!file.success) {
      throw new Error(`Invalid JSON Schema tests in ${path}`, {
        cause: file.error,
      });
    }

    const groups = file.data.tests.filter(
      ({ compatibility, tags }) =>
        compatibility && !tags.includes("format-assertion")
    );

    const total = groups.flatMap(({ tests }) => tests).length;

    if (total !== count) {
      throw new Error(
        `${path} has ${total} applicable examples, expected ${count}`
      );
    }

    return { keyword, groups };
  })
);

describe.each(suites.filter(({ groups }) => groups.length > 0))(
  "JSON Schema 2020-12 $keyword",
  ({ groups }) => {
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
