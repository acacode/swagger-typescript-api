import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { assert, describe, expect, it } from "vitest";

import type { JsonValue, Raw } from "../../src/ir.ts";
import { schemaDocument, validators } from "../schema.ts";
import { schemaVersions } from "../support.ts";
import { useJsonSchemaRs, validateBatch } from "./jsonschema-rs.ts";

const ref = (name: string) => ({ $ref: `#/$defs/${name}` });

const sibling = gs.sampledFrom<Raw>([
  {},
  { minimum: 1 },
  { properties: { x: { const: 1 } } },
  { required: ["x"] },
  { prefixItems: [{ type: "integer" }] },
  { not: { type: "string" } },
  {
    if: { required: ["n"] },
    else: { required: ["x"] },
  },
]);

const graph = gs.record({
  join: gs.sampledFrom(["allOf", "anyOf", "oneOf"]),
  left: sibling,
  right: sibling,
  guard: gs.sampledFrom<Raw>([
    { properties: { n: ref("Root") } },
    { prefixItems: [ref("Root")] },
    { items: ref("Root") },
  ]),
  extra: gs.sampledFrom<Raw>([
    {},
    { patternProperties: { "^n": ref("Left"), e$: ref("Right") } },
    { contains: ref("Shared"), minContains: 0, maxContains: 1 },
    { patternProperties: { "^x": ref("Right") } },
  ]),
  closure: gs.sampledFrom<Raw>([
    {},
    { unevaluatedItems: false },
    { unevaluatedProperties: false },
    { unevaluatedProperties: { type: "integer" }, unevaluatedItems: false },
  ]),
});

const values = gs.recursive<JsonValue>(
  gs.sampledFrom<JsonValue>([0, 1, "a", null, {}, []]),
  (child) =>
    gs.oneOf<JsonValue>(
      gs.record({ n: child }),
      gs.record({ ne: child }),
      gs.arrays(child, { maxSize: 2 })
    ),
  { maxDepth: 3, maxLeaves: 4 }
);

describe.each(schemaVersions)(
  "OpenAPI %s shared recursive schemas",
  (openapi) => {
    it.runIf(useJsonSchemaRs)(
      "resolves an anchor in another component and ignores the example",
      async () => {
        const id = "https://schemas.example.invalid/fields";

        const schemas = {
          Alias: { $ref: `${id}#count` },
          Payload: {
            $id: id,
            example: { $anchor: "count", type: "string" },
            $defs: {
              Count: { $anchor: "count", type: "integer", minimum: 1 },
            },
          },
        };

        const { value } = schemaDocument(openapi, schemas);
        const inputs = ["1", 0, 1];

        const expected = await validateBatch(
          { document: value, pointer: "/components/schemas/Alias" },
          inputs
        );

        const accepts = await validators(openapi, schemas);

        expect(expected).toStrictEqual([false, false, true]);
        expect(inputs.map((item) => accepts("Alias", item))).toStrictEqual(
          expected
        );
      }
    );

    it.runIf(useJsonSchemaRs)(
      "agrees with Draft 2020-12 across branch permutations and repeated parses",
      { timeout: 30_000 },
      async () => {
        await new Hegel(async (tc) => {
          const { join, left, right, guard, extra, closure } = tc.draw(graph);
          const branches = [ref("Left"), ref("Right")];

          const resource = (name: string, arms: Raw[]) => ({
            $id: `https://schemas.example.invalid/${openapi}/${name}`,
            $defs: {
              Root: { [join]: arms, ...closure },
              Left: { ...ref("Shared"), ...left },
              Right: { allOf: [ref("Shared"), right] },
              Shared: { ...guard, ...extra },
            },
            ...ref("Root"),
          });

          const schemas = {
            Forward: resource("forward", branches),
            Reversed: resource("reversed", branches.toReversed()),
          };

          const { value } = schemaDocument(openapi, schemas);
          const version = openapi.startsWith("3.2.") ? "3.2" : "3.1";
          await expect(
            validateBatch({ base: version }, [value])
          ).resolves.toStrictEqual([true]);

          const children: JsonValue[] = [
            0,
            1,
            "a",
            {},
            { n: 0 },
            { x: 1 },
            [1],
            tc.draw(values),
          ];

          const inputs = children.flatMap<Raw | JsonValue[]>((n) => [
            { n },
            { n, x: n },
            { ne: n },
            [n],
            [n, 0],
          ]);

          const expected = await validateBatch(
            { document: value, pointer: "/components/schemas/Forward" },
            inputs
          );

          const accepts = await validators(openapi, schemas);

          for (const [name, schema] of Object.entries(schemas)) {
            const check = (index: number, input: JsonValue) => {
              assert.strictEqual(
                accepts(name, input),
                expected[index],
                JSON.stringify({ name, input, schema })
              );
            };

            for (const [index, input] of inputs.entries()) {
              check(index, input);
            }

            const object: Raw = {};
            const array: JsonValue[] = [];

            for (const [index, input] of [...inputs.entries()].toReversed()) {
              if (Array.isArray(input)) {
                array.splice(0, array.length, ...input);

                check(index, array);
                continue;
              }

              for (const key of Object.keys(object)) {
                Reflect.deleteProperty(object, key);
              }

              check(index, Object.assign(object, input));
            }
          }
        })
          .settings({ testCases: 16, seed: 1879 })
          .databaseKey(`sta.draft-2020-12.graphs.${openapi}`)
          .run();
      }
    );
  }
);
