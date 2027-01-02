import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument, validators } from "../schema.ts";
import { fetchModes, generateForMode, pets } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const integer = { type: "integer" };
const numeric = { type: "array", items: integer };

const array = { type: "array" };
const nonempty = { ...array, minItems: 1 };

const unrestricted = { ...array, items: {} };
const nonemptyItems = { ...unrestricted, minItems: 1 };
const binary = { type: "string", format: "binary" };

const mixed = {
  type: ["array", "object"],
  properties: { x: integer },
};

const closed = { ...mixed, required: ["x"], additionalProperties: false };

const objectOrArray = {
  anyOf: [{ ...unrestricted, nullable: true }, ref("Row")],
};

const open = { type: "object", additionalProperties: true };
const openRow = { ...open, properties: { x: integer } };
const typedRow = { ...openRow, additionalProperties: { type: "string" } };

const legacyLengths = {
  Nonempty: nonemptyItems,
  Upload: binary,
  BinaryChoice: { oneOf: [unrestricted, nonemptyItems, binary] },
  NamedUpload: {
    oneOf: [unrestricted, nonemptyItems, { ...binary, enum: ["hello"] }],
  },
  ComposedUpload: {
    oneOf: [
      unrestricted,
      nonemptyItems,
      { enum: ["hello"], allOf: [ref("Upload")] },
    ],
  },
  NestedUpload: {
    oneOf: [nonemptyItems, { anyOf: [unrestricted, ref("Upload")] }],
  },
  TextOrUpload: {
    oneOf: [unrestricted, nonemptyItems, { type: "string" }, ref("Upload")],
  },
  OnlyEmpty: { oneOf: [unrestricted, nonemptyItems] },
  MaxOnly: { oneOf: [{ ...unrestricted, maxItems: 2 }, { maxProperties: 1 }] },
  EmptyOnly: {
    oneOf: [{ maxProperties: 1 }, { ...unrestricted, maxItems: 0 }],
  },
  UniqueEmpty: {
    oneOf: [
      { ...unrestricted, maxItems: 0, uniqueItems: true },
      { maxProperties: 1 },
    ],
  },
  UniqueSingle: {
    oneOf: [
      { ...unrestricted, maxItems: 1, uniqueItems: true },
      { maxProperties: 1 },
    ],
  },
  Parent: { ...unrestricted, oneOf: [{}, { minItems: 1 }] },
  ParentWithKeys: {
    ...unrestricted,
    oneOf: [{}, { minItems: 1, minProperties: 1 }],
  },
  Closed: { ...closed, type: "object" },
  Mixed: { oneOf: [nonemptyItems, { anyOf: [unrestricted, ref("Closed")] }] },
  Row: { type: "object", required: ["x"], properties: { x: integer } },
  Repeated: { oneOf: [objectOrArray, objectOrArray] },
  Any: { oneOf: [unrestricted, {}] },
  Minimum: { oneOf: [unrestricted, { minItems: 1, minProperties: 1 }] },
  Open: { oneOf: [nonemptyItems, { anyOf: [unrestricted, open] }] },
  OpenRow: { oneOf: [nonemptyItems, { anyOf: [unrestricted, openRow] }] },
  TypedRow: { oneOf: [unrestricted, { anyOf: [unrestricted, typedRow] }] },
  Implicit: { oneOf: [{ minItems: 1 }, { required: ["x"] }] },
  Extended: {
    oneOf: [{ "x-nullable": true, allOf: [unrestricted] }, nonemptyItems],
  },
  Nullable: {
    oneOf: [
      { ...unrestricted, nullable: true },
      { ...ref("Nonempty"), maxItems: 0 },
      { type: "string" },
    ],
  },
  NonNumeric: { oneOf: [unrestricted, { ...numeric, minItems: 1 }] },
};

const mixedChoice = { oneOf: [nonempty, { type: ["array", "object"] }] };
const namedKeys = { propertyNames: { pattern: "^to" } };
const noConstructor = { not: { required: ["constructor"] } };

const optionalDictionary = {
  anyOf: [{ additionalProperties: { type: "string" } }, { required: ["x"] }],
};

const closedOrRequired = {
  anyOf: [
    { ...unrestricted, maxItems: 0 },
    { ...openRow, additionalProperties: false },
    { type: "object", properties: { x: integer }, required: ["x"] },
  ],
};

