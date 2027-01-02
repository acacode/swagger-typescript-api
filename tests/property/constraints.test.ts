import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { describe, expect, it, vi } from "vitest";
import type * as z from "zod/mini";

import * as Sta from "../../src/index.ts";
import { isNumber } from "../../src/input/values.ts";
import openapi from "../../vendor/openapi/3.0.json" with { type: "json" };
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory, temporaryDirectory } from "../temporary.ts";

const { type, minLength } = openapi.definitions.Schema.properties;

describe("JSON Schema array constraints", () => {
  it("collects all and only successful item matches on each parse", async () => {
    const schemas = {
      Model: {
        anyOf: [
          { contains: { type: "integer" }, minContains: 1, maxContains: 2 },
          { contains: { type: "string" }, minContains: 0 },
        ],
        unevaluatedItems: { type: "boolean" },
      },
      Other: { anyOf: [true, { properties: { extra: true } }] },
    };

    const source = doc({ openapi: "3.1.1", components: { schemas } });
    const directory = await temporaryClientDirectory();
    await Sta.write(await pets({ source }), { directory });

    const { ModelSchema, OtherSchema } = await vi.importActual<{
      ModelSchema: z.ZodMiniType;
      OtherSchema: z.ZodMiniType;
    }>(pathToFileURL(join(directory, "index.ts")).href);

    const read = vi.fn<() => boolean>(() => true);
    OtherSchema.parse(
      Object.defineProperty({}, "extra", { get: read, enumerable: true })
    );
    expect(read).not.toHaveBeenCalled();

    const arrays = gs.arrays(gs.sampledFrom([0, 1, "a", false, null]), {
      maxSize: 8,
    });

    await new Hegel((tc) => {
      const input = tc.draw(arrays);
      const next = tc.draw(arrays);
      const reused = [...input];

      for (const items of [input, next, input]) {
        reused.splice(0, reused.length, ...items);
        const integers = items.filter(isNumber);
        const valid = integers.length <= 2 && !items.includes(null);
        expect(ModelSchema.safeParse(reused).success).toBe(valid);
      }
    })
      .databaseKey("sta.array-evaluation")
      .run();
  });
});

describe("JSON Schema number constraints", () => {
  it("checks multiples of 3e-20 across decimal exponents in patterned values", async () => {
    const schemas = {
      Model: {
        patternProperties: { "^x": { type: "number", multipleOf: 3e-20 } },
      },
    };

    const source = doc({ openapi: "3.1.1", components: { schemas } });
    const directory = await temporaryClientDirectory();
    await Sta.write(await pets({ source }), { directory });

    const { ModelSchema } = await vi.importActual<{
      ModelSchema: z.ZodMiniType;
    }>(pathToFileURL(join(directory, "index.ts")).href);

    await new Hegel((tc) => {
      const coefficient = tc.draw(
        gs.integers({ minValue: -9999, maxValue: 9999 })
      );

      const exponent = tc.draw(gs.integers({ minValue: -20, maxValue: 300 }));
      const x = Number(`${coefficient}e${exponent}`);

      const divisible = Number.isInteger(x)
        ? BigInt(x) % 3n === 0n
        : coefficient % 3 === 0;

      expect(ModelSchema.safeParse({ x }).success).toBe(divisible);
    })
      .settings({ testCases: 100 })
      .databaseKey("sta.pattern-multiple-of")
      .run();
  });
});

describe("OpenAPI 3.0 enum constraints", () => {
  it(
    "exports only members satisfying string lengths, numeric bounds and exclusions",
    { timeout: 30_000 },
    async () => {
      await new Hegel(async (tc) => {
        const exclude = tc.draw(gs.sampledFrom(type.enum));
        // Three type names have six letters, so every range retains members after exclusion.
        const first = tc.draw(gs.integers({ minValue: 4, maxValue: 6 }));
        const last = tc.draw(gs.integers({ minValue: 6, maxValue: 8 }));
        const exclusiveMinimum = tc.draw(gs.booleans());
        const exclusiveMaximum = tc.draw(gs.booleans());

        const schemas = {
          Kind: {
            ...type,
            allOf: [{ minLength: first }, { maxLength: last }],
            not: { enum: [exclude] },
          },
          Length: {
            ...minLength,
            enum: Array.from({ length: last + 2 }, (_, index) => index),
            allOf: [
              { minimum: first - Number(exclusiveMinimum), exclusiveMinimum },
              { maximum: last + Number(exclusiveMaximum), exclusiveMaximum },
            ],
          },
        };

        const source = doc({
          openapi: "3.0.3",
          info: { title: "Enums", version: "1" },
          paths: {},
          components: { schemas },
        });

        const directory = await temporaryDirectory();
        await Sta.write(await pets({ source, client: false }), { directory });

        const { Kind, Length } = await vi.importActual<{
          Kind: Record<string, string>;
          Length: Record<string, number>;
        }>(pathToFileURL(join(directory, "index.ts")).href);

        const lengths = Array.from(
          { length: last - first + 1 },
          (_, index) => first + index
        );

        const kinds = type.enum.filter(
          (name) => name !== exclude && lengths.includes(name.length)
        );

        expect(new Set(Object.values(Length))).toStrictEqual(new Set(lengths));
        expect(new Set(Object.values(Kind))).toStrictEqual(new Set(kinds));
      })
        .settings({ testCases: 50 })
        .databaseKey("sta.enum-constraints")
        .run();
    }
  );
});
