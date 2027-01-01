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

function recursiveModel(name: string, value: number, reverse = false) {
  const shared = `${name}Node`;
  const $ref = `#/components/schemas/${shared}`;

  const branches = [
    { $ref, properties: { x: { const: value } } },
    { $ref, if: { required: ["n"] }, else: { required: ["x"] } },
  ];

  return {
    [shared]: { properties: { n: { $ref: `#/components/schemas/${name}` } } },
    [name]: { allOf: reverse ? branches.toReversed() : branches },
  };
}

describe("Repeated inline unions", () => {
  it("accepts equivalent recursive intersections in either order", async () => {
    const source = schemaDocument("3.1.2", {
      ...recursiveModel("Forward", 1),
      ...recursiveModel("Reversed", 1, true),
      ...recursiveModel("Other", 2),
    });

    const result = await generateForMode(source, "standalone");

    const diagnostics = await consumerDiagnostics(
      result,
      `
        declare const a: api.Forward, b: api.Reversed;
        const forward: api.Forward = b;
        const reversed: api.Reversed = a;
        const valid: api.Forward = { n: { x: 1 } };
        const other: api.Other = { n: { x: 2 } };
        const /*TS2322*/wrong/*end*/: api.Reversed = { n: { x: 2 } };
        const /*TS2322*/missing/*end*/: api.Forward = {};
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it.each(["items", "items and patterns", "a bounded prefix and patterns"])(
    "accepts reversed allOf with recursion through %s",
    async (mode) => {
      const bounded = mode === "a bounded prefix and patterns";

      function tree(
        name: string,
        reverse: boolean,
        constraint?: { type: string; format?: string }
      ) {
        const node = `${name}Node`;
        const branch = `${name}Branch`;
        const $ref = `#/components/schemas/${node}`;
        const choice = { $ref: `#/components/schemas/${branch}` };
        const parts = [{ $ref, properties: { x: { const: 1 } } }, choice];
        const pattern = constraint ?? (mode === "items" ? undefined : choice);
        const item = { $ref: `#/components/schemas/${name}` };

        return {
          [node]: {
            ...(bounded ? { prefixItems: [item] } : { items: item }),
            ...(pattern && { patternProperties: { "^x": pattern } }),
          },
          [branch]: {
            $ref,
            if: { required: ["n"] },
            else: { required: ["x"] },
          },
          [name]: {
            allOf: reverse ? parts.toReversed() : parts,
            ...(bounded && {
              unevaluatedItems: false,
              unevaluatedProperties: { type: "integer" },
            }),
          },
        };
      }

      const source = schemaDocument("3.1.2", {
        ...tree("Forward", false),
        ...tree("Reversed", true),
        ...tree("Conflict", false, { type: "string" }),
        ...tree("Converted", false, { type: "integer", format: "int64" }),
      });

      const result = await generateForMode(source, "standalone");

      const diagnostics = await consumerDiagnostics(
        result,
        `
          declare const a: api.Forward, b: api.Reversed;
          const forward: api.Forward = b;
          const reversed: api.Reversed = a;
          const ok: api.Forward = [[{ x: 1 }]];
          const ${bounded ? "/*TS2322*/pair/*end*/" : "pair"}: api.Forward = [[{ x: 1 }, { n: "ok" }]];
          const branch: api.ForwardBranch = { x: 2 };
          const converted: api.Converted = { x: 1n };
          const one: { x: 1 } = { x: 1 };
          const /*TS2322*/conflict/*end*/: api.Conflict = one;
          const /*TS2322*/unconverted/*end*/: api.Converted = one;
          const /*TS2322*/wrong/*end*/: api.Reversed = [{ x: 2 }];
          const /*TS2322*/missing/*end*/: api.Forward = {};
        `
      );

      expect(diagnostics).toStrictEqual([]);
    }
  );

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