const lengths = {
  MixedChoice: mixedChoice,
  AlternativeDictionary: {
    oneOf: [nonempty, optionalDictionary],
    required: ["constructor"],
  },
  SiblingDictionary: { oneOf: [nonempty, {}], ...optionalDictionary },
  ClosedAlternative: { oneOf: [unrestricted, closedOrRequired] },
  ClosedSibling: { allOf: [ref("ArrayChoice"), closedOrRequired] },
  OnlyDictionary: {
    oneOf: [nonempty, { anyOf: [array, typedRow] }],
    required: ["constructor"],
  },
  MethodDictionary: {
    oneOf: [nonempty, { required: ["constructor"] }],
    properties: { x: integer },
    additionalProperties: { type: "string" },
  },
  ArrayChoice: { oneOf: [nonempty, {}] },
  ExclusiveDictionary: {
    allOf: [
      ref("ArrayChoice"),
      { oneOf: [{ additionalProperties: integer }, {}] },
    ],
  },
  MixedDictionary: {
    oneOf: [nonempty, {}],
    anyOf: [typedRow, { required: ["x"] }],
    required: ["constructor"],
  },
  BoundChoice: { oneOf: [array, { minItems: 1 }] },
  Limited: { ...ref("BoundChoice"), maxProperties: 1 },
  ConditionalKeys: {
    allOf: [
      { oneOf: [nonempty, {}] },
      { if: { not: { required: ["constructor"] } }, else: { required: ["x"] } },
    ],
  },
  RequiredMethod: {
    allOf: [
      {
        oneOf: [
          nonempty,
          { ...mixed, additionalProperties: { type: "string" } },
        ],
      },
      { required: ["constructor"] },
    ],
  },
  ConjunctExtras: {
    allOf: [
      mixedChoice,
      { properties: { x: integer }, additionalProperties: { type: "string" } },
    ],
  },
  ConjunctNames: { allOf: [ref("MixedChoice"), namedKeys] },
  ConjunctNot: { allOf: [mixedChoice, noConstructor] },
  RefNot: { ...ref("MixedChoice"), ...noConstructor },
  Untyped: { minItems: 1 },
  BoundAlias: ref("Untyped"),
  BoundChain: ref("BoundAlias"),
  BoundRow: {
    type: "object",
    properties: {
      inline: { maxItems: 0 },
      value: ref("BoundChain"),
      list: { ...array, items: ref("Untyped") },
      children: { ...array, items: ref("BoundRow") },
    },
  },
  RowWithDependency: {
    ...ref("BoundRow"),
    type: "object",
    properties: { value: { dependentRequired: { constructor: ["x"] } } },
  },
  RowWithPattern: {
    ...ref("BoundRow"),
    type: "object",
    properties: { value: { patternProperties: { "^con": integer } } },
  },
  OverlappingRows: {
    oneOf: [
      ref("BoundRow"),
      { type: "object", properties: { value: typedRow } },
    ],
  },
  WithDependency: {
    ...ref("Untyped"),
    dependentRequired: { constructor: ["x"] },
  },
  OnlyEmpty: { oneOf: [array, nonempty] },
  BinaryChoice: legacyLengths.BinaryChoice,
  Nonempty: { ...array, allOf: [true, { minItems: 1 }] },
  Nullable: { oneOf: [ref("Nonempty"), array, { type: "null" }] },
  Inverted: { oneOf: [array, { ...array, not: { maxItems: 0 } }] },
  Positive: { oneOf: [array, { ...array, maxItems: 0 }] },
  Covered: { oneOf: [array, nonempty, { ...array, maxItems: 0 }] },
  NonNumeric: { oneOf: [array, { ...nonempty, items: integer }] },
  Contains: { oneOf: [array, { ...array, contains: integer }] },
  Bounded: { oneOf: [array, { ...nonempty, maxItems: 1 }] },
  Short: { oneOf: [array, { ...array, minItems: 2 }] },
  Long: { oneOf: [array, { ...array, maxItems: 1 }] },
  Large: { oneOf: [array, { ...array, minItems: 1000 }] },
  UnrestrictedItems: { oneOf: [array, { ...nonempty, items: {} }] },
  NoLength: { oneOf: [array, nonempty, { enum: [[], [1]] }] },
  Closed: closed,
  Inline: { oneOf: [nonempty, closed] },
  Linked: { oneOf: [ref("Nonempty"), ref("Closed")] },
  Nested: {
    oneOf: [nonempty, { anyOf: [array, { ...closed, type: "object" }] }],
  },
  Parent: { oneOf: [nonempty, mixed], unevaluatedProperties: false },
  Count: { oneOf: [nonempty, { type: ["array", "object"], minProperties: 1 }] },
  KeyLimit: { oneOf: [nonempty, { maxProperties: 1 }] },
  BoundedChoice: {
    oneOf: [{ ...nonempty, maxItems: 2 }, { maxProperties: 1 }],
  },
  PairRange: { ...nonempty, maxItems: 2 },
  RangeAlias: ref("PairRange"),
  OneKey: { maxProperties: 1 },
  LinkedRange: { oneOf: [ref("OneKey"), ref("RangeAlias")] },
  Anything: {},
  AnyItem: { oneOf: [{ ...nonempty, items: ref("Anything") }, ref("OneKey")] },
  PositiveNumber: { type: "number", minimum: 1 },
  PositiveItems: {
    oneOf: [{ ...nonempty, items: ref("PositiveNumber") }, ref("OneKey")],
  },
  UniquePair: { ...nonempty, maxItems: 2, uniqueItems: true },
  CheckedRange: { oneOf: [ref("UniquePair"), { maxProperties: 1 }] },
  ItemLimit: { oneOf: [{ maxProperties: 1 }, { ...array, minItems: 2 }] },
  TypedLimit: { oneOf: [{ maxProperties: 1 }, { ...numeric, minItems: 1 }] },
  WithExtras: {
    oneOf: [
      { ...array, maxItems: 0 },
      { ...mixed, required: ["x"] },
    ],
  },
  Open: { oneOf: [nonempty, { ...mixed, additionalProperties: true }] },
  Implicit: { oneOf: [nonempty, mixed] },
  Names: { oneOf: [array, { propertyNames: { pattern: "^to" } }] },
  ParentNames: { oneOf: [array, {}], propertyNames: { pattern: "^to" } },
  ParentExtras: {
    oneOf: [array, ref("Untyped")],
    properties: { x: integer },
    additionalProperties: { type: "string" },
  },
  Conditional: {
    oneOf: [array, { if: { required: ["x"] }, else: { required: ["z"] } }],
  },
  Dependency: { oneOf: [array, { dependentRequired: { constructor: ["x"] } }] },
  BoundedKeys: { oneOf: [array, { maxProperties: 1 }] },
  ExcludedKey: {
    oneOf: [
      array,
      {
        anyOf: [array, { type: "object", not: { required: ["constructor"] } }],
      },
    ],
  },
  Overlapping: { oneOf: [{ minItems: 1 }, { additionalProperties: true }] },
  ArrayParent: { ...array, oneOf: [{}, { minItems: 1 }] },
  Competing: {
    oneOf: [
      { minItems: 1 },
      {
        anyOf: [
          nonempty,
          {
            ...mixed,
            type: "object",
            required: ["x"],
            additionalProperties: true,
          },
        ],
      },
    ],
  },
  OpenRival: {
    oneOf: [
      { ...nonempty, additionalProperties: { type: "string" } },
      { ...mixed, additionalProperties: true },
    ],
  },
  Declared: {
    oneOf: [
      nonempty,
      {
        ...mixed,
        properties: { constructor: integer },
        additionalProperties: { type: "string" },
      },
    ],
  },
  StringExtras: {
    oneOf: [
      { ...array, items: {} },
      {
        anyOf: [
          { ...array, items: {} },
          {
            ...mixed,
            type: "object",
            additionalProperties: { type: "string" },
          },
        ],
      },
    ],
  },
};

