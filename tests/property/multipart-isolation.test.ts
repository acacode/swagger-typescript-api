import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { assert, describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import {
  validationIssues,
  invalidType,
  objectUnion,
} from "../conformance/issues.ts";
import { parts, transport } from "../conformance/transport.ts";

const text = { type: "string" };
const list = { type: "array", items: { type: "integer" } };

const branch = (key: "then" | "else", schema: Raw) => ({ [key]: schema });

// JSON Schema Core §§10.2.2, 10.3.2.1. Inlining an always-applicable
// guard must preserve which name inherits each enclosing field type.
function operations(left: string, right: string, constraint: true | Raw) {
  const required = [left, right];
  const properties = { [left]: constraint, [right]: constraint };
  const guard = { if: { required }, ...branch("then", { properties }) };

  return [false, true].map((shared) => {
    const allOf = [shared ? { $ref: "#Guard" } : guard];

    const schema = {
      type: "object",
      required,
      ...(shared && { $defs: { guard: { ...guard, $anchor: "Guard" } } }),
      if: { properties: { [left]: text } },
      ...branch("then", { allOf, properties: { [left]: text, [right]: list } }),
      else: { allOf, properties: { [left]: list, [right]: text } },
    };

    const content = { "multipart/form-data": { schema } };

    return { requestBody: { required: true, content } };
  });
}

// Keep names distinct, non-numeric and free of MIME quoting characters.
const suffix = gs.text({ alphabet: "abXY09_-.~", maxSize: 8 });
const label = gs.text({ alphabet: "a09 é水", maxSize: 12 });

const part = (name: string, value: string | number) => ({
  headers: { "content-disposition": `form-data; name="${name}"` },
  bytes: Buffer.from(String(value)),
});

describe("Multipart field names in conditional references", () => {
  it.each([
    { name: "object", constraint: {} },
    { name: "boolean", constraint: true },
  ] as const)(
    "keeps text and list roles when sharing a $name constraint",
    async ({ name, constraint }) => {
      await new Hegel(async (tc) => {
        const left = `k.${tc.draw(suffix)}`;
        const candidate = `k.${tc.draw(suffix)}`;
        const right = left === candidate ? `${candidate}-` : candidate;
        const value = tc.draw(label);
        const n = tc.draw(gs.integers({ minValue: -100, maxValue: 100 }));
        const numbers = [n, n + 1];

        const variants = operations(left, right, constraint);
        const send = await transport("3.1.2", variants);

        for (const index of variants.keys()) {
          for (const [invalid, expected] of [
            [value, "array"],
            [numbers, "string"],
          ] as const) {
            const body = { [left]: invalid, [right]: invalid };
            await expect(
              send(
                index,
                { body },
                "Invalid request body",
                validationIssues(objectUnion(invalidType(expected, right)))
              )
            ).resolves.toStrictEqual({ hooks: "" });
          }

          for (const [scalar, repeated] of [
            [left, right],
            [right, left],
          ] as const) {
            const single = part(scalar, value);
            const pair = numbers.map((item) => part(repeated, item));

            for (const reverse of [false, true]) {
              const body = reverse
                ? { [repeated]: numbers, [scalar]: value }
                : { [scalar]: value, [repeated]: numbers };

              const { request } = await send(index, { body });
              assert.isDefined(request, JSON.stringify({ index, body }));
              const fields = await parts(request);
              expect(
                fields.map(({ bytes, headers }) => ({
                  bytes: Buffer.from(bytes),
                  headers: { ...headers },
                }))
              ).toStrictEqual(reverse ? [...pair, single] : [single, ...pair]);
            }
          }
        }
      })
        .settings({ testCases: 12 })
        .databaseKey(`sta.multipart.isolation.${name}`)
        .run();
    }
  );
});
