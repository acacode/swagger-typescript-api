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

const lengths = {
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
  WithExtras: {
    oneOf: [
      { ...array, maxItems: 0 },
      { ...mixed, required: ["x"] },
    ],
  },
  Open: { oneOf: [nonempty, { ...mixed, additionalProperties: true }] },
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
        const extras: api.WithExtras = { x: 1, extra: 2 };
        const open: api.Open = { x: 1, extra: 2 };
        const explicit: api.Open = { x: 1, constructor: 2, toString: 3 };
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