describe("Exclusive array lengths", () => {
  it.each([...fetchModes, "standalone"] as const)(
    "excludes overlapping array lengths in OpenAPI 3.0 in %s",
    async (mode) => {
      const source = schemaDocument("3.0.4", legacyLengths);

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        const empty: api.OnlyEmpty = [];
        empty.push(/*TS2345*/1/*end*/);
        const /*TS2322*/both/*end*/: api.OnlyEmpty = [1];
        const aboveMax: api.MaxOnly[] = [[1, 2, 3], { constructor: 1 }, null];
        const /*TS2322*/atZero/*end*/: api.MaxOnly = [];
        const /*TS2322*/atMax/*end*/: api.MaxOnly = [1, 2];
        const beyondEmpty: api.EmptyOnly = [1];
        const /*TS2322*/onlyEmpty/*end*/: api.EmptyOnly = [];
        const /*TS2322*/uniqueEmpty/*end*/: api.UniqueEmpty = [];
        const /*TS2322*/uniqueSingle/*end*/: api.UniqueSingle = [1];
        const beyondSingle: api.UniqueSingle = [1, 1];
        const parent: api.Parent = [];
        parent.push(/*TS2345*/1/*end*/);
        const /*TS2322*/common/*end*/: api.Parent = [1];
        const /*TS2322*/withKeys/*end*/: api.ParentWithKeys = [1];
        const mixed: api.Mixed[] = [[], { x: 1 }];
        const overlap: api.Mixed = [/*TS2322*/1/*end*/];
        const extra: api.Mixed = { x: 1, /*TS2353*/y/*end*/: 2 };
        const repeated: api.Repeated = { x: 1, /*TS2353*/y/*end*/: 2 };
        const open: api.Open = { x: 1, y: 2 };
        const row: api.OpenRow = { constructor: 1 };
        const typed: api.TypedRow = { extra: "text" };
        const invalid: api.TypedRow = { /*TS2322*/constructor/*end*/: 1 };
        const implicit: api.Implicit = { toString: 1 };
        const other: api.Minimum & api.Any = { id: "x" };
        const nullable: api.Nullable[] = [null, [], "text"];
        const upload: api.BinaryChoice & api.NestedUpload = new Blob(["x"]);
        type Binary = Assert<Equal<api.BinaryChoice, [] | Blob>>;
        type Nested = Assert<Equal<api.NestedUpload, [] | Blob>>;
        type Text = Assert<Equal<api.Nullable, [] | string | null>>;
        const either: api.TextOrUpload[] = [[], "text", new Blob()];
        type Named = Assert<Equal<api.NamedUpload, [] | "hello">>;
        type Composed = Assert<Equal<api.ComposedUpload, [] | "hello">>;
        const extended: api.Extended[] = [null, []];
        const linked: api.Nullable = [/*TS2322*/1/*end*/];
        const partial: api.NonNumeric = ["x"];
        `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it("counts the original OpenAPI 3.0 array matches", async () => {
    const accepts = await validators("3.0.4", legacyLengths);

    const names = [
      "OnlyEmpty",
      "Nullable",
      "Parent",
      "ParentWithKeys",
      "Mixed",
      "Extended",
    ];

    for (const name of names) {
      expect(accepts(name, [])).toBeTruthy();
      expect(accepts(name, [1])).toBeFalsy();
    }

    for (const name of ["Nullable", "Extended"]) {
      expect(accepts(name, null)).toBeTruthy();
    }

    expect(accepts("NonNumeric", ["x"])).toBeTruthy();
    expect(accepts("NonNumeric", [1])).toBeFalsy();
  });

  it("respects OpenAPI 3.0 object keys in mixed choices", async () => {
    const accepts = await validators("3.0.4", legacyLengths);

    expect(accepts("OpenRow", { constructor: 1 })).toBeTruthy();
    expect(accepts("TypedRow", { extra: "text" })).toBeTruthy();
    expect(accepts("TypedRow", { constructor: 1 })).toBeFalsy();
    expect(accepts("Implicit", { toString: 1 })).toBeTruthy();
  });

  it("keeps many disjoint tuple bounds within the projection budget", async () => {
    const sizes = Array.from({ length: 32 }, (_, i) => 64 + 2 * i);

    const oneOf = [
      ...sizes.map((size) => ({ ...array, minItems: size, maxItems: size })),
      ...Array.from({ length: 24 }, (_, i) => ({
        ...array,
        items: { const: `a${i}` },
      })),
    ];

    const source = schemaDocument("3.1.2", { Row: { oneOf } });

    const issues = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
        const single: api.Row = ["a1"];
        const /*TS2322*/empty/*end*/: api.Row = [];
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it.each(["enum", "const-enum"] as const)(
    "preserves the common %s literal inside non-empty arrays",
    async (enumStyle) => {
      const allOf = ["Left", "Right"].map((name) => ({
        type: "object",
        required: ["list"],
        properties: {
          list: {
            ...nonempty,
            items: {
              type: "object",
              required: ["status"],
              properties: { status: ref(name) },
            },
          },
        },
      }));

      const source = schemaDocument("3.1.2", {
        Left: { type: "string", enum: ["active", "deactivated"] },
        Right: { type: "string", enum: ["active", "deleted"] },
        Row: { allOf },
      });

      const issues = await consumerDiagnostics(
        await pets({ source, enumStyle, client: false }),
        `
        const valid: api.Row = { list: [{ status: "active" }] };
        const invalid: api.Row = { list: [{ /*TS2322*/status/*end*/: "deleted" }] };
        `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it("keeps long chains of referenced rows usable in compositions", async () => {
    const schemas = Object.fromEntries(
      Array.from({ length: 600 }, (_, i) => [
        `Row${i + 1}`,
        { type: "object", properties: { prev: ref(`Row${i}`) } },
      ])
    );

    const source = schemaDocument("3.1.2", {
      ...schemas,
      Row0: { type: "object", properties: { value: { minItems: 1 } } },
      Tagged: {
        ...ref("Row600"),
        type: "object",
        properties: { tag: integer },
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
        const leaf: api.Row0 = { value: { constructor: 1 } };
        const root: api.Tagged = { prev: {}, tag: 1 };
        const invalid: api.Tagged = { /*TS2322*/tag/*end*/: "bad" };
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("guards method keys in composed rows", async () => {
    const accepts = await validators("3.1.2", lengths);
    const row = { value: { constructor: 1 } };

    expect(accepts("BoundRow", row)).toBeTruthy();
    expect(accepts("RowWithDependency", row)).toBeFalsy();
    expect(accepts("RowWithPattern", row)).toBeTruthy();
    expect(
      accepts("OverlappingRows", { value: { constructor: "ok" } })
    ).toBeFalsy();
    expect(
      accepts("RowWithPattern", { value: { constructor: "bad" } })
    ).toBeFalsy();
  });

  it("allows own method keys unless a sibling restricts them", async () => {
    const accepts = await validators("3.1.2", lengths);
    expect(accepts("Untyped", { constructor: 1, toString: 2 })).toBeTruthy();
    expect(accepts("WithDependency", { constructor: 1 })).toBeFalsy();
    expect(accepts("Overlapping", { constructor: 1 })).toBeFalsy();
    expect(accepts("StringExtras", { constructor: "ok" })).toBeTruthy();
    expect(accepts("StringExtras", { constructor: 1 })).toBeFalsy();
  });

  it("applies object restrictions inherited by mixed choices", async () => {
    const accepts = await validators("3.1.2", lengths);

    expect(accepts("ConjunctExtras", { constructor: "ok" })).toBeTruthy();
    expect(accepts("ConditionalKeys", { other: 1 })).toBeTruthy();
    expect(accepts("Limited", { constructor: 1, x: 1 })).toBeFalsy();
    expect(
      accepts("RequiredMethod", { constructor: 1, toString: "ok" })
    ).toBeFalsy();

    for (const name of [
      "ConjunctExtras",
      "ConjunctNames",
      "ConjunctNot",
      "RefNot",
    ]) {
      expect(accepts(name, { constructor: 1 })).toBeFalsy();
    }
  });

  it("requires a dictionary only when every object alternative needs it", async () => {
    const accepts = await validators("3.1.2", lengths);

    for (const name of [
      "AlternativeDictionary",
      "SiblingDictionary",
      "ClosedAlternative",
      "ClosedSibling",
    ]) {
      expect(accepts(name, { x: 1, constructor: 1 })).toBeTruthy();
      expect(accepts(name, { constructor: 1 })).toBeFalsy();
    }

    expect(accepts("OnlyDictionary", { x: 1, constructor: 1 })).toBeFalsy();
    expect(
      accepts("ExclusiveDictionary", { x: 1, constructor: 1 })
    ).toBeFalsy();
    expect(accepts("ExclusiveDictionary", { x: 1, other: "ok" })).toBeTruthy();

    for (const name of ["MethodDictionary", "MixedDictionary"]) {
      expect(accepts(name, { constructor: "a", toString: 1 })).toBeFalsy();
    }
  });

  it("validates the original alternatives", async () => {
    const accepts = await validators("3.1.2", lengths);
    expect(accepts("OnlyEmpty", [])).toBeTruthy();
    expect(accepts("OnlyEmpty", [1])).toBeFalsy();
    expect(accepts("NonNumeric", ["x"])).toBeTruthy();
    expect(accepts("Contains", ["x"])).toBeTruthy();
    expect(accepts("Bounded", [1, 2])).toBeTruthy();
  });

  it.each([...fetchModes, "standalone"] as const)(
    "excludes lengths guaranteed to match a rival in %s",
    async (mode) => {
      const source = schemaDocument("3.1.2", lengths);

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        const empty: api.OnlyEmpty = [];
        empty.push(/*TS2345*/1/*end*/);
        const /*TS2322*/both/*end*/: api.OnlyEmpty = [1];
        const nullable: api.Nullable[] = [null, []];
        type Text = Assert<Equal<api.BinaryChoice, [] | string>>;
        const named: api.Nullable = [/*TS2322*/1/*end*/];
        const /*TS2322*/inverted/*end*/: api.Inverted = [1];
        const methodKeys: api.Untyped = { constructor: 1, toString: 2 };
        const alias: api.BoundChain = { constructor: 1 };
        const row: api.BoundRow = {
          inline: { constructor: 1 },
          value: { toString: 2 },
          list: [{ constructor: 1 }],
          children: [{ value: { constructor: 1 } }],
        };
        const recursive: api.RowWithDependency = { children: [{ value: [1] }] };
        const sibling: api.RowWithDependency = { /*TS2322*/value/*end*/: { constructor: 1 } };
        const pattern: api.RowWithPattern = { value: { constructor: 1 } };
        const mismatch: api.RowWithPattern = { /*TS2322*/value/*end*/: { constructor: "bad" } };
        const overlappingRows: api.OverlappingRows = { /*TS2322*/value/*end*/: { constructor: "ok" } };
        const /*TS2322*/dependent/*end*/: api.WithDependency = { constructor: 1 };
        const positive: api.Positive = [1];
        positive.push("two");
        const /*TS2322*/zero/*end*/: api.Positive = [];
        type Covered = Assert<Equal<api.Covered, never>>;
        const partial: api.NonNumeric & api.Contains = ["x"];
        const longer: api.Bounded & api.Long = [1, 2];
        const short: api.Short[] = [[], [1]];
        const skipped: api.Bounded = [];
        const /*TS2322*/one/*end*/: api.Bounded = [1];
        const /*TS2322*/two/*end*/: api.Short = [1, 2];
        const /*TS2322*/single/*end*/: api.Long = [1];
        const largeBound: api.Large = [1, 2];
        const /*TS2322*/nonempty/*end*/: api.UnrestrictedItems = [1];
        type None = Assert<Equal<api.NoLength, never>>;
        const rows: (api.Inline & api.Linked & api.Parent)[] = [[], { x: 1 }];
        const counted: api.Count = { x: 1 };
        const keyLimit: api.KeyLimit[] = [[], { constructor: 1 }, { toString: 2 }];
        const /*TS2322*/overlapKeyLimit/*end*/: api.KeyLimit = [1];
        const outside: api.BoundedChoice[] = [[], [1, 2, 3], { constructor: 1 }];
        const /*TS2322*/lower/*end*/: api.BoundedChoice = [1];
        const /*TS2322*/upper/*end*/: api.BoundedChoice = [1, 2];
        const linkedRange: api.LinkedRange[] = [[], [1, 2, 3], { constructor: 1 }];
        const /*TS2322*/linkedOverlap/*end*/: api.LinkedRange = [1, 2];
        const noItems: api.AnyItem = [];
        const /*TS2322*/anyItemOverlap/*end*/: api.AnyItem = [1];
        const nonPositive: api.PositiveItems = [0];
        const duplicates: api.CheckedRange = [1, 1];
        const itemLimit: api.ItemLimit[] = [[], [1], { constructor: 1 }];
        const /*TS2322*/overlapItemLimit/*end*/: api.ItemLimit = [1, 2];
        const typedLimit: api.TypedLimit = ["x"];
        const extras: api.WithExtras = { x: 1, extra: 2 };
        const open: api.Open = { x: 1, extra: 2 };
        const explicit: api.Open = { x: 1, constructor: 2, toString: 3 };
        const implicit: api.Implicit[] = [[], { constructor: 1 }];
        const countedKey: api.Count = { constructor: 1 };
        const name: api.Names = { /*TS2322*/constructor/*end*/: 1 };
        const /*TS2322*/parentName/*end*/: api.ParentNames = { constructor: 1 };
        const mixedKey: api.MixedChoice = { constructor: 1 };
        const withX = { x: 1, constructor: 1 };
        const nestedKeys: api.AlternativeDictionary = withX;
        const nestedLiteral: api.AlternativeDictionary = { x: 1, constructor: 1 };
        const siblingKeys: api.SiblingDictionary = withX;
        const siblingLiteral: api.SiblingDictionary = { x: 1, constructor: 1 };
        const closedKey: api.ClosedAlternative = withX;
        const closedSibling: api.ClosedSibling = withX;
        const closedMissing: api.ClosedAlternative = { /*TS2322*/constructor/*end*/: 1 };
        const siblingExtra: api.ClosedSibling = { /*TS2322*/constructor/*end*/: 1 };
        const /*TS2322*/nestedMissing/*end*/: api.AlternativeDictionary = { constructor: 1 };
        const /*TS2322*/siblingMissing/*end*/: api.SiblingDictionary = { constructor: 1 };
        const /*TS2322*/onlyDictionary/*end*/: api.OnlyDictionary = withX;
        const dictionaryKeys: api.MethodDictionary = { constructor: "a", toString: "b" };
        const /*TS2322*/wrongMethod/*end*/: api.MethodDictionary = { constructor: "a", toString: 1 };
        const matchedOnce: api.ExclusiveDictionary = { x: 1, other: "ok" };
        const matchedTwice: api.ExclusiveDictionary = { /*TS2322*/constructor/*end*/: 1, x: 1 };
        const /*TS2322*/wrongChoice/*end*/: api.MixedDictionary = { constructor: "a", toString: 1 };
        const ordinary: api.ConditionalKeys = { other: 1 };
        const /*TS2322*/tooMany/*end*/: api.Limited = { constructor: 1, x: 1 };
        const /*TS2322*/requiredMethod/*end*/: api.RequiredMethod = { constructor: 1, toString: "ok" };
        const okMethod: api.RequiredMethod = { constructor: "ok", toString: "ok" };
        const allowed: api.ConjunctExtras = { constructor: "ok" };
        const badExtras: api.ConjunctExtras = { /*TS2322*/constructor/*end*/: 1 };
        const badName: api.ConjunctNames = { /*TS2322*/constructor/*end*/: 1 };
        const badNot: api.ConjunctNot = { /*TS2322*/constructor/*end*/: 1 };
        const refNot: api.RefNot = { /*TS2322*/constructor/*end*/: 1 };
        const typedParent: api.ParentExtras = { constructor: "ok" };
        const /*TS2322*/badParent/*end*/: api.ParentExtras = { constructor: 1 };
        const condition: api.Conditional = { /*TS2322*/constructor/*end*/: 1 };
        const /*TS2322*/closedOverlap/*end*/: api.Parent = [1];
        const /*TS2322*/countedOverlap/*end*/: api.Count = [1];
        const dependency: api.Dependency = { /*TS2322*/constructor/*end*/: 1 };
        const excessKeys: api.BoundedKeys = { /*TS2322*/constructor/*end*/: 1, x: 2 };
        const excluded: api.ExcludedKey = { /*TS2322*/constructor/*end*/: 1 };
        const parentArray: api.ArrayParent = [];
        parentArray.push(/*TS2345*/1/*end*/);
        const missing: api.Competing = { constructor: 1 };
        const rival: api.OpenRival = { constructor: 1 };
        const own: api.Declared = { constructor: 1 };
        const wrongExtra: api.Declared = { x: 1, /*TS2322*/toString/*end*/: "ok" };
        const text: api.StringExtras = { constructor: "ok" };
        const overlap: api.Overlapping = { /*TS2322*/constructor/*end*/: 1 };
        const wrong: api.StringExtras = { /*TS2322*/constructor/*end*/: 1 };
        const inline: api.Inline = { x: 1, /*TS2353*/extra/*end*/: 2 };
        const linked: api.Linked = { x: 1, /*TS2353*/extra/*end*/: 2 };
        const nested: api.Nested = { x: 1, /*TS2353*/extra/*end*/: 2 };
        const parent: api.Parent = { x: 1, /*TS2353*/extra/*end*/: 2 };
        `
      );

      expect(issues).toStrictEqual([]);
    }
  );
});

