import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";
import type * as z from "zod/mini";

import { compileConsumer } from "../consumer.ts";
import { contents, doc, pets } from "../support.ts";

const source = doc({
  openapi: "3.1.0",
  paths: {},
  components: {
    schemas: {
      State: {
        type: "string",
        enum: ["red", "blue"],
        "x-enumNames": ["Hot", "Cold"],
        "x-enumDescriptions": ["Warm shade", "Cold shade"],
      },
      Rank: { type: "number", enum: [-2, 0.25] },
      Nullable: { type: ["string", "null"], enum: ["yes", null] },
      Wide: { type: "integer", format: "int64", enum: [-1, 2] },
      Box: {
        type: "object",
        required: ["size", "state"],
        properties: {
          size: { type: "string", enum: ["small", "large"] },
          state: { $ref: "#/components/schemas/State" },
        },
      },
    },
  },
});

const styles = ["const", "enum", "const-enum", "union"] as const;

describe("Enum style", () => {
  it.each(styles)(
    "emits usable standalone %s declarations",
    async (enumStyle) => {
      const result = await pets({ source, client: false, enumStyle });
      const code = contents(result);

      const declaration = {
        const: "export const State =",
        enum: "export enum State {",
        "const-enum": "export const enum State {",
        union: "export type State =",
      };

      expect(code).toContain(declaration[enumStyle]);
      expect(code).toContain("Warm shade");

      const usage =
        enumStyle === "union"
          ? `
      type State = Assert<Equal<api.State, "red" | "blue">>;
      const box: api.Box = {state:"red", size:"small"};
      const rank: api.Rank = -2;
    `
          : `
      const box: api.Box = {state:api.State.Hot, size:api.BoxSizeEnum.Small};
      const negative: -2 = api.Rank.ValueNegative2;
      const fraction: api.Rank = api.Rank.Value0Point25;
      const exact: -1n = api.Wide.ValueNegative1;
      const yes: "yes" = api.Nullable.Yes;
    `;

      await compileConsumer(
        result,
        `
      type Nullable = Assert<Equal<api.Nullable, "yes" | null>>;
      type Wide = Assert<Equal<api.Wide, -1n | 2n>>;
      ${usage}
    `
      );
    }
  );

  it.each(styles)(
    "validates values for %s with the Fetch runtime",
    async (enumStyle) => {
      const result = await pets({ source, client: true, enumStyle });

      const consumer = await compileConsumer(
        result,
        `
      const rank: api.Rank = api.RankSchema.parse(-2);
      const state: api.State = api.StateSchema.parse("red");
    `
      );

      const api = await vi.importActual<{
        RankSchema: z.ZodMiniType;
        StateSchema: z.ZodMiniType;
        WideSchema: z.ZodMiniType;
        NullableSchema: z.ZodMiniType;
      }>(pathToFileURL(join(dirname(consumer), "index.ts")).href);

      expect(api.RankSchema.parse(-2)).toBe(-2);
      expect(api.RankSchema.safeParse("ValueNegative2").success).toBeFalsy();
      expect(api.StateSchema.safeParse("orange").success).toBeFalsy();
      expect(api.WideSchema.parse(-1n)).toBe(-1n);
      expect(api.NullableSchema.parse(null)).toBeNull();
    }
  );

  it("keeps overlapping named enums usable in allOf", async () => {
    const result = await pets({
      enumStyle: "enum",
      client: false,
      source: doc({
        openapi: "3.1.0",
        paths: {},
        components: {
          schemas: {
            A: { enum: ["a", "b"] },
            B: { enum: ["b", "c"] },
            Shared: {
              allOf: [
                { $ref: "#/components/schemas/A" },
                { $ref: "#/components/schemas/B" },
              ],
            },
          },
        },
      }),
    });

    expect(contents(result)).toContain("export enum A");
    await compileConsumer(
      result,
      `
      type Check = Assert<Equal<api.Shared, "b">>;
      const both: api.Shared = api.A.B;
    `
    );
  });

  it("keeps unrelated intersections nominal despite shared enum values", async () => {
    const result = await pets({
      enumStyle: "enum",
      client: false,
      source: doc({
        openapi: "3.1.0",
        paths: {},
        components: {
          schemas: {
            A: { enum: ["left", "both"] },
            B: { enum: ["right", "both"] },
            Pair: {
              allOf: [
                { $ref: "#/components/schemas/Left" },
                { $ref: "#/components/schemas/Right" },
              ],
            },
            Choice: {
              allOf: [
                {
                  type: "object",
                  required: ["value"],
                  properties: {
                    value: {
                      anyOf: [
                        { $ref: "#/components/schemas/A" },
                        { $ref: "#/components/schemas/B" },
                      ],
                    },
                  },
                },
                { type: "object", properties: { extra: { type: "number" } } },
              ],
            },
            Left: {
              allOf: [
                {
                  type: "object",
                  required: ["a"],
                  properties: { a: { $ref: "#/components/schemas/A" } },
                },
                {
                  type: "object",
                  required: ["x"],
                  properties: { x: { type: "string" } },
                },
              ],
            },
            Right: {
              allOf: [
                {
                  type: "object",
                  required: ["b"],
                  properties: { b: { $ref: "#/components/schemas/B" } },
                },
                {
                  type: "object",
                  required: ["y"],
                  properties: { y: { type: "number" } },
                },
              ],
            },
          },
        },
      }),
    });

    expect(contents(result)).toContain("export enum A");
    await compileConsumer(
      result,
      `
      type Different = Assert<Equal<Equal<api.A, api.B>, false>>;
      type Shared = Assert<Equal<Equal<api.A.Both, api.B.Both>, false>>;
      type PairA = Assert<Equal<api.Pair["a"], api.A>>;
      type PairB = Assert<Equal<api.Pair["b"], api.B>>;
      type Choice = Assert<Equal<api.Choice["value"], api.A | api.B>>;
      type Left = Assert<Equal<api.Left["a"], api.A>>;
      type Right = Assert<Equal<api.Right["b"], api.B>>;
    `
    );
  });

  it.each(["enum", "const-enum"] as const)(
    "keeps discriminator branches inhabited with %s",
    async (enumStyle) => {
      const result = await pets({
        enumStyle,
        client: false,
        source: { kind: "file", path: "tests/spec/discriminator/schema.json" },
      });

      expect(contents(result)).toContain("enum BlockDTOEnum");

      await compileConsumer(
        result,
        `
      const csv: api.BlockDTOWithEnum = {type:api.BlockDTOEnum.Csv, title:"table", text:"header"};
      function inspect(value: api.BlockDTOWithEnum) {
        return value.type === api.BlockDTOEnum.Csv ? value.text : value.fileId;
      }
    `
      );
    }
  );
});
