import { assert, describe, expect, it } from "vitest";

import type { Raw } from "../../../src/ir.ts";
import {
  compileExample,
  consumerDiagnostics,
  writeClient,
} from "../../consumer.ts";
import { importSchemas, schemaDocument, validators } from "../../schema.ts";
import { fetchModes, generateForMode, pets } from "../../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const text = { type: "string" };
const flag = { type: "boolean" };
const nil = { type: "null" };

async function contracts(openapi: string, schemas: Raw) {
  return await pets({
    source: schemaDocument(openapi, schemas),
    client: false,
  });
}

async function checkExcludedPair(directory: string, name: string) {
  const schemas = await importSchemas(directory);
  const schema = schemas[`${name}Schema`];
  assert.isDefined(schema);
  expect(schema.safeParse([1, 1]).success).toBeFalsy();
  expect(schema.safeParse([1, 2]).success).toBeTruthy();
  expect(schema.safeParse([1]).success).toBeTruthy();
  expect(schema.safeParse([1, 1, 1]).success).toBeTruthy();
}

describe.each(["3.0.4", "3.1.2"])("OpenAPI %s negation", (openapi) => {
  it("finds finite exclusions through intersections, aliases and exclusive choices", async () => {
    const schemas = {
      Status: { enum: ["open", "closed", "hidden"] },
      Visible: { not: { enum: ["hidden"] } },
      Filtered: { allOf: [ref("Status"), ref("Visible")] },
      Nested: { allOf: [{ allOf: [ref("Visible")] }, ref("Status")] },
      Exclusive: {
        oneOf: [{ enum: ["open", "both"] }, { enum: ["closed", "both"] }],
      },
      Open: {
        allOf: [ref("Exclusive"), { allOf: [{ not: { enum: ["closed"] } }] }],
      },
      Double: { not: { not: ref("Exclusive") } },
      Guarded: { not: { ...text, not: ref("Exclusive") } },
    };

    const issues = await consumerDiagnostics(
      await contracts(openapi, schemas),
      `
      type Filtered = Assert<Equal<api.Filtered,"open" | "closed">>;
      type Nested = Assert<Equal<api.Nested,api.Filtered>>;
      type Open = Assert<Equal<api.Open,"open">>;
      type Double = Assert<Equal<api.Double,api.Filtered>>;
      const guarded: api.Guarded = false;
    `
    );

    expect(issues).toStrictEqual([]);
    const accepts = await validators(openapi, schemas);

    expect(accepts("Double", "both")).toBeFalsy();
    expect(accepts("Double", "closed")).toBeTruthy();
    expect(accepts("Guarded", false)).toBeTruthy();
    expect(accepts("Nested", "hidden")).toBeFalsy();
  });

  it("subtracts only proven primitive matches and keeps partial numeric exclusions", async () => {
    const schemas = {
      NoText: { ...text, not: text },
      NoIntersection: { allOf: [text, { ...text, nullable: true }], not: text },
      JustText: { anyOf: [text, flag], not: flag },
      NonInteger: { type: "number", not: { type: "integer" } },
      NoInteger: { type: "integer", not: { type: "number" } },
    };

    const result = await contracts(openapi, schemas);

    const issues = await consumerDiagnostics(
      result,
      `
      type Empty = Assert<Equal<api.NoText,never>>;
      type NoIntersection = Assert<Equal<api.NoIntersection, never>>;
      type Text = Assert<Equal<api.JustText,string>>;
      type Fraction = Assert<Equal<api.NonInteger,number>>;
      type EmptyNumber = Assert<Equal<api.NoInteger,never>>;
    `
    );

    expect(issues).toStrictEqual([]);
    expect(result.diagnostics).toMatchObject([
      { source: { pointer: "/components/schemas/NonInteger" } },
    ]);
    const accepts = await validators(openapi, schemas);
    expect(accepts("NonInteger", 1.5)).toBeTruthy();
    expect(accepts("NonInteger", 1)).toBeFalsy();
  });
});

