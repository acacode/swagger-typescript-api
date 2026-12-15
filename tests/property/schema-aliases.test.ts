import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { describe, expect, it, vi } from "vitest";
import type * as z from "zod/mini";

import { writeFiles } from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

describe("Schema aliases", () => {
  it("keeps literal data distinct from compiler metadata in dictionary indexes", async () => {
    await new Hegel(async (tc) => {
      const name = tc.draw(
        gs.sampledFrom([
          "__proto__",
          "itemsDeclared",
          "docs",
          "additional",
          "patterns",
          "value",
        ])
      );

      const value = tc.draw(gs.integers({ minValue: -8, maxValue: 8 }));

      const entry = (item: number) => ({
        const: { kind: "checked", type: "integer", [name]: item },
      });

      const properties = { first: entry(value) };

      const schemas = {
        Shared: {
          type: "object",
          properties,
          additionalProperties: properties.first,
        },
        Copy: {
          type: "object",
          properties,
          additionalProperties: entry(value),
        },
        Different: {
          type: "object",
          properties,
          additionalProperties: entry(value + 1),
        },
      };

      const source = doc({ openapi: "3.2.1", components: { schemas } });
      const result = await pets({ source, client: false });
      expect(result.diagnostics).toMatchObject([
        {
          code: "SCHEMA_APPROXIMATION",
          source: { pointer: "/components/schemas/Different" },
        },
      ]);
    })
      .settings({ testCases: 16 })
      .databaseKey("sta.dictionary-literal-keys")
      .run();
  });

  it(
    "preserves the independent bounds on two paths through the same aliases",
    { timeout: 30_000 },
    async () => {
      await new Hegel(async (tc) => {
        const minimum = tc.draw(gs.integers({ minValue: -100, maxValue: 100 }));

        const maximum =
          minimum + tc.draw(gs.integers({ minValue: 1, maxValue: 20 }));

        const wrappers = tc.draw(
          gs.arrays(gs.sampledFrom(["$ref", "allOf", "oneOf", "anyOf"]), {
            minSize: 2,
            maxSize: 12,
          })
        );

        const aliases: Raw = {};

        for (const [index, kind] of wrappers.entries()) {
          const target = ref(`Link${index + 1}`);
          aliases[`Link${index}`] =
            kind === "$ref" ? target : { [kind]: [target] };
        }

        aliases[`Link${wrappers.length}`] = { type: "integer" };
        const target = ref("Link0");
        const upper = tc.draw(gs.booleans()) ? target : ref("Link0");
        const paths = [ref("Lower"), ref("Upper")];

        const schemas = {
          ...aliases,
          Alias: target,
          Lower: { ...ref("Alias"), minimum },
          Upper: { allOf: [upper, { maximum }] },
          Both: { allOf: tc.draw(gs.booleans()) ? paths : paths.toReversed() },
        };

        const source = doc({ openapi: "3.1.0", components: { schemas } });
        const directory = await temporaryClientDirectory();
        await writeFiles(await pets({ source }), { directory });

        const { BothSchema, LowerSchema, UpperSchema, Link0Schema } =
          await vi.importActual<{
            BothSchema: z.ZodMiniType;
            LowerSchema: z.ZodMiniType;
            UpperSchema: z.ZodMiniType;
            Link0Schema: z.ZodMiniType;
          }>(pathToFileURL(join(directory, "index.ts")).href);

        for (const value of [
          minimum - 1,
          minimum,
          minimum + 0.5,
          maximum,
          maximum + 1,
        ]) {
          const integer = Number.isInteger(value);
          expect(Link0Schema.safeParse(value).success).toBe(integer);
          expect(LowerSchema.safeParse(value).success).toBe(
            integer && value >= minimum
          );
          expect(UpperSchema.safeParse(value).success).toBe(
            integer && value <= maximum
          );
          expect(BothSchema.safeParse(value).success).toBe(
            integer && value >= minimum && value <= maximum
          );
        }
      })
        .settings({ testCases: 20 })
        .databaseKey("sta.schema-aliases")
        .run();
    }
  );
});
