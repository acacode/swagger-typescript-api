import { describe, expect, it } from "vitest";
import * as z from "zod/mini";

import type { Raw } from "../../src/ir.ts";
import { validators } from "../schema.ts";
import { schemaVersions } from "../support.ts";
import { leanExamples } from "./lean.ts";

const prefix = { patternProperties: { "^x": { type: "integer" } } };
const suffix = { patternProperties: { id$: { enum: [0, ""] } } };
const zero = { const: 0 };

describe.each(schemaVersions)("OpenAPI %s schema composition", (openapi) => {
  it("discards all pattern annotations when one matching property fails", async () => {
    const accepts = await validators(openapi, {
      Closed: {
        anyOf: [true, prefix],
        properties: { xid: true },
        unevaluatedProperties: false,
      },
    });

    expect(accepts("Closed", { x: "" })).toBeFalsy();
    expect(accepts("Closed", { x: 0 })).toBeTruthy();
    expect(accepts("Closed", { x: 0, xid: "" })).toBeFalsy();
  });

  const example = z.object({
    schema: z.json(),
    cases: z
      .array(
        z.object({
          value: z.record(z.string(), z.json()),
          evaluated: z.nullable(z.array(z.string())),
        })
      )
      .check(z.minLength(1)),
  });

  const replay = z.object({
    keys: z.array(z.string()).check(z.minLength(4)),
    examples: z.array(example).check(z.minLength(15)),
  });

  it.runIf(process.env["STA_LEAN"] === "1")(
    "agrees with Lean on acceptance and each evaluated property",
    { timeout: 60_000 },
    async () => {
      const { keys, examples } = await leanExamples("Composition", replay);

      const schemas: Raw = {
        Prefix: prefix,
        Suffix: suffix,
        Zero: zero,
        // All three match xid. Each can also reject a key on its own.
        Triple: {
          patternProperties: {
            ...prefix.patternProperties,
            ...suffix.patternProperties,
            "^(xid|other)$": { not: { const: "" } },
          },
        },
      };

      for (const [index, { schema }] of examples.entries()) {
        const name = `Sample${index}`;
        schemas[name] = schema;

        // Cover every other key, so closure observes this key's annotation alone.
        for (const [probe, key] of keys.entries()) {
          const others = keys.filter((k) => k !== key);
          schemas[`${name}Probe${probe}`] = {
            allOf: [{ $ref: `#/components/schemas/${name}` }],
            properties: Object.fromEntries(others.map((k) => [k, true])),
            unevaluatedProperties: false,
          };
        }
      }

      const accepts = await validators(openapi, schemas);

      for (const [index, { schema, cases }] of examples.entries()) {
        const name = `Sample${index}`;

        // Each key is absent, zero, one or the empty string.
        const inputs = cases.map(({ value }) => JSON.stringify(value));
        expect(new Set(inputs).size).toBe(4 ** keys.length);

        for (const { value, evaluated } of cases) {
          const observed = accepts(name, value)
            ? keys.filter(
                (k, probe) =>
                  Object.hasOwn(value, k) &&
                  accepts(`${name}Probe${probe}`, value)
              )
            : null;

          expect({ schema, value, evaluated: observed }).toStrictEqual({
            schema,
            value,
            evaluated,
          });
        }
      }
    }
  );
});
