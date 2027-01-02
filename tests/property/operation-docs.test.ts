import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { document, read } from "../unit/input/helpers.ts";

function chain(section: string, target: Raw, overrides: (string | null)[]) {
  const entries: Raw = { Target: { ...target, description: "target" } };

  for (const [index, text] of overrides.entries()) {
    const next =
      index + 1 === overrides.length ? "Target" : `Alias${index + 1}`;

    const alias: Raw = { $ref: `#/components/${section}/${next}` };

    if (text !== null) {
      alias["description"] = text;
    }

    entries[`Alias${index}`] = alias;
  }

  return entries;
}

describe("Reference descriptions", () => {
  it("uses the nearest 3.1 description in a reference chain without moving the schema (#323)", async () => {
    await new Hegel(async (tc) => {
      const overrides = tc.draw(
        gs.arrays(gs.sampledFrom([null, "", "local", "shared"]), {
          minSize: 1,
          maxSize: 6,
        })
      );

      const expected = overrides.find((value) => value !== null) ?? "target";

      const schema = { type: "string" };
      const content = { "application/json": { schema } };

      const post = {
        parameters: [{ $ref: "#/components/parameters/Alias0" }],
        requestBody: { $ref: "#/components/requestBodies/Alias0" },
        responses: { "200": { $ref: "#/components/responses/Alias0" } },
      };

      const source = document({
        openapi: "3.1.1",
        components: {
          parameters: chain(
            "parameters",
            { name: "q", in: "query", schema },
            overrides
          ),
          requestBodies: chain("requestBodies", { content }, overrides),
          responses: chain("responses", { content }, overrides),
        },
        paths: { "/items": { post } },
      });

      const { operations } = await read(source);
      expect(operations[0]).toMatchObject({
        parameters: [
          {
            description: expected,
            schema: {
              location: { pointer: "/components/parameters/Target/schema" },
            },
          },
        ],
        body: { description: expected },
        responses: [{ description: expected }],
      });
    })
      .settings({ testCases: 50 })
      .databaseKey("sta.reference-descriptions")
      .run();
  });
});
