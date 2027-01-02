import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument, validators } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

function recursive(name: string, reversed: boolean, swap: boolean) {
  const shared = { $ref: "#/$defs/Shared" };
  const root = { $ref: "#/$defs/Root" };
  const arms = [{ $ref: "#/$defs/Left" }, { $ref: "#/$defs/Right" }];
  const literal = { properties: { x: { const: 1 } } };
  const conditional = { if: { required: ["n"] }, else: { required: ["x"] } };

  return {
    $id: `https://schemas.example.invalid/${name}`,
    $defs: {
      Root: {
        oneOf: reversed ? arms.toReversed() : arms,
        unevaluatedItems: false,
      },
      Left: { ...shared, ...(swap ? conditional : literal) },
      Right: { allOf: [shared, swap ? literal : conditional] },
      Shared: {
        properties: { n: root },
        contains: shared,
        minContains: 0,
        maxContains: 1,
      },
    },
    ...root,
  };
}

const schemas = {
  Forward: recursive("forward", false, false),
  Reversed: recursive("reversed", true, false),
  Swapped: recursive("swapped", false, true),
  Other: recursive("other", true, true),
  Tuple: {
    oneOf: [{ type: "object" }, { prefixItems: [{ type: "integer" }] }],
    unevaluatedItems: false,
  },
};

describe("Array limits on object-only choices", () => {
  it.each(fetchModes)(
    "keeps recursive object intersections assignable in %s",
    async (mode) => {
      const source = schemaDocument("3.1.2", schemas);

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        declare const a: api.Forward, b: api.Reversed, c: api.Swapped, d: api.Other;
        const forward: api.Forward & api.Reversed = a;
        const reversed: api.Reversed & api.Forward = b;
        const swapped: api.Swapped & api.Other = c;
        const other: api.Other & api.Swapped = d;
        const empty: api.Forward = {};
        const value: api.Swapped = { x: 2 };
        const /*TS2322*/array/*end*/: api.Forward = [];
        const tuple: api.Tuple = [1];
        const /*TS2322*/extra/*end*/: api.Tuple = [1, 2];
        `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it("still validates item annotations on arrays", async () => {
    const accepts = await validators("3.1.2", schemas);
    expect(accepts("Forward", {})).toBeTruthy();
    expect(accepts("Swapped", { x: 2 })).toBeTruthy();
    expect(accepts("Forward", [])).toBeFalsy();
    expect(accepts("Tuple", [1])).toBeTruthy();
    expect(accepts("Tuple", [1, 2])).toBeFalsy();
  });
});
