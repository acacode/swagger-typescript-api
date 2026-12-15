import { describe, expect, it } from "vitest";

import { writeFiles } from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { contents, doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
import { runExample } from "./process.ts";

const resource = (index: number) => `https://example.test/schemas/${index}`;

const ref = (index: number) =>
  index < 4000 ? `#/components/schemas/A${index}` : `${resource(index)}#item`;

const identity = (index: number) =>
  index < 4000 ? {} : { $id: resource(index), $anchor: "item" };

describe("annotated aliases", () => {
  it(
    "retains constraints across 8,000 annotated and dynamic aliases",
    { timeout: 60_000 },
    async () => {
      const schemas: Raw = {
        A8000: { ...identity(8000), type: "integer", minimum: 1 },
      };

      for (let index = 0; index < 8000; index += 1) {
        const next = ref(index + 1);
        schemas[`A${index}`] =
          index % 2 === 0
            ? {
                ...identity(index),
                allOf: [{ $ref: next, title: "Child" }],
                description: `Label ${index}`,
              }
            : { ...identity(index), $dynamicRef: next, $comment: "Alias" };
      }

      schemas["Limited"] = {
        description: "Bounded",
        allOf: [{ $ref: ref(0) }],
        maximum: 2,
      };

      schemas["Wide"] = {
        description: "Signed integer",
        allOf: [{ $ref: ref(8000) }],
        format: "int64",
      };

      const result = await pets({
        source: doc({ openapi: "3.2.1", components: { schemas } }),
      });

      expect(contents(result, "contracts.ts")).toContain("Label 4000");
      await expect(
        consumerDiagnostics(
          result,
          `
            const first: api.A0 = 1;
            const middle: api.A4000 = first;
            const end: api.A8000 = middle;
            const wide: api.Wide = 1n;
            // @ts-expect-error Aliases retain the declared integer type.
            const invalid: api.A0 = "1";
          `
        )
      ).resolves.toStrictEqual([]);
      const directory = await temporaryClientDirectory();
      await writeFiles(result, { directory });
      await runExample(
        directory,
        `
          import assert from "node:assert/strict";
          import {
            A0Schema, A4000Schema, A8000Schema, LimitedSchema, WideSchema
          } from "./index.ts";

          for (const schema of [A0Schema, A4000Schema, A8000Schema, LimitedSchema]) {
            assert.equal(schema.parse(1), 1);
            assert.equal(schema.safeParse(0).success, false);
            assert.equal(schema.safeParse("1").success, false);
          }

          assert.equal(A0Schema.parse(3), 3);
          assert.equal(LimitedSchema.safeParse(3).success, false);
          assert.equal(WideSchema.parse(1n), 1n);
          assert.equal(WideSchema.safeParse(0n).success, false);
        `
      );
    }
  );
});
