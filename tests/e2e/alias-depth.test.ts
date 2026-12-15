import { describe, expect, it } from "vitest";

import { generateApi, writeFiles } from "../../src/index.ts";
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
  it("reports a cycle at the unguarded alias even with true branches", async () => {
    const schemas = {
      Link: { allOf: [true, { $ref: "#/components/schemas/Loop" }] },
      Loop: { allOf: [{ $ref: "#/components/schemas/Loop" }, true] },
    };

    await expect(
      generateApi({
        source: doc({ openapi: "3.2.1", components: { schemas } }),
      })
    ).resolves.toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: "SCHEMA_ALIAS_CYCLE",
          source: { pointer: "/components/schemas/Loop" },
        },
      ],
    });
  });

  it("retains directional fields and evaluated properties through recursive aliases", async () => {
    const schemas = {
      Text: { type: "string" },
      Row: {
        type: "object",
        required: ["id", "secret"],
        properties: {
          id: {
            allOf: [
              true,
              { $ref: "#/components/schemas/Text", readOnly: true },
            ],
          },
          secret: {
            allOf: [{ $ref: "#/components/schemas/Text" }, true],
            writeOnly: true,
          },
          next: { $ref: "#/components/schemas/Closed" },
        },
      },
      Alias: { allOf: [true, { $ref: "#/components/schemas/Row" }, true] },
      Closed: {
        allOf: [{ $ref: "#/components/schemas/Alias" }, true],
        unevaluatedProperties: false,
      },
    };

    const result = await pets({
      source: doc({ openapi: "3.2.1", components: { schemas } }),
    });

    await expect(
      consumerDiagnostics(
        result,
        `
          const input: api.ClosedInput = { secret: "one", next: { secret: "two" } };
          const output: api.Closed = { id: "a", next: { id: "b" } };
          // @ts-expect-error Each child in an input requires the write-only field.
          const invalid: api.ClosedInput = { secret: "one", next: {} };
          // @ts-expect-error Each child in an output requires the read-only field.
          const invalidOutput: api.Closed = { id: "a", next: {} };
        `
      )
    ).resolves.toStrictEqual([]);
    const directory = await temporaryClientDirectory();
    await writeFiles(result, { directory });
    await runExample(
      directory,
      `
        import assert from "node:assert/strict";
        import { ClosedSchema, ClosedInputSchema } from "./index.ts";

        const input = { secret: "one", next: { secret: "two" } };
        const output = { id: "a", next: { id: "b" } };
        assert.deepEqual(ClosedInputSchema.parse(input), input);
        assert.deepEqual(ClosedSchema.parse(output), output);
        assert.equal(ClosedInputSchema.safeParse({ ...input, next: {} }).success, false);
        assert.equal(ClosedSchema.safeParse({ ...output, next: {} }).success, false);
        assert.equal(ClosedInputSchema.safeParse({ ...input, id: "a" }).success, false);
        assert.equal(ClosedSchema.safeParse({ ...output, secret: "one" }).success, false);
        assert.equal(ClosedSchema.safeParse({ ...output, extra: true }).success, false);
      `
    );
  });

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
                ...(index >= 4000 && {
                  $schema: "https://json-schema.org/draft/2020-12/schema",
                }),
                $defs: {
                  Label: { type: "string", minLength: index === 4000 ? 2 : 1 },
                },
                "x-label": index,
                allOf: [
                  true,
                  { $ref: next, title: "Child", "x-name": "Alias" },
                  true,
                ],
                description: `Label ${index}`,
              }
            : { ...identity(index), $dynamicRef: next, $comment: "Alias" };
      }

      schemas["Label"] = {
        $ref: `${resource(4000)}#/$defs/Label`,
      };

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
            const label: api.Label = "Name";
            // @ts-expect-error The resource's definition is independent of its integer alias.
            const badLabel: api.Label = first;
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
            A0Schema, A4000Schema, A8000Schema, LabelSchema, LimitedSchema, WideSchema
          } from "./index.ts";

          for (const schema of [A0Schema, A4000Schema, A8000Schema, LimitedSchema]) {
            assert.equal(schema.parse(1), 1);
            assert.equal(schema.safeParse(0).success, false);
            assert.equal(schema.safeParse("1").success, false);
          }

          assert.equal(LabelSchema.parse("Name"), "Name");
          assert.equal(LabelSchema.safeParse("x").success, false);
          assert.equal(A0Schema.parse(3), 3);
          assert.equal(LimitedSchema.safeParse(3).success, false);
          assert.equal(WideSchema.parse(1n), 1n);
          assert.equal(WideSchema.safeParse(0n).success, false);
        `
      );
    }
  );
});
