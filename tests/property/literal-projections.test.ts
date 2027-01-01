import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { assert, describe, it } from "vitest";

import { modelSchemas } from "../schema.ts";
import { schemaVersions } from "../support.ts";
import {
  positions,
  rewritePositions,
  rewrites,
  sample,
  wrap,
} from "./projections.ts";
import type { Position } from "./projections.ts";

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
  it("requires a conversion only when every viable branch supplies it", async () => {
    const integer = { type: "integer" };
    const exact = { ...integer, format: "int64" };
    const empty = { const: null };
    const id = 9_007_199_254_740_993n;
    const record = wrap(["patternProperties"], exact);
    const guard = wrap(["patternProperties"], integer);

    const conditional = (
      keyword: "then" | "else",
      value: typeof record | boolean
    ) => ({
      [keyword]: value,
    });

    const models = await modelSchemas(openapi, {
      Empty: empty,
      Literal: { ...integer, anyOf: [exact, ref("Empty")] },
      Enum: { ...integer, oneOf: [{ enum: ["other", null] }, exact] },
      Then: { ...guard, if: true, ...conditional("then", record) },
      Else: { ...guard, if: empty, ...conditional("else", record) },
      Condition: { ...guard, if: record, else: false },
      Positive: {
        ...guard,
        if: record,
        ...conditional("then", true),
        else: false,
      },
      Intersected: { allOf: [guard, { if: { type: "array" }, else: record }] },
      Mixed: { ...integer, anyOf: [exact, { enum: [0, null] }] },
      Fraction: { type: "number", anyOf: [exact, { const: 0.5 }] },
    });

    for (const name of ["Literal", "Enum"]) {
      const schema = models[`${name}Schema`];
      assert.isDefined(schema);
      assert.strictEqual(schema.safeParse(id).data, id, name);
      assert.isFalse(schema.safeParse(null).success, name);
    }

    for (const name of ["Then", "Else", "Positive", "Intersected"]) {
      const schema = models[`${name}Schema`];
      assert.isDefined(schema);
      assert.deepStrictEqual(schema.safeParse({ n: id }).data, { n: id }, name);
    }

    assert.deepStrictEqual(models["ConditionSchema"]?.parse({ n: 1 }), {
      n: 1,
    });
    assert.isFalse(models["ConditionSchema"]?.safeParse({ n: id }).success);
    assert.strictEqual(models["MixedSchema"]?.safeParse(0).data, 0);
    assert.strictEqual(models["FractionSchema"]?.safeParse(0.5).data, 0.5);
  });

  it("shares conversions only at the positions covered by both constraints", async () => {
    const integer = { type: "integer" };
    const exact = { ...integer, format: "int64" };
    const nil = { type: "null" };
    const guard = wrap(["properties"], integer);
    const record = wrap(["properties"], exact);
    const array = wrap(["items"], exact);
    const dynamic = { type: "object", patternProperties: { "^n": exact } };
    const suffix = { type: "object", patternProperties: { n$: integer } };

    const models = await modelSchemas(openapi, {
      Dependent: { ...record, dependentSchemas: { n: guard } },
      Fallback: {
        ...record,
        anyOf: [wrap(["unevaluatedProperties"], integer), nil],
      },
      Tail: { ...array, anyOf: [wrap(["unevaluatedItems"], integer), nil] },
      OptionalObject: {
        allOf: [
          wrap(["unevaluatedProperties"], exact),
          { anyOf: [guard, { maxProperties: 0 }] },
        ],
      },
      SeparateObject: {
        allOf: [
          wrap(["unevaluatedProperties"], exact),
          { anyOf: [{ ...guard, required: ["n"] }, { required: ["other"] }] },
        ],
      },
      SeparateArray: {
        allOf: [
          wrap(["unevaluatedItems"], exact),
          {
            oneOf: [
              { minItems: 2 },
              { ...wrap(["items"], integer), maxItems: 1 },
            ],
          },
        ],
      },
      EmptyAlternative: {
        allOf: [
          wrap(["unevaluatedItems"], exact),
          {
            oneOf: [
              { maxItems: 0 },
              { ...wrap(["items"], integer), minItems: 1 },
            ],
          },
        ],
      },
      LocalObject: {
        ...wrap(["unevaluatedProperties"], exact),
        anyOf: [guard, nil],
      },
      LocalArray: {
        ...wrap(["unevaluatedItems"], exact),
        oneOf: [nil, wrap(["items"], integer)],
      },
      Dynamic: { ...dynamic, anyOf: [suffix, nil] },
      Regrouped: { allOf: [dynamic, { oneOf: [nil, suffix] }] },
      Ordinary: { ...guard, anyOf: [true, record] },
      OptionalPattern: { ...suffix, anyOf: [true, dynamic] },
      RequiredPattern: { ...suffix, oneOf: [nil, dynamic] },
      PatternChoice: {
        type: "object",
        patternProperties: { "^n": { oneOf: [nil, exact] }, n$: integer },
      },
      OtherKind: integer,
      Reference: { ...guard, anyOf: [ref("OtherKind"), record] },
      Composed: { ...integer, oneOf: [{ allOf: [nil] }, exact] },
      NumericArm: { ...suffix, anyOf: [integer, dynamic] },
      Matched: { ...wrap(["items"], integer), contains: exact },
    });

    const id = 9_007_199_254_740_993n;
    const row = { n: id };
    const keys = { n: id, new: 7n, son: 3 };

    const cases = {
      Dependent: row,
      Fallback: row,
      Tail: [id],
      OptionalObject: row,
      SeparateObject: row,
      SeparateArray: [id],
      EmptyAlternative: [id],
      LocalObject: { n: 7, extra: id },
      LocalArray: [7],
      Dynamic: keys,
      Regrouped: keys,
      Ordinary: { n: 7 },
      OptionalPattern: { n: 7 },
      RequiredPattern: keys,
      PatternChoice: keys,
      Reference: row,
      Composed: id,
      NumericArm: keys,
      Matched: [7],
    };

    for (const [name, value] of Object.entries(cases)) {
      const model = models[`${name}Schema`];
      assert.isDefined(model);
      assert.deepStrictEqual(model.safeParse(value).data, value, name);
    }

    for (const name of ["Dynamic", "Regrouped", "PatternChoice"]) {
      const model = models[`${name}Schema`];
      assert.isDefined(model);
      assert.isFalse(model.safeParse({ ...keys, son: 3n }).success, name);
    }

    assert.isFalse(models["LocalObjectSchema"]?.safeParse(row).success);
    assert.isFalse(models["LocalArraySchema"]?.safeParse([id]).success);
    assert.isFalse(models["MatchedSchema"]?.safeParse([id]).success);
    assert.isFalse(models["OptionalPatternSchema"]?.safeParse(row).success);
    assert.isFalse(
      models["OptionalObjectSchema"]?.safeParse({ n: 2 ** 63 }).success
    );
    assert.deepStrictEqual(
      models["SeparateObjectSchema"]?.safeParse({ other: id }).data,
      { other: id }
    );

    for (const name of ["SeparateArray", "EmptyAlternative"]) {
      const model = models[`${name}Schema`];
      assert.isDefined(model);
      assert.deepStrictEqual(model.safeParse([]).data, [], name);
      assert.deepStrictEqual(model.safeParse([id, id]).data, [id, id], name);
    }
  });

  it.each(["unevaluatedProperties", "unevaluatedItems"] as const)(
    "keeps the outer %s constraint independent of branch annotations",
    async (position) => {
      const layers = [position];
      const guard = wrap(layers, { type: "integer" });
      const exact = wrap(layers, { type: "integer", format: "int64" });
      const variants = rewrites(exact, guard);
      const models = await modelSchemas(openapi, { Guard: guard, ...variants });
      const overflow = sample(layers, 2 ** 63);

      assert.isTrue(models["GuardSchema"]?.safeParse(overflow).success);

      for (const name of Object.keys(variants)) {
        const model = models[`${name}Schema`];
        assert.isDefined(model);
        assert.deepStrictEqual(
          model.safeParse(sample(layers, 7)).data,
          sample(layers, 7n),
          name
        );
        assert.isFalse(model.safeParse(overflow).success, name);
      }
    }
  );

  it(
    "keeps the same integer through redundant container constraints",
    { timeout: 30_000 },
    async () => {
      await new Hegel(async (tc) => {
        const layers = tc.draw(
          gs.arrays(gs.sampledFrom(rewritePositions), { maxSize: 4 })
        );

        const exact = wrap(layers, { type: "integer", format: "int64" });
        const guard = wrap(layers, { type: "integer" });
        const variants = rewrites(exact, guard);

        const models = await modelSchemas(openapi, {
          ...variants,
          Guard: guard,
          Overlap: { ...exact, oneOf: [guard, guard] },
        });

        const n = tc.draw(
          gs.bigIntegers({
            minValue: -(2n ** 63n),
            maxValue: 2n ** 63n - 1n,
          })
        );

        const value = sample(layers, n);

        for (const name of Object.keys(variants)) {
          const model = models[`${name}Schema`];
          assert.isDefined(model);
          const label = JSON.stringify({ name, layers, n: String(n) });
          assert.deepStrictEqual(model.safeParse(value).data, value, label);
          assert.deepStrictEqual(
            model.safeParse(sample(layers, 7)).data,
            sample(layers, 7n),
            label
          );

          for (const bad of [String(n), 2n ** 63n, -(2n ** 63n) - 1n]) {
            assert.isFalse(model.safeParse(sample(layers, bad)).success, label);
          }
        }

        assert.deepStrictEqual(
          models["GuardSchema"]?.safeParse(sample(layers, 7)).data,
          sample(layers, 7)
        );
        assert.isFalse(models["OverlapSchema"]?.safeParse(value).success);
      })
        .settings({ testCases: 40, seed: 1879 })
        .databaseKey(`sta.container-projection.${openapi}`)
        .run();
    }
  );

  it(
    "preserves the integer representation when regrouping equivalent constraints",
    { timeout: 30_000 },
    async () => {
      await new Hegel(async (tc) => {
        const layers = tc.draw(
          gs.arrays(gs.sampledFrom(positions), { maxSize: 4 })
        );

        const first = tc.draw(gs.integers({ minValue: -20, maxValue: 20 }));
        const models = await modelSchemas(openapi, declarations(layers, first));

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
