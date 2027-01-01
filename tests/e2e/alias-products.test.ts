import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { generateForMode } from "../support.ts";

const condition = { if: { required: ["n"] }, else: { required: ["x"] } };

const literal = {
  keyword: "allOf",
  first: condition,
  second: { properties: { x: { const: 1 } } },
};

const assignments = `
  declare const a: api.Forward, b: api.Reversed;
  const forward: api.Forward & api.Reversed = a;
  const reversed: api.Reversed & api.Forward = b;
  const absent: api.Forward = null;
  const flag: api.Reversed = false;
  const text: api.Forward = "text";
  const scalar: api.Reversed = 0;
  const empty: api.Forward = [];
`;

describe("Intersections of equivalent aliases", () => {
  it("checks tuple choices separately from the dictionary", async () => {
    const branches = Array.from({ length: 64 }, (_, i) => ({
      prefixItems: [{ const: i }],
    }));

    const unevaluatedProperties = { type: "integer" };

    const source = schemaDocument("3.1.2", {
      Forward: { anyOf: branches, unevaluatedProperties },
      Reversed: { anyOf: branches.toReversed(), unevaluatedProperties },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `${assignments}
        const object: api.Forward & api.Reversed = { x: 1 };
        const tuple: api.Reversed = [63, false];
        declare const invalid: [64];
        const wrong = { x: "1" };
        const /*TS2322*/badObject/*end*/: api.Forward = wrong;
        const /*TS2322*/badTuple/*end*/: api.Reversed = invalid;
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("requires a literal only in the branch that requires its key", async () => {
    const fields = {
      properties: {
        x: { const: 1 },
        n: { type: "string" },
        id: { const: 2, readOnly: true },
        secret: { const: 3, writeOnly: true },
      },
    };

    const source = schemaDocument("3.1.2", {
      Forward: { allOf: [condition, fields] },
      Reversed: { allOf: [fields, condition] },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `${assignments}
        declare const input: api.ReversedInput;
        const both: api.ForwardInput & api.ReversedInput = input;
        const read: api.Forward = { n: "ok", id: 2 };
        const write: api.ForwardInput = { x: 1, secret: 3 };
        const /*TS2322*/hiddenInput/*end*/: api.ForwardInput = { x: 1, id: 2 };
        const /*TS2322*/hiddenOutput/*end*/: api.Forward = { x: 1, secret: 3 };
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it.each([
    {
      name: "required field",
      keyword: "allOf",
      first: { required: ["x"] },
      second: condition,
    },
    { name: "optional literal", ...literal },
    { name: "indexed literal", ...literal, indexed: true },
    { name: "recursive tuple", ...literal, indexed: true, tuple: true },
    {
      name: "prefix",
      keyword: "anyOf",
      first: { prefixItems: [{ type: "integer" }] },
      second: condition,
    },
  ])(
    "$keyword preserves $name constraints under a tuple bound",
    async (example) => {
      const { keyword, first, second } = example;
      const tuple = "tuple" in example;

      function model(name: string, reverse: boolean) {
        const shared = { $ref: "#/$defs/Shared" };
        const left = { $ref: "#/$defs/Left" };
        const right = { $ref: "#/$defs/Right" };

        return {
          $id: `https://schemas.example.invalid/${name}`,
          $ref: "#/$defs/Root",
          $defs: {
            Root: {
              [keyword]: reverse ? [right, left] : [left, right],
              unevaluatedItems: false,
              ...("indexed" in example && {
                unevaluatedProperties: { type: "integer" },
              }),
            },
            Left: { ...shared, ...first },
            Right: { allOf: [shared, second] },
            Shared: tuple
              ? {
                  prefixItems: [{ $ref: "#/$defs/Root" }],
                  patternProperties: { "^x": right },
                }
              : {
                  properties: { n: { $ref: "#/$defs/Root" } },
                  patternProperties: { "^n": left, e$: right },
                },
          },
        };
      }

      const source = schemaDocument("3.1.2", {
        Forward: model("forward", false),
        Reversed: model("reversed", true),
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, "standalone"),
        `${assignments}
          const nested: api.Forward = ${tuple ? "[{ x: 1 }]" : "{ x: 1, n: { x: 1 } }"};
          declare const long: [1, 2];
          const /*TS2322*/extra/*end*/: api.Forward = long;
          declare const wrong: ${tuple ? "[typeof long]" : "{ x: 1, n: typeof long }"};
          const /*TS2322*/child/*end*/: api.Reversed = wrong;
          ${
            "properties" in second
              ? `
            const omitted: api.Forward = { n: 1 };
            const /*TS2322*/wrongValue/*end*/: api.Forward = { x: 2 };
            const /*TS2322*/missingValue/*end*/: api.Reversed = { x: undefined };
          `
              : ""
          }
          ${keyword === "allOf" ? "const /*TS2322*/missing/*end*/: api.Forward = {};" : "const one: api.Forward = [1];"}
        `
      );

      expect(issues).toStrictEqual([]);
    }
  );
});
