import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { describe, expect, it, vi } from "vitest";

import { writeFiles } from "../../src/index.ts";
import openapi from "../../vendor/openapi/3.0.json" with { type: "json" };
import { doc, pets } from "../support.ts";
import { temporaryDirectory } from "../temporary.ts";

const { type, minLength } = openapi.definitions.Schema.properties;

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
        await writeFiles(await pets({ source, client: false }), { directory });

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
