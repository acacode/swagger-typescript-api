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
const ref = (name: string) => ({ $ref: `#/$defs/${name}` });
const shared = ref("Shared");
const choices = [ref("Left"), ref("Right")];

const right = {
  allOf: [shared, { if: { required: ["n"] }, else: { required: ["x"] } }],
};

describe.each(fetchModes)("Array annotations in %s", (mode) => {
  it("counts a recursive prefix that has to match contains", async () => {
    const resource = (name: string, oneOf: typeof choices) => ({
      $id: `https://schemas.example.invalid/${name}`,
      $defs: {
        Root: { oneOf, ...closed },
        Left: { ...shared, properties: { x: { const: 1 } } },
        Right: right,
        Shared: { prefixItems: [ref("Root")], contains: shared, ...atMostOne },
      },
      ...ref("Root"),
    });

    const source = schemaDocument("3.1.2", {
      Forward: resource("forward", choices),
      Reversed: resource("reversed", choices.toReversed()),
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const pair: [{}, {}];
        declare const list: [0];
        declare const late: [{}, [false], 1];
        const left: api.Forward = {};
        const right: api.Reversed = { x: 0 };
        const nested: api.Shared = [{}, [false]];
        const single: api.Shared = [{}];
        const /*TS2322*/both/*end*/: api.Forward = list;
        const /*TS2322*/scalar/*end*/: api.Reversed = false;
        const /*TS2322*/twoMatches/*end*/: api.Shared = pair;
        const /*TS2322*/lateMatch/*end*/: api.Shared = late;
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("bounds recursive items that all require the contains predicate", async () => {
    const source = schemaDocument("3.1.2", {
      Collection: {
        $id: "https://schemas.example.invalid/collection",
        $defs: {
          Root: { allOf: choices },
          Left: { ...shared, ...first },
          Right: right,
          Shared: { items: ref("Root"), contains: shared, ...atMostOne },
        },
        ...ref("Root"),
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const pair: [1, 2];
        declare const invalid: ["x"];
        const number: api.Collection = [1];
        const nested: api.Shared = [[1]];
        const scalar: api.Shared = false;
        const /*TS2322*/second/*end*/: api.Shared = pair;
        const /*TS2322*/prefix/*end*/: api.Collection = invalid;
      `
    );

    expect(issues).toStrictEqual([]);
  });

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
      Item: integer,
      Alternative: {
        items: { anyOf: [{ $ref: "#/components/schemas/Item" }, text] },
        contains: { $ref: "#/components/schemas/Item" },
        ...atMostOne,
      },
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
        const some: api.Mixed & api.Typed & api.Header & api.Alternative = mixed;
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
