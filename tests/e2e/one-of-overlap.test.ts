import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument, validators } from "../schema.ts";
import { generateForMode, pets } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const minimum = { minimum: 1 };
const shared = ref("Shared");

const local = (type: string) => ({
  $id: `https://schemas.example.invalid/${type}`,
  $defs: { Value: { type } },
  $ref: "#/$defs/Value",
});

function recursiveChoice(name: string, reverse: boolean) {
  const node = ref(`${name}Node`);
  const left = ref(`${name}Left`);
  const arms = [left, ref(`${name}Right`)];

  return {
    [name]: { oneOf: reverse ? arms.toReversed() : arms },
    [`${name}Left`]: { ...node, properties: { x: { const: 1 } } },
    [`${name}Right`]: {
      ...node,
      if: { required: ["n"] },
      else: { required: ["x"] },
    },
    [`${name}Node`]: {
      properties: { n: ref(name) },
      patternProperties: { "^n": left },
    },
  };
}

describe("Overlapping oneOf alternatives", () => {
  it("excludes kinds that always agree through a shared recursive schema", async () => {
    const arms = [ref("Left"), ref("Right")];

    const schemas = {
      Root: { oneOf: arms, unevaluatedProperties: false },
      Reversed: { oneOf: arms.toReversed(), unevaluatedProperties: false },
      Left: shared,
      Right: { allOf: [shared, minimum] },
      Shared: {
        properties: { n: ref("Root") },
        patternProperties: { "^n": ref("Left"), e$: ref("Right") },
      },
      Either: { anyOf: arms },
      Identical: {
        oneOf: [ref("Left"), { allOf: [shared, true] }],
        unevaluatedProperties: false,
      },
    };

    const source = schemaDocument("3.1.2", schemas);
    const result = await generateForMode(source, "standalone");

    const issues = await consumerDiagnostics(
      result,
      `
      const valid: api.Root & api.Reversed = 0;
      const row = { n: 0 };
      const either: api.Either = row;
      const /*TS2322*/duplicate/*end*/: api.Identical = row;
      type Choice = api.Root | api.Reversed;
      const /*TS2322*/object/*end*/: Choice = row;
      const /*TS2322*/array/*end*/: Choice = [0];
      const /*TS2322*/text/*end*/: Choice = "a";
      const /*TS2322*/flag/*end*/: Choice = false;
      const /*TS2322*/empty/*end*/: Choice = null;
      const /*TS2322*/nested/*end*/: api.Shared = { n: row };
      `
    );

    expect(issues).toStrictEqual([]);

    const accepts = await validators("3.1.2", schemas);

    for (const name of ["Root", "Reversed"]) {
      expect(accepts(name, 0)).toBeTruthy();
      expect(accepts(name, 1)).toBeFalsy();
      expect(accepts(name, { n: 0 })).toBeFalsy();
    }
  });

  it("accepts reversed recursive choices with a pattern on the child", async () => {
    const source = schemaDocument("3.1.2", {
      ...recursiveChoice("Forward", false),
      ...recursiveChoice("Reversed", true),
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
      declare const a: api.Forward, b: api.Reversed;
      const forward: api.Forward = b;
      const reversed: api.Reversed = a;
      const valid: api.Forward = { x: 2, n: {} };
      const /*TS2322*/scalar/*end*/: api.Reversed = 1;
      const child = { x: 2 } as const;
      const wrong: api.Forward = { /*TS2322*/n/*end*/: child };
      const /*TS2322*/missing/*end*/: api.ReversedRight = {};
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("retains every kind on which sibling assertions can disagree", async () => {
    const branches = {
      Shared: { properties: { n: { type: "integer" } } },
      NumberOnly: { oneOf: [true, minimum] },
      StringSibling: { oneOf: [true, minimum], type: "string" },
      Negated: { oneOf: [true, minimum], not: { type: "string" } },
      ArrayOnly: { oneOf: [{ ...shared, prefixItems: [false] }, shared] },
      StringOnly: { oneOf: [shared, { ...shared, not: { type: "string" } }] },
      RowOnly: {
        oneOf: [
          { ...shared, properties: { x: { const: 1 } } },
          {
            allOf: [
              { if: { required: ["n"] }, else: { required: ["x"] } },
              shared,
            ],
          },
        ],
      },
      Mixed: {
        oneOf: [
          { ...shared, ...minimum },
          { ...shared, required: ["x"] },
        ],
      },
      Wide: { type: "integer", format: "int64" },
      Exact: { oneOf: [ref("Wide"), { ...ref("Wide"), ...minimum }] },
      Single: { oneOf: [shared, { allOf: [shared, false] }] },
    };

    const source = schemaDocument("3.2.1", branches);
    const result = await generateForMode(source, "zod");

    const issues = await consumerDiagnostics(
      result,
      `
      const numeric: api.NumberOnly & api.Mixed = 0;
      const kept: api.Negated = 0;
      const wide: api.Exact = 0n;
      const array: api.ArrayOnly = [0];
      const text: api.StringOnly = "a";
      const row: api.RowOnly & api.Mixed = {};
      const another: api.RowOnly = { x: 2 };
      const other: api.Single = false;
      const /*TS2322*/wrongNumber/*end*/: api.NumberOnly = [];
      const /*TS2322*/wrongBigint/*end*/: api.NumberOnly = 0n;
      const /*TS2322*/wrongSibling/*end*/: api.StringSibling = "a";
      const /*TS2322*/wrongNegated/*end*/: api.Negated = false;
      const /*TS2322*/wrongArray/*end*/: api.ArrayOnly = {};
      const /*TS2322*/wrongText/*end*/: api.StringOnly = false;
      const /*TS2322*/wrongRow/*end*/: api.RowOnly = 0;
      const /*TS2322*/wrongMixed/*end*/: api.Mixed = null;
      const /*TS2322*/wrongShared/*end*/: api.Mixed = { n: "x" };
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("preserves scoped references and each direction's projected fields", async () => {
    const source = schemaDocument("3.1.2", {
      Scoped: { oneOf: [local("string"), local("number")] },
      Shared: {
        type: "object",
        required: ["id", "secret"],
        properties: {
          id: { type: "string", readOnly: true },
          secret: { type: "string", writeOnly: true },
        },
      },
      Row: { oneOf: [shared, { ...shared, required: ["extra"] }] },
      Values: { enum: ["hot", "cold", null] },
      Text: {
        oneOf: [ref("Values"), { ...ref("Values"), not: { type: "string" } }],
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, "default"),
      `
      const text: api.Scoped = "tea";
      const number: api.Scoped = 2;
      const input: api.RowInput = { secret: "tea" };
      const output: api.Row = { id: "2" };
      type Distinct = Assert<api.RowInput extends api.Row ? false : true>;
      const choice: api.Text = "hot";
      const /*TS2322*/empty/*end*/: api.Text = null;
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("leaves the scalar representation to a standalone plugin", async () => {
    const result = await pets({
      client: false,
      plugins: [
        {
          name: "decimal",
          mapScalar: ({ type }) => (type === "integer" ? "string" : undefined),
        },
      ],
      source: schemaDocument("3.1.2", {
        Shared: { type: "integer" },
        Amount: { oneOf: [shared, { ...shared, ...minimum }] },
      }),
    });

    const issues = await consumerDiagnostics(
      result,
      `
      const converted: api.Amount = "0";
      const /*TS2322*/raw/*end*/: api.Amount = 0;
      `
    );

    expect(issues).toStrictEqual([]);
  });
});