describe("Container negation", () => {
  it.each(fetchModes)(
    "excludes named containers and retains independent array bounds in %s clients",
    async (mode) => {
      const array = { type: "array" };
      const object = { type: "object" };
      const integer = { type: "integer" };

      const source = schemaDocument("3.1.2", {
        Numbers: { ...array, items: integer },
        Alias: ref("Numbers"),
        Row: { ...object, properties: { id: integer } },
        Mixed: { type: ["array", "number"] },
        Text: text,
        NonEmpty: { allOf: [{ ...array, items: integer }, { minItems: 1 }] },
        Identified: { allOf: [ref("Row"), { required: ["id"] }] },
        Either: { anyOf: [ref("NonEmpty"), ref("Text")], not: array },
        Exclusive: { oneOf: [ref("NonEmpty"), ref("Text")], not: array },
        NoRecord: { anyOf: [ref("Identified"), text], not: object },
        SomeLists: {
          anyOf: [ref("NonEmpty"), text],
          not: { ...array, maxItems: 1 },
        },
        NoNumbers: { anyOf: [ref("Numbers"), text], not: array },
        NoAlias: { oneOf: [ref("Alias"), text], not: array },
        NoRow: { anyOf: [ref("Row"), text], not: object },
        KeepNumber: { anyOf: [ref("Mixed"), text], not: array },
        Bounded: {
          type: ["array", "string"],
          minLength: 1,
          allOf: [{ items: integer }, { minItems: 1, maxItems: 2 }],
          not: { ...array, minItems: 2 },
        },
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        type Direct = Assert<Equal<api.NoNumbers, string>>;
        type Alias = Assert<Equal<api.NoAlias, string>>;
        type Row = Assert<Equal<api.NoRow, string>>;
        type Either = Assert<Equal<api.Either, string>>;
        type Exclusive = Assert<Equal<api.Exclusive, string>>;
        type RecordOnly = Assert<Equal<api.NoRecord, string>>;
        const longer: api.SomeLists = [1, 2];
        type ShortList = Assert<[1] extends api.SomeLists ? false : true>;
        const number: api.KeepNumber = 1;
        const valid: api.Bounded[] = [[1], "ok"];
        type TooShort = Assert<[] extends api.Bounded ? false : true>;
        type Excluded = Assert<[1, 2] extends api.Bounded ? false : true>;
        type TooLong = Assert<[1, 2, 3] extends api.Bounded ? false : true>;
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it.each(fetchModes)(
    "retains item types when a negated bound sits beside a reference or in allOf (%s)",
    async (mode) => {
      const numbers = { type: "array", items: { type: "integer" } };
      const not = { type: "array", maxItems: 1 };

      const source = schemaDocument("3.1.2", {
        MaybeList: { ...numbers, type: ["array", "string", "null"] },
        Linked: { ...ref("MaybeList"), not },
        Adjacent: { allOf: [numbers, { not }] },
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        const allowed: api.Linked[] = ["ok", null, [1, 2]];
        const linked: api.Linked = [1, 2];
        const adjacent: api.Adjacent = [1, 2];
        linked.push(/*TS2345*/"x"/*end*/);
        adjacent.push(/*TS2345*/"x"/*end*/);
        type LinkedShort = Assert<[1] extends api.Linked ? false : true>;
        type AdjacentShort = Assert<[1] extends api.Adjacent ? false : true>;
        type LinkedItem = Assert<["x", 2] extends api.Linked ? false : true>;
        type AdjacentItem = Assert<["x", 2] extends api.Adjacent ? false : true>;
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it.each(fetchModes)(
    "cuts out a length interval only when every array in it matches (%s)",
    async (mode) => {
      const numbers = { type: "array", items: { type: "integer" } };
      const pair = { type: "array", minItems: 2, maxItems: 2 };

      const source = schemaDocument("3.1.2", {
        NoPair: { ...numbers, maxItems: 4, not: pair },
        NotTwoOnes: { ...numbers, not: { ...pair, items: { const: 1 } } },
        Large: { ...numbers, not: { type: "array", minItems: 1_000_000_000 } },
      });

      const result = await generateForMode(source, mode);
      const directory = await writeClient(result);

      await compileExample(
        directory,
        `
        const valid: api.NoPair[] = [[], [1], [1, 2, 3], [1, 2, 3, 4]];
        type Pair = Assert<[1, 2] extends api.NoPair ? false : true>;
        type Long = Assert<[1, 2, 3, 4, 5] extends api.NoPair ? false : true>;
        const partial: api.NotTwoOnes = [1, 2];
        type Large = Assert<Equal<api.Large, number[]>>;
      `
      );

      if (mode === "zod") {
        await checkExcludedPair(directory, "NotTwoOnes");
      }

      expect(result.diagnostics).toMatchObject([
        {
          code: "SCHEMA_APPROXIMATION",
          source: { pointer: "/components/schemas/NotTwoOnes" },
        },
        {
          code: "SCHEMA_APPROXIMATION",
          source: { pointer: "/components/schemas/Large" },
        },
        {
          code: "SCHEMA_APPROXIMATION",
          source: { pointer: "/components/schemas/Large/not" },
        },
      ]);
    }
  );

  it.each(fetchModes)(
    "excludes only whole container kinds from typed unions in %s clients",
    async (mode) => {
      const array = { type: "array" };
      const object = { type: "object" };
      const list = { type: ["array", "string"], minLength: 1 };
      const integer = { type: "integer" };
      const items = { items: integer };
      const row = { type: ["object", "string"], properties: { id: integer } };

      const source = schemaDocument("3.1.2", {
        NoArray: { ...list, not: array },
        NoList: { ...list, allOf: [items], not: array },
        NoObject: { ...row, not: object },
        LongList: { ...list, allOf: [items], not: { ...array, maxItems: 1 } },
        NoId: { ...row, not: { ...object, required: ["id"] } },
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        const numbers = [1];
        const /*TS2322*/array/*end*/: api.NoArray = numbers;
        const /*TS2322*/list/*end*/: api.NoList = numbers;
        const /*TS2322*/object/*end*/: api.NoObject = { id: 1 };
        const text: api.NoArray & api.NoList & api.NoObject = "ok";
        const long: api.LongList = [1, 2];
        type EmptyList = Assert<[] extends api.LongList ? false : true>;
        type ShortList = Assert<[1] extends api.LongList ? false : true>;
        const empty: api.NoId = {};
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );
});

describe("Nullable negation", () => {
  it("keeps OpenAPI 3.0 nullable local and ignores siblings on references", async () => {
    const schemas = {
      Maybe: { ...text, nullable: true },
      OnlyNull: { ...text, nullable: true, not: text },
      StillNullable: { ...ref("Maybe"), not: text },
      Defined: { ...text, nullable: true, not: { enum: [null] } },
    };

    const issues = await consumerDiagnostics(
      await contracts("3.0.4", schemas),
      `
      type OnlyNull = Assert<Equal<api.OnlyNull,null>>;
      type Reference = Assert<Equal<api.StillNullable,string | null>>;
      type Defined = Assert<Equal<api.Defined,string>>;
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("filters boolean literals alongside unrestricted types in OpenAPI 3.1", async () => {
    const schemas = {
      Mixed: {
        type: ["string", "boolean", "null"],
        not: { anyOf: [nil, { const: false }] },
      },
      Empty: { type: ["boolean", "null"], not: { oneOf: [flag, nil] } },
      Choice: { oneOf: [text, { const: "both" }, nil], not: nil },
    };

    const issues = await consumerDiagnostics(
      await contracts("3.1.2", schemas),
      `
      type Mixed = Assert<Equal<api.Mixed,string | true>>;
      type Empty = Assert<Equal<api.Empty,never>>;
      type Choice = Assert<Equal<api.Choice,string>>;
    `
    );

    expect(issues).toStrictEqual([]);
    const accepts = await validators("3.1.2", schemas);
    expect(accepts("Choice", "both")).toBeFalsy();
    expect(accepts("Choice", "ok")).toBeTruthy();
    expect(accepts("Choice", null)).toBeFalsy();
  });
});

describe("Array length negation", () => {
  it.each(fetchModes)(
    "keeps both length ranges across inline and named allOf branches in %s clients",
    async (mode) => {
      const numbers = { type: "array", items: { type: "integer" } };
      const noPair = { not: { type: "array", minItems: 2, maxItems: 2 } };

      const source = schemaDocument("3.1.2", {
        NoPair: noPair,
        Adjacent: { allOf: [numbers, noPair] },
        Named: { allOf: [ref("NoPair"), numbers] },
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        const adjacent: api.Adjacent[] = [[1], [1, 2, 3]];
        const named: api.Named[] = [[1], [1, 2, 3]];
        type InlinePair = Assert<[1, 2] extends api.Adjacent ? false : true>;
        type NamedPair = Assert<[1, 2] extends api.Named ? false : true>;
        adjacent[0]?.push(/*TS2345*/"x"/*end*/);
        named[0]?.push(/*TS2345*/"x"/*end*/);
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it.each(fetchModes)(
    "excludes disjoint and conditional array lengths in %s clients",
    async (mode) => {
      const numbers = { type: "array", items: { type: "integer" } };
      const pair = { minItems: 2, maxItems: 2 };
      const first = { minItems: 1, maxItems: 3 };
      const second = { minItems: 2, maxItems: 4 };

      const source = schemaDocument("3.2.1", {
        Short: { type: "array", maxItems: 1 },
        Pair: { ...numbers, not: { anyOf: [ref("Short"), { minItems: 3 }] } },
        Overlap: { ...numbers, not: { oneOf: [first, second] } },
        Nested: { ...numbers, not: { allOf: [first, { not: pair }] } },
        Conditional: {
          ...numbers,
          not: { if: { minItems: 2 }, else: { minItems: 1 } },
        },
        ItemMatch: { ...numbers, not: { ...pair, items: { const: 1 } } },
      });

      const result = await generateForMode(source, mode);
      const directory = await writeClient(result);

      await compileExample(
        directory,
        `
        type Pair = Assert<Equal<api.Pair, [number, number]>>;
        type Empty = Assert<Equal<api.Conditional, []>>;
        const overlap: api.Overlap[] = [[], [1, 2], [1, 2, 3], [1, 2, 3, 4, 5]];
        type FirstOnly = Assert<[1] extends api.Overlap ? false : true>;
        type SecondOnly = Assert<[1, 2, 3, 4] extends api.Overlap ? false : true>;
        const nested: api.Nested[] = [[], [1, 2], [1, 2, 3, 4]];
        type Single = Assert<[1] extends api.Nested ? false : true>;
        type Triple = Assert<[1, 2, 3] extends api.Nested ? false : true>;
        const partial: api.ItemMatch = [1, 2];
      `
      );

      if (mode === "zod") {
        await checkExcludedPair(directory, "ItemMatch");
      }

      const warning = result.diagnostics.find(
        (issue) => issue.source?.pointer === "/components/schemas/ItemMatch"
      );

      expect(warning?.code).toBe("SCHEMA_APPROXIMATION");
    }
  );

  it.each(["wide", "nested"])(
    "bounds the work of projecting %s array length exclusions",
    async (exclusion) => {
      let not: Raw = { maxItems: 2 };

      if (exclusion === "wide") {
        const lengths = Array.from({ length: 64 }, (_, index) => {
          const size = 2 * index + 1;

          return { minItems: size, maxItems: size };
        });

        not = {
          anyOf: [...Array.from({ length: 8000 }, () => false), ...lengths],
        };
      } else {
        for (let depth = 0; depth < 500; depth += 1) {
          not = { type: "array", not };
        }
      }

      const source = schemaDocument("3.2.1", {
        Numbers: { type: "array", items: { type: "integer" }, not },
      });

      const result = await generateForMode(source, "standalone");

      const warning = result.diagnostics.find(
        (issue) => issue.source?.pointer === "/components/schemas/Numbers"
      );

      expect(warning?.code).toBe("SCHEMA_APPROXIMATION");
    }
  );
});
