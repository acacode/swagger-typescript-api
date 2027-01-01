import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const integer = { type: "integer" };
const wide = { ...integer, format: "int64" };
const text = { type: "string" };
const first = { prefixItems: [integer] };
const closed = { unevaluatedItems: false };
const atMostOne = { minContains: 0, maxContains: 1 };

describe.each(fetchModes)("Array annotations in %s", (mode) => {
  it("requires a matching prefix to cover the whole tuple", async () => {
    const source = schemaDocument("3.1.2", {
      First: first,
      Optional: { anyOf: [{}, first], ...closed },
      Tail: { anyOf: [{}, { items: integer }], ...closed },
      WideMatch: {
        allOf: [{ prefixItems: [wide] }, { contains: integer, ...closed }],
      },
      Literal: { anyOf: [{}, { prefixItems: [{ const: "yes" }] }], ...closed },
      RecordOrList: {
        properties: { id: integer },
        required: ["id"],
        anyOf: [{}, first],
        ...closed,
      },
      Referenced: {
        anyOf: [{ minimum: 1 }, { $ref: "#/components/schemas/First" }],
        ...closed,
      },
      Choice: {
        type: "array",
        anyOf: [{ prefixItems: [text, integer] }, first],
        ...closed,
      },
      Combined: {
        allOf: [first, { prefixItems: [true, text] }],
        ...closed,
      },
      Guard: { if: { prefixItems: [wide] }, ...closed },
      Converted: { allOf: [{ prefixItems: [wide] }], ...closed },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const invalid: ["x"];
        declare const pair: [1, 2];
        interface RecordWithId { id: number }
        declare const row: RecordWithId;
        const record: api.RecordOrList = row;
        function pass<T extends RecordWithId>(value: T): api.RecordOrList { return value; }
        const yes: api.Literal = ["yes"];
        const /*TS2322*/literal/*end*/: api.Literal = invalid;
        const /*TS2322*/extra/*end*/: api.RecordOrList = Object.assign(invalid, row);
        const empty: api.Optional = [];
        const number: api.Optional & api.Referenced = [1];
        const plain: api.Optional = false;
        const scalar: api.Referenced = null;
        const short: api.Choice = [1];
        const long: api.Choice = ["a", 2];
        const combined: api.Combined = [1, "x"];
        const guard: api.Guard = [1];
        const converted: api.Converted & api.WideMatch = [1n];
        const tail: api.Tail = pair;
        const /*TS2322*/wrongTail/*end*/: api.Tail = invalid;
        const /*TS2322*/unevaluated/*end*/: api.Optional = invalid;
        const /*TS2322*/alias/*end*/: api.Referenced = invalid;
        const /*TS2322*/uncovered/*end*/: api.Choice = pair;
        const /*TS2322*/wrongGuard/*end*/: api.Guard = invalid;
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("bounds the length only when every item has to match contains", async () => {
    const source = schemaDocument("3.1.2", {
      All: { contains: true, ...atMostOne },
      ConditionalCount: {
        contains: { properties: { id: integer } },
        ...atMostOne,
      },
      Limited: { contains: integer, ...atMostOne, ...closed },
      Numbers: {
        type: "array",
        items: integer,
        contains: integer,
        ...atMostOne,
      },
      Matches: { allOf: [{ contains: integer }], ...closed },
      Mixed: { contains: integer, ...atMostOne },
      Header: {
        prefixItems: [text],
        contains: integer,
        ...atMostOne,
        ...closed,
      },
      Typed: {
        type: "array",
        items: { type: ["integer", "string"] },
        contains: integer,
        ...atMostOne,
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const pair: [1, 2];
        declare const invalid: ["not a number"];
        declare const mixed: ["a", 1];
        const empty: api.All & api.Limited = [];
        const number: api.All & api.Limited & api.Numbers = [1];
        const scalar: api.All & api.Limited = null;
        const partial: api.ConditionalCount = [1, { id: "not a number" }];
        const reversed: api.ConditionalCount = [{ id: "not a number" }, 1, { id: false }];
        const /*TS2322*/matchedTwice/*end*/: api.ConditionalCount = pair;
        const value: api.Limited = "free";
        const numbers: api.Matches = pair;
        const some: api.Mixed & api.Typed & api.Header = mixed;
        const /*TS2322*/all/*end*/: api.All = pair;
        const /*TS2322*/limited/*end*/: api.Limited = pair;
        const /*TS2322*/wrongItem/*end*/: api.Limited = invalid;
        const /*TS2322*/allNumbers/*end*/: api.Numbers = pair;
        const /*TS2322*/unmatched/*end*/: api.Matches = mixed;
        const /*TS2322*/missing/*end*/: api.Matches = [];
      `
    );

    expect(issues).toStrictEqual([]);
  });
});
