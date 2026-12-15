import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";

import type { JsonValue, Raw } from "../../src/ir.ts";
import { schemaDocument, validators } from "../schema.ts";
import { schemaVersions } from "../support.ts";
import { useJsonSchemaRs, validateBatch } from "./jsonschema-rs.ts";
import { validateBase } from "./schema-base.ts";

type Schema = Raw | boolean;

const leaves = gs.sampledFrom<Schema>([
  true,
  false,
  { type: "integer" },
  { type: "boolean" },
  { type: "object" },
  { type: ["string", "null"] },
  { type: ["integer", "object"] },
  { enum: [null, 1, "a"] },
  { const: 1 },
  { minimum: 1 },
  { minLength: 1 },
  { maxItems: 1 },
  { required: ["x"] },
  { propertyNames: { maxLength: 1 } },
]);

const keyword = gs.sampledFrom(["allOf", "anyOf", "oneOf"]);

const schemaTree = gs.recursive<Schema>(
  leaves,
  (child) =>
    gs.oneOf<Schema>(
      gs
        .tuples(keyword, child, child)
        .map(([kind, a, b]) => ({ [kind]: [a, b] })),
      child.map((not) => ({ not })),
      gs
        .tuples(gs.sampledFrom(["then", "else"]), child, child)
        .map(([branch, condition, rule]) => ({
          if: condition,
          [branch]: rule,
        })),
      child.map((x) => ({ properties: { x }, required: ["x"] })),
      child.map((x) => ({
        patternProperties: { "^x": x },
        additionalProperties: false,
      })),
      child.map((x) => ({ dependentSchemas: { x } })),
      gs
        .tuples(child, child)
        .map(([first, items]) => ({ prefixItems: [first], items }))
    ),
  { maxDepth: 4, maxLeaves: 12 }
);

const values = gs.recursive<JsonValue>(
  gs.sampledFrom<JsonValue>([null, false, true, 0, 1, 1.5, "", "a"]),
  (child) =>
    gs.oneOf<JsonValue>(
      gs.arrays(child, { maxSize: 3 }),
      gs.record({ x: child }),
      gs.record({ x: child, xy: child })
    ),
  { maxDepth: 4, maxLeaves: 12 }
);

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

function tree(schema: Schema) {
  const branches = [ref("Branch"), { required: ["x"] }];

  return {
    Branch: {
      type: ["object", "null", "integer", "array"],
      properties: {
        x: schema,
        next: ref("Tree"),
      },
    },
    Tree: { type: "object", allOf: branches },
    Reversed: { type: "object", allOf: branches.toReversed() },
  };
}

function cases(extra: JsonValue) {
  const samples: JsonValue[] = [
    null,
    true,
    0,
    1,
    1.5,
    "",
    "a",
    [],
    [1],
    [0, "a"],
    {},
    { x: 1 },
    { x: "" },
    { x: 1, xy: "" },
    extra,
  ];

  return [
    null,
    1,
    [],
    {},
    ...samples.flatMap((x) => [
      { x },
      { x, next: { x, next: { x } } },
      { x, next: { x: extra } },
      { x, next: {} },
    ]),
  ];
}

async function differences(
  schema: Raw,
  instances: JsonValue[],
  expected: boolean[],
  observations: Record<string, boolean[]>
) {
  if (useJsonSchemaRs) {
    observations["jsonschema-rs"] = await validateBatch(schema, instances);
  }

  return Object.entries(observations).flatMap(([name, results]) =>
    instances.flatMap((value, i) =>
      results[i] === expected[i]
        ? []
        : [{ name, value, expected: expected[i], actual: results[i] }]
    )
  );
}

describe.each(schemaVersions)(
  "OpenAPI %s Draft 2020-12 validation",
  (openapi) => {
    const version = openapi.startsWith("3.2.") ? "3.2" : "3.1";

    const document = (schema: Raw) =>
      schemaDocument(openapi, {
        Model: { allOf: [{ items: schema }] },
        Other: { type: "object" },
      }).value;

    it.runIf(useJsonSchemaRs)(
      "checks the Schema Object vocabulary inside nested applicators",
      async () => {
        const inputs: Raw[] = [
          { type: "string", minLength: 0 },
          { type: "string", minLength: -1 },
          { type: "invalid" },
          { discriminator: { propertyName: 1 } },
          { discriminator: { propertyName: "kind", defaultMapping: false } },
          {
            anyOf: [ref("Other")],
            discriminator: { propertyName: "kind", defaultMapping: "Other" },
          },
        ];

        await expect(
          validateBase(version, inputs.map(document))
        ).resolves.toStrictEqual([
          true,
          false,
          false,
          false,
          false,
          version === "3.2",
        ]);
      }
    );

    it(
      "agrees with independent validators through recursive branches and reordered intersections",
      { timeout: 60_000 },
      async () => {
        const ajv = new Ajv2020({ strict: false, validateFormats: false });

        await new Hegel(async (tc) => {
          const schemas = tree(tc.draw(schemaTree));

          if (useJsonSchemaRs) {
            const { value } = schemaDocument(openapi, schemas);
            const [valid] = await validateBase(version, [value]);

            if (valid !== true) {
              throw new Error(
                `Invalid OpenAPI test input: ${JSON.stringify(value)}`
              );
            }
          }

          const instances = cases(tc.draw(values));
          const schema = { ...ref("Tree"), components: { schemas } };
          const validate = ajv.compile(schema);
          const expected = instances.map((value) => validate(value));

          const accepts = await validators(openapi, schemas);
          const back = instances.toReversed();

          await expect(
            differences(schema, instances, expected, {
              forward: instances.map((value) => accepts("Tree", value)),
              backward: back
                .map((value) => accepts("Tree", value))
                .toReversed(),
              reordered: instances.map((value) => accepts("Reversed", value)),
            })
          ).resolves.toStrictEqual([]);
        })
          .settings({ testCases: 64, seed: 1879 })
          .databaseKey(`sta.draft-2020-12.recursive-allof.${openapi}`)
          .run();
      }
    );

    it("does not carry evaluated keys from a failed anyOf branch into a successful one", async () => {
      // Ajv 8.20 retains an annotation from the failed pattern. Core §11 requires discarding it.
      const schema = {
        anyOf: [true, { patternProperties: { "^x": { type: "integer" } } }],
        unevaluatedProperties: false,
      };

      const inputs = [
        { x: "" },
        { x: 1 },
        { x: 1, xy: "" },
        {},
        { x: 1 },
        { x: "" },
      ];

      const expected = [false, true, false, true, true, false];
      const accepts = await validators(openapi, { Model: schema });

      await expect(
        differences(schema, inputs, expected, {
          generated: inputs.map((value) => accepts("Model", value)),
        })
      ).resolves.toStrictEqual([]);
    });
  }
);
