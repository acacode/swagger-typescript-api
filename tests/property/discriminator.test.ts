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

type Schema = z.ZodMiniType & { discriminator: (value: Raw) => string };

describe("OpenAPI 3.2 discriminator hints", () => {
  it("keeps discriminator hints independent of the number of matching alternatives", async () => {
    const branches = ["Bark", "Meow", "Other"];

    const choices = branches.map((name) => ({
      $ref: `#/components/schemas/${name}`,
    }));

    const discriminator = {
      propertyName: "kind",
      mapping: { cat: "Meow", Meow: "Bark", ["__proto__"]: "Meow" },
      defaultMapping: "Other",
    };

    const schemas = {
      Bark: { type: "object", required: ["bark"] },
      Meow: { type: "object", required: ["meow"] },
      Other: { type: "object", required: ["other"] },
      Inclusive: { anyOf: choices, discriminator },
      Exclusive: { oneOf: choices, discriminator },
    };

    const source = doc({ openapi: "3.2.1", components: { schemas } });
    const directory = await temporaryClientDirectory();
    await writeFiles(await pets({ source }), { directory });

    const { InclusiveSchema, ExclusiveSchema } = await vi.importActual<{
      InclusiveSchema: Schema;
      ExclusiveSchema: Schema;
    }>(pathToFileURL(join(directory, "index.ts")).href);

    const samples: [string | null | number, string][] = [
      [null, "Other"],
      [0, "Other"],
      ["?", "Other"],
      ["constructor", "Other"],
      ["cat", "Meow"],
      ["Bark", "Bark"],
      ["Meow", "Bark"],
      ["__proto__", "Meow"],
    ];

    await new Hegel((tc) => {
      const [tag, hint] = tc.draw(gs.sampledFrom(samples));
      const value: Raw = {};

      for (const key of ["bark", "meow", "other"]) {
        if (tc.draw(gs.booleans())) {
          value[key] = true;
        }
      }

      const count = Object.keys(value).length;

      if (tag !== null) {
        value["kind"] = tag;
      }

      expect(InclusiveSchema.discriminator(value)).toBe(hint);
      expect(ExclusiveSchema.discriminator(value)).toBe(hint);
      expect(InclusiveSchema.safeParse(value).success).toBe(count > 0);
      expect(ExclusiveSchema.safeParse(value).success).toBe(count === 1);
    })
      .settings({ testCases: 100 })
      .databaseKey("sta.discriminator-independent-validation")
      .run();
  });
});
