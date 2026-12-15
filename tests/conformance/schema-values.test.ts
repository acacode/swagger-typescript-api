import { assert, describe, expect, it } from "vitest";
import * as z from "zod/mini";

import { validators } from "../schema.ts";
import { schemaVersions } from "../support.ts";
import { leanExamples } from "./lean.ts";

const replay = z.object({
  values: z.array(z.json()).check(z.minLength(336)),
  cases: z
    .array(
      z.object({
        schema: z.json(),
        accepted: z.array(z.boolean()),
      })
    )
    .check(z.minLength(24)),
});

describe.each(schemaVersions)("OpenAPI %s nested values", (openapi) => {
  it.runIf(process.env["STA_LEAN"] === "1")(
    "preserves type guards, branch occurrences and nested constraints",
    { timeout: 60_000 },
    async () => {
      const { values, cases } = await leanExamples("Values", replay);

      expect(new Set(values.map((value) => JSON.stringify(value))).size).toBe(
        values.length
      );

      expect(
        new Set(cases.map(({ schema }) => JSON.stringify(schema))).size
      ).toBe(cases.length);

      const schemas = Object.fromEntries(
        cases.map(({ schema }, i) => [`Sample${i}`, schema])
      );

      const accepts = await validators(openapi, schemas);

      for (const [i, { schema, accepted }] of cases.entries()) {
        expect(accepted).toHaveLength(values.length);
        expect(accepted).toContain(true);
        expect(accepted).toContain(false);

        for (const [index, value] of values.entries()) {
          assert.strictEqual(
            accepts(`Sample${i}`, value),
            accepted[index],
            JSON.stringify({ schema, value })
          );
        }
      }
    }
  );
});
