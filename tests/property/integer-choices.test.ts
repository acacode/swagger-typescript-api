import { inspect } from "node:util";

import { assert, describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { compileExample, writeClient } from "../consumer.ts";
import { mark } from "../diagnostics.ts";
import { importSchemas, schemaDocument } from "../schema.ts";
import { pets } from "../support.ts";

const integer = { type: "integer" };
const exact = { ...integer, format: "int64" };
const pairs = ["", "a", "b", "ab"];
const triples = [...pairs, "c", "ac", "bc", "abc"];

function fields(keys: string, big: string) {
  const properties = Object.fromEntries(
    Array.from(keys, (key) => [key, big.includes(key) ? exact : integer])
  );

  return { type: "object", required: Object.keys(properties), properties };
}

const alternatives = (masks: string[]) =>
  masks.flatMap((a) => masks.flatMap((b) => (a === b ? [] : [[a, b]])));

// Constrain an arbitrary subset of three fields to number. Only one arm
// of the pair may assign bigint to all of its designated fields.
function* guarded() {
  const groups = alternatives(triples);

  for (const plain of triples) {
    const ordinary = plain.split("");

    for (const options of groups) {
      const matches = options.filter(
        (mask) => !ordinary.some((key) => mask.includes(key))
      );

      const [big] = matches;

      if (matches.length === 1 && big !== undefined) {
        yield {
          name: `Plain${plain}With${options.join("X")}`,
          schema: {
            ...fields(plain, ""),
            anyOf: options.map((mask) => fields("abc", mask)),
          },
          input: { a: 1, b: 2, c: 3 },
          big,
        };
      }
    }
  }
}

// Two anyOf groups over two fields. Only the common arm can satisfy both.
function* intersected() {
  const groups = alternatives(pairs);

  for (const left of groups) {
    for (const right of groups) {
      const common = left.filter((mask) => right.includes(mask));
      const [big] = common;

      if (common.length === 1 && big !== undefined) {
        yield {
          name: `Pair${left.join("X")}With${right.join("X")}`,
          schema: {
            allOf: [left, right].map((options) => ({
              anyOf: options.map((mask) => fields("ab", mask)),
            })),
          },
          input: { a: 1, b: 2 },
          big,
        };
      }
    }
  }
}

describe("Integer representations", () => {
  const title =
    "accepts the unique representation and rejects each single-field swap";

  it(title, { timeout: 30_000 }, async () => {
    const cases = [...guarded(), ...intersected()];

    const schemas: Raw = Object.fromEntries(
      cases.map(({ name, schema }) => [name, schema])
    );

    expect(Object.keys(schemas)).toHaveLength(182 + 96);
    const result = await pets({ source: schemaDocument("3.2.1", schemas) });
    const directory = await writeClient(result);
    const models = await importSchemas(directory);
    const examples: string[] = [];

    for (const { name, input, big } of cases) {
      const schema = models[`${name}Schema`];
      assert.isDefined(schema);

      const expected = Object.fromEntries(
        Object.entries(input).map(([key, value]) => [
          key,
          big.includes(key) ? BigInt(value) : value,
        ])
      );

      const parsed = schema.parse(input);
      assert.deepStrictEqual(parsed, expected, name);
      examples.push(`const actual${name}: api.${name} = ${inspect(parsed)};`);

      for (const [key, value] of Object.entries(input)) {
        const swapped = big.includes(key) ? value : BigInt(value);
        const wrong = `wrong${name}_${key}`;
        const rejected = mark(2322, `rejected${name}_${key}`);
        examples.push(
          `const ${wrong} = ${inspect({ ...expected, [key]: swapped })};`,
          `const ${rejected}: api.${name} = ${wrong};`
        );
      }
    }

    await compileExample(directory, examples.join("\n"));
  });
});
