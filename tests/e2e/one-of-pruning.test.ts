import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument, validators } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const required = { required: ["x"] };
const conditional = { if: { required: ["n"] }, else: required };

function recursive(name: string, reverse: boolean, tuple = false) {
  const shared = { $ref: "#/$defs/Shared" };
  const arms = [{ $ref: "#/$defs/Left" }, { $ref: "#/$defs/Right" }];
  const root = { $ref: "#/$defs/Root" };

  return {
    $id: `https://schemas.example.invalid/${name}`,
    $defs: {
      Root: {
        oneOf: reverse ? arms.toReversed() : arms,
        ...(tuple && { unevaluatedItems: false }),
      },
      Left: { ...shared, ...required },
      Right: { allOf: [shared, conditional] },
      Shared: tuple ? { prefixItems: [root] } : { properties: { n: root } },
    },
    ...root,
  };
}

const schemas = {
  Forward: recursive("forward", false),
  Reversed: recursive("reversed", true),
  Tuple: recursive("tuple", false, true),
  Other: recursive("other", true, true),
  Either: { oneOf: [required, conditional] },
  Empty: { oneOf: [conditional, { allOf: [conditional] }] },
};

describe("Contradictory oneOf key requirements", () => {
  it.each(fetchModes)(
    "keeps recursive assignments independent of branch order in %s",
    async (mode) => {
      const source = schemaDocument("3.1.2", schemas);

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        declare const forward: api.Forward, reversed: api.Reversed;
        const together: api.Forward & api.Reversed = forward;
        const swapped: api.Reversed & api.Forward = reversed;
        declare const tuple: api.Tuple, other: api.Other;
        const one: api.Tuple & api.Other = tuple;
        const two: api.Other & api.Tuple = other;
        const value: api.Tuple = { n: true, other: "ok" };
        const /*TS2322*/missing/*end*/: api.Tuple = {};
        type Empty = Assert<Equal<api.Empty, never>>;
        const valid: api.Either = { n: true };
        const both = { n: true, x: 1 };
        const /*TS2322*/invalid/*end*/: api.Either = both;
        `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it("preserves the original conditional checks", async () => {
    const accepts = await validators("3.1.2", schemas);
    expect(accepts("Either", { n: true })).toBeTruthy();
    expect(accepts("Either", { n: true, x: 1 })).toBeFalsy();
    expect(accepts("Empty", {})).toBeFalsy();
  });
});
