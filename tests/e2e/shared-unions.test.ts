import { describe, expect, it } from "vitest";

import * as Sta from "../../src/index.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { contents, generateForMode } from "../support.ts";

function groupedChoices(groups: number) {
  const allOf = Array.from({ length: 17 }, (_, i) => ({
    anyOf: [0, 1].map((value) => {
      const tag = `tag${i % groups}`;
      const field = `field${i}`;

      return {
        type: "object",
        required: ["child", tag, field],
        properties: {
          [tag]: { const: value },
          [field]: { const: value },
          child: {
            anyOf: ["a", "b"].map((key) => ({
              type: "object",
              required: [key],
              properties: {
                [key]: {
                  type: "string",
                  description: `Entry ${i} in arm ${value}`,
                },
              },
            })),
          },
        },
      };
    }),
  }));

  return schemaDocument("3.1.2", { Row: { allOf } });
}

describe("Repeated inline unions", () => {
  it.each([2, 4, 10])(
    "keeps a repeated inline union usable across %i independent tag groups",
    async (groups) => {
      const result = await generateForMode(
        groupedChoices(groups),
        "standalone"
      );

      expect(contents(result)).toContain("Entry 0 in arm 0");
      expect(contents(result)).toContain("Entry 16 in arm 1");

      const diagnostics = await consumerDiagnostics(
        result,
        `
        type Child = api.Row["child"];
        const left: Child = { a: "left" };
        const right: Child = { b: "right" };
        const /*TS2322*/empty/*end*/: Child = {};
        type First = Extract<api.Row, { tag0: 0 }>;
        const independent: First["field1"] = 1;
        const /*TS2322*/mixed/*end*/: First["field${groups}"] = 1;
      `
      );

      expect(diagnostics).toStrictEqual([]);
    }
  );

  it("still bounds independent tag choices with the same child", async () => {
    const result = await Sta.generate({
      source: groupedChoices(17),
      client: false,
    });

    expect(result.ok).toBeFalsy();
    expect(result.diagnostics.at(-1)).toMatchObject({
      code: "SCHEMA_EXPANSION",
      source: { pointer: "/components/schemas/Row" },
    });
  });
});
