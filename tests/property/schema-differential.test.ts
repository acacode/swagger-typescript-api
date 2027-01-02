import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Ajv2020 } from "ajv/dist/2020.js";
import { assert, describe, expect, it } from "vitest";

import { kindAnalysis } from "../../src/dialects/predicate.ts";
import type { JsonValue, Raw } from "../../src/ir.ts";
import { schemaDocument, validators } from "../schema.ts";
import { schemaVersions } from "../support.ts";
import { read } from "../unit/input/helpers.ts";
import { useJsonSchemaRs, validateBatch } from "./jsonschema-rs.ts";
import type { ValidationTarget } from "./jsonschema-rs.ts";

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

const logical = (child: typeof leaves) =>
  gs
    .tuples(keyword, child, child)
    .map(([kind, left, right]) => ({ [kind]: [left, right] }));

const conditional = (child: typeof leaves) =>
  gs
    .tuples(gs.sampledFrom(["then", "else"]), child, child)
    .map(([branch, condition, rule]) => ({ if: condition, [branch]: rule }));

const schemaTree = gs.recursive<Schema>(
  leaves,
  (child) =>
    gs.oneOf<Schema>(
      logical(child),
      child.map((not) => ({ not })),
      conditional(child),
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

const annotations = gs.recursive<Schema>(
  gs.sampledFrom<Schema>([
    true,
    false,
    { items: true },
    { prefixItems: [true, { type: "integer" }] },
    { contains: { const: 1 }, minContains: 0, maxContains: 1 },
    { properties: { x: true }, required: ["x"] },
    { patternProperties: { "^x": { type: "integer" } } },
    { additionalProperties: true },
  ]),
  (child) =>
    gs.oneOf<Schema>(
      logical(child),
      conditional(child),
      child.map((contains) => ({ contains, minContains: 0 })),
      child.map((rule) => ({ prefixItems: [rule] })),
      child.map((rule) => ({ dependentSchemas: { x: rule } })),
      child.map((rule) => ({ properties: { xy: rule } })),
      child.map((rule) => ({ allOf: [rule], unevaluatedItems: false })),
      child.map((rule) => ({ allOf: [rule], unevaluatedProperties: false }))
    ),
  { maxDepth: 5, maxLeaves: 14 }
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

const witnesses = {
  boolean: [false, true],
  null: [null],
  string: ["", "x", "雪"],
  integer: [-1, 0, 1, 23],
  number: [-1.5, 0, 1, 2.5],
  object: [{}, { x: 0 }, { x: 1, xy: [] }],
  array: [[], [1], ["x", 0]],
} satisfies Record<string, JsonValue[]>;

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
  target: ValidationTarget,
  instances: JsonValue[],
  expected: boolean[],
  observations: Record<string, boolean[]>
) {
  if (useJsonSchemaRs) {
    observations["jsonschema-rs"] = await validateBatch(target, instances);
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
          validateBatch({ base: version }, inputs.map(document))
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
      "only proves a whole kind when concrete instances agree",
      { timeout: 60_000 },
      async () => {
        const ajv = new Ajv2020({ strict: false, validateFormats: false });

        await new Hegel(async (tc) => {
          const rule = tc.draw(gs.oneOf(schemaTree, annotations));
          const schema = { allOf: [rule] };
          const source = schemaDocument(openapi, { Model: schema });
          const { graph, schemas } = await read({ source });
          const node = schemas.get("Model");
          assert.isDefined(node);

          const validate = ajv.compile(schema);
          const instances: JsonValue[] = [];
          const expected: boolean[] = [];

          for (const [kind, inputs] of Object.entries(witnesses)) {
            const verdict = kindAnalysis(graph, kind).evaluate(node);

            if (verdict !== null) {
              instances.push(...inputs);
              expected.push(...inputs.map(() => verdict));
            }
          }

          await expect(
            differences(
              { document: source.value, pointer: "/components/schemas/Model" },
              instances,
              expected,
              {
                ajv: instances.map((value) => validate(value)),
              }
            )
          ).resolves.toStrictEqual([]);
        })
          .settings({ testCases: 128, seed: 1879 })
          .databaseKey(`sta.draft-2020-12.kinds.${openapi}`)
          .run();
      }
    );

    it(
      "agrees with independent validators through recursive branches and reordered intersections",
      { timeout: 60_000 },
      async () => {
        const ajv = new Ajv2020({ strict: false, validateFormats: false });

        await new Hegel(async (tc) => {
          const schemas = tree(tc.draw(schemaTree));

          const source = schemaDocument(openapi, schemas);

          if (useJsonSchemaRs) {
            const [valid] = await validateBatch({ base: version }, [
              source.value,
            ]);

            if (valid !== true) {
              throw new Error(
                `Invalid OpenAPI test input: ${JSON.stringify(source.value)}`
              );
            }
          }

          const instances = cases(tc.draw(values));
          const validate = ajv.compile({ ...ref("Tree"), ...source.value });
          const expected = instances.map((value) => validate(value));

          const accepts = await validators(openapi, schemas);
          const back = instances.toReversed();

          await expect(
            differences(
              { document: source.value, pointer: "/components/schemas/Tree" },
              instances,
              expected,
              {
                forward: instances.map((value) => accepts("Tree", value)),
                backward: back
                  .map((value) => accepts("Tree", value))
                  .toReversed(),
                reordered: instances.map((value) => accepts("Reversed", value)),
              }
            )
          ).resolves.toStrictEqual([]);
        })
          .settings({ testCases: 64, seed: 1879 })
          .databaseKey(`sta.draft-2020-12.recursive-allof.${openapi}`)
          .run();
      }
    );

    it("compares valueOf and toString as data when checking uniqueItems", async () => {
      const schema = { type: "array", uniqueItems: true };
      const item = { valueOf: 1, toString: "a" };

      const inputs = [
        [item, { toString: "a", valueOf: 1 }],
        [item, { ...item, valueOf: 2 }],
        [item, { ...item, toString: "b" }],
      ];

      const accepts = await validators(openapi, { Model: schema });
      const validate = new Ajv2020().compile(schema);

      await expect(
        differences({ schema }, inputs, [false, true, true], {
          ajv: inputs.map((value) => validate(value)),
          generated: inputs.map((value) => accepts("Model", value)),
        })
      ).resolves.toStrictEqual([]);
    });

    it("does not carry evaluated keys from a failed anyOf branch into a successful one", async () => {
      // Ajv retains the failed pattern's annotation despite JSON Schema Core §7.7.1.2.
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
        differences({ schema }, inputs, expected, {
          generated: inputs.map((value) => accepts("Model", value)),
        })
      ).resolves.toStrictEqual([]);
    });

    it("only marks matching indices for contains", async () => {
      // Core §10.3.1.3 and §11.2. A match at index one leaves index zero open.
      const schema = { contains: { const: 1 }, unevaluatedItems: false };
      const inputs = [[], [1], [0, 1], [1, 1], [[1], 1], [1, 0], [1]];
      const accepts = await validators(openapi, { Model: schema });

      await expect(
        differences(
          { schema },
          inputs,
          [false, true, false, true, false, false, true],
          {
            generated: inputs.map((value) => accepts("Model", value)),
          }
        )
      ).resolves.toStrictEqual([]);
    });

    it.runIf(useJsonSchemaRs)(
      "preserves successful annotations across inline, shared and repeated references",
      { timeout: 60_000 },
      async ({ signal }) => {
        await new Hegel(async (tc) => {
          // If we throw, Hegel can replay this case during a later test.
          tc.assume(!signal.aborted);
          const rule = tc.draw(annotations);

          const closure = {
            unevaluatedItems: tc.draw(leaves),
            unevaluatedProperties: tc.draw(leaves),
          };

          const inline = { ...closure, allOf: [rule] };

          const schemas = {
            Rule: rule,
            Inline: inline,
            Sibling: { ...ref("Rule"), ...closure },
            Repeated: { ...closure, allOf: [ref("Rule"), ref("Rule")] },
          };

          const { value } = schemaDocument(openapi, schemas);

          await expect(
            validateBatch({ base: version }, [value])
          ).resolves.toStrictEqual([true]);

          tc.assume(!signal.aborted);
          const extra = tc.draw(values);

          const inputs: JsonValue[] = [
            null,
            false,
            1,
            "",
            {},
            [],
            { x: 1 },
            { x: 1, xy: "" },
            [1],
            [1, 0],
            [0, 1],
            [1, 1],
            [true, 1, 0],
            [0, [1], 1],
            extra,
            [extra, 1],
            [1, extra],
            { x: extra },
            { x: 0, xy: extra },
          ];

          const expected = await validateBatch(
            { document: value, pointer: "/components/schemas/Sibling" },
            inputs
          );

          tc.assume(!signal.aborted);

          let accepts;

          try {
            accepts = await validators(openapi, schemas, signal);
          } catch (error) {
            if (signal.aborted && error === signal.reason) {
              tc.reject();
            }

            throw error;
          }

          for (const name of ["Inline", "Sibling", "Repeated"]) {
            const actual = inputs.map((input) => accepts(name, input));
            assert.deepStrictEqual(
              actual,
              expected,
              JSON.stringify({ name, inline, extra })
            );
          }
        })
          .settings({ testCases: 64, seed: 202_012 })
          .databaseKey(`sta.draft-2020-12.evaluated-locations.${openapi}`)
          .run();
      }
    );
  }
);