describe.each([...fetchModes, "standalone"] as const)(
  "Non-empty array items (%s)",
  (mode) => {
    it("keeps tagged and recursive items distinct from a model named NonEmptyArray", async () => {
      const oneOf = ["a", "b", "c"].map((tag) => ({
        ...array,
        items: {
          type: "object",
          properties: { tag: { const: tag } },
          required: ["tag"],
        },
      }));

      const source = schemaDocument("3.1.2", {
        Tagged: { oneOf },
        Recursive: { ...nonempty, items: ref("Recursive") },
        NonEmptyArray: integer,
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        const tag: api.Tagged = [{ tag: "b" }];
        tag.push({ tag: "b" });
        const /*TS2322*/empty/*end*/: api.Tagged = [];
        const name: api.NonEmptyArray = 1;
        declare const recursive: api.Recursive;
        recursive[0] satisfies api.Recursive;
        `
      );

      expect(issues).toStrictEqual([]);
    });
  }
);

describe.each([...fetchModes, "standalone"] as const)(
  "Exclusive arrays (%s)",
  (mode) => {
    it("combines the guard with the referenced items", async () => {
      const source = schemaDocument("3.1.2", {
        Numbers: numeric,
        Flags: { type: "array", items: { type: "boolean" } },
        Tokens: {
          type: "array",
          items: { type: "string" },
          contains: { const: "ok" },
        },
        Row: {
          type: ["array", "null"],
          prefixItems: [true, ref("Value")],
          minItems: 2,
          maxItems: 3,
          oneOf: [ref("Numbers"), ref("Flags"), { type: "null" }],
        },
        Value: integer,
        Closed: {
          type: "object",
          properties: { x: true },
          additionalProperties: false,
          oneOf: [{ items: integer }, ref("Tokens")],
        },
        Lists: {
          type: ["array", "string"],
          oneOf: [{ items: integer }, ref("Tokens")],
        },
        Exclusive: { oneOf: [ref("Numbers"), ref("Flags")] },
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
      declare const row: api.Row;
      type Nullable = Assert<Equal<Extract<api.Row, null>, null>>;
      if (row !== null) {
        row.at(0) satisfies number | undefined;
        row.push(/*TS2345*/false/*end*/);
      }
      const names: api.Lists = ["ok"];
      names.push("next");
      names.push(/*TS2345*/3/*end*/);
      const lists: api.Lists[] = ["ok", [], [2], ["ok"]];
      const object: api.Closed = { x: 1 };
      const good: api.Exclusive[] = [[true], [2]];
      const /*TS2322*/empty/*end*/: api.Exclusive = [];
      `
      );

      expect(issues).toStrictEqual([]);
    });
  }
);

describe.each([...fetchModes, "standalone"] as const)(
  "Tuple constraints (%s)",
  (mode) => {
    it("checks required positions after combining allOf length bounds", async () => {
      const items = { items: integer };

      const pair = {
        type: ["array", "string"],
        prefixItems: [true, integer],
        minItems: 1,
        maxItems: 3,
        anyOf: [items, { items: { type: "boolean" } }],
      };

      const source = schemaDocument("3.1.2", {
        Pair: { ...pair, allOf: [{ minItems: 2 }] },
        Optional: pair,
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        declare const pair: api.Pair;
        if (typeof pair !== "string") {
          pair.at(0) satisfies number | undefined;
          pair.push(1);
          pair.push(/*TS2345*/false/*end*/);
        }
        const rows: api.Pair[] = ["", [1, 2], [1, 2, 3]];
        const single: api.Optional = [true];
        const /*TS2322*/short/*end*/: api.Pair = [1];
        `
      );

      expect(issues).toStrictEqual([]);
    });
  }
);
