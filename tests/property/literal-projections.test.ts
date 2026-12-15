import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { assert, describe, it, vi } from "vitest";
import type * as z from "zod/mini";

import { writeFiles } from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import { schemaDocument } from "../schema.ts";
import { pets, schemaVersions } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";

const positions = [
  "properties",
  "patternProperties",
  "additionalProperties",
  "unevaluatedProperties",
  "items",
  "prefixItems",
  "contains",
  "unevaluatedItems",
] as const;

type Position = (typeof positions)[number];

type Value<T> = T | { n: Value<T> } | [Value<T>];

const arrays = new Set<Position>([
  "items",
  "prefixItems",
  "contains",
  "unevaluatedItems",
]);

function sample<T>(layers: Position[], leaf: T) {
  let value: Value<T> = leaf;

  for (const position of layers) {
    value = arrays.has(position) ? [value] : { n: value };
  }

  return value;
}

function wrap(layers: Position[], leaf: Raw) {
  let schema = leaf;

  for (const position of layers) {
    const type = arrays.has(position) ? "array" : "object";
    let rule: Raw | Raw[] = schema;

    if (position === "properties") {
      rule = { n: schema };
    } else if (position === "patternProperties") {
      rule = { "^n$": schema };
    } else if (position === "prefixItems") {
      rule = [schema];
    }

    schema = { type, [position]: rule };
  }

  return schema;
}

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

function declarations(layers: Position[], first: number) {
  const base = { type: "integer" };
  const exact = wrap(layers, { ...base, format: "int64" });
  const ordinary = wrap(layers, base);
  const left = { const: sample(layers, first) };
  const right = { const: sample(layers, first + 1) };
  const choice = { anyOf: [ref("Left"), right] };

  return {
    Exact: exact,
    Left: left,
    Choice: choice,
    Direct: { ...exact, ...choice },
    Exclusive: { ...exact, oneOf: [left, right] },
    Enumerated: { ...exact, enum: [left.const, right.const] },
    Forward: { allOf: [exact, choice] },
    Reversed: { allOf: [choice, exact] },
    Reused: { allOf: [ref("Exact"), ref("Choice")] },
    Nested: { ...exact, anyOf: [choice, left] },
    Ordinary: { allOf: [ref("Choice"), ordinary] },
  };
}

describe.each(schemaVersions)("OpenAPI %s literal projection", (openapi) => {
  it(
    "preserves the integer representation when regrouping equivalent constraints",
    { timeout: 30_000 },
    async () => {
      await new Hegel(async (tc) => {
        const layers = tc.draw(
          gs.arrays(gs.sampledFrom(positions), { maxSize: 4 })
        );

        const first = tc.draw(gs.integers({ minValue: -20, maxValue: 20 }));
        const source = schemaDocument(openapi, declarations(layers, first));
        const directory = await temporaryClientDirectory();
        await writeFiles(await pets({ source }), { directory });

        const models = await vi.importActual<Record<string, z.ZodMiniType>>(
          pathToFileURL(join(directory, "index.ts")).href
        );

        for (const name of [
          "Direct",
          "Exclusive",
          "Enumerated",
          "Forward",
          "Reversed",
          "Reused",
          "Nested",
          "Ordinary",
        ]) {
          const model = models[`${name}Schema`];
          assert.isDefined(model);

          for (const n of [first, first + 1, first + 2]) {
            for (const leaf of [n, BigInt(n)]) {
              const exact = name !== "Ordinary";
              const input = sample(layers, leaf);
              const result = model.safeParse(input);
              const valid = n !== first + 2 && (exact || leaf === n);

              assert.deepStrictEqual(
                result.success ? result.data : undefined,
                valid ? sample(layers, exact ? BigInt(n) : n) : undefined,
                JSON.stringify({ name, layers, n, bigint: leaf !== n })
              );
            }
          }
        }
      })
        .settings({ testCases: 32, seed: 1879 })
        .databaseKey(`sta.literal-projection.${openapi}`)
        .run();
    }
  );
});
