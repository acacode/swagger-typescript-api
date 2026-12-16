import { pathToFileURL } from "node:url";

import { assert, describe, it, vi } from "vitest";
import type * as z from "zod/mini";

import type { Raw } from "../../src/ir.ts";
import { compileConsumer } from "../consumer.ts";
import { positions, rewrites, sample, wrap } from "../property/projections.ts";
import type { Position } from "../property/projections.ts";
import { schemaDocument } from "../schema.ts";
import { pets } from "../support.ts";

// Layers run from the integer outwards. An outer unevaluated keyword
// could see annotations from the added branch. A contains match need
// not apply to every element, so it cannot serve as an element type.
function paths() {
  const inner: Position[][] = [[]];
  const cases: Position[][] = [[]];

  for (const layers of inner) {
    for (const position of positions) {
      if (position === "contains") {
        continue;
      }

      const path = [...layers, position];

      if (path.length < 4) {
        inner.push(path);
      }

      if (!position.startsWith("unevaluated")) {
        cases.push(path);
      }
    }
  }

  return cases;
}

interface Probe {
  input: unknown;
  schema: z.ZodMiniType;
}

async function checkBatch(batch: Position[][], start: number) {
  const schemas: Raw = {};
  const examples: string[] = [];
  const checks = new Map<string, Position[]>();

  for (const [offset, layers] of batch.entries()) {
    const index = start + offset;
    const guardName = `GuardCase${index}`;
    const guard = wrap(layers, { type: "integer" });
    const exact = wrap(layers, { type: "integer", format: "int64" });
    schemas[guardName] = guard;

    const literal = JSON.stringify(sample(layers, "id")).replace(
      '"id"',
      "9007199254740993n"
    );

    for (const [form, schema] of Object.entries(
      rewrites(exact, guard, guardName)
    )) {
      const name = `${form}Case${index}`;
      schemas[name] = schema;
      checks.set(name, layers);
      examples.push(
        `export const ${name} = { input: ${literal} satisfies api.${name}, schema: api.${name}Schema };`
      );
    }
  }

  const source = schemaDocument("3.2.1", schemas);

  const consumer = await compileConsumer(
    await pets({ source }),
    examples.join("\n")
  );

  const probes = await vi.importActual<Record<string, Probe>>(
    pathToFileURL(consumer).href
  );

  for (const [name, layers] of checks) {
    const probe = probes[name];
    const label = `${name} at ${layers.join("/")}`;

    assert.isDefined(probe, label);
    const { input, schema } = probe;
    assert.deepStrictEqual(
      schema.safeParse(input).data,
      sample(layers, 9_007_199_254_740_993n),
      label
    );
    assert.deepStrictEqual(
      schema.safeParse(sample(layers, 7)).data,
      sample(layers, 7n),
      label
    );
    const min = -(2n ** 63n);
    assert.deepStrictEqual(
      schema.safeParse(sample(layers, min)).data,
      sample(layers, min),
      label
    );

    for (const bad of [2n ** 63n, "7"]) {
      assert.isFalse(schema.safeParse(sample(layers, bad)).success, label);
    }
  }

  return checks.size;
}

describe("Nested integer schemas", () => {
  it(
    "compiles and validates every nested integer placement through depth four",
    { timeout: 300_000 },
    async () => {
      const cases = paths();
      let checked = 0;

      // Bound the memory needed to type-check each generated client.
      for (let start = 0; start < cases.length; start += 60) {
        checked += await checkBatch(cases.slice(start, start + 60), start);
      }

      assert.equal(new Set(cases.map((path) => path.join("/"))).size, 2001);
      assert.equal(checked, 16_008);
    }
  );
});
