import { describe, expect, it } from "vitest";

import * as Sta from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import { compileExample, consumerDiagnostics } from "../consumer.ts";
import { doc, generateForMode, pets, schemaVersions } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
import { runExample } from "./process.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

const sourceOf = (schemas: Raw) =>
  doc({ openapi: "3.1.0", components: { schemas } });

function chain(edges: number, last: Raw) {
  const schemas: Raw = {};

  for (let index = 0; index < edges; index += 1) {
    schemas[`Link${index}`] = ref(`Link${index + 1}`);
  }

  schemas[`Link${edges}`] = last;

  return schemas;
}

function nested(depth: number, leaf: Raw, wrap: (value: Raw) => Raw) {
  let current = leaf;

  for (let level = 0; level < depth; level += 1) {
    current = wrap(current);
  }

  return current;
}

const boundedArray = (maxItems: number) => (items: Raw) => ({
  type: "array",
  maxItems,
  items,
});

const dictionary = (additionalProperties: Raw) => ({
  type: "object",
  additionalProperties,
});

const conditional = (key: "then" | "else") => (branch: Raw) => ({
  if: key === "then",
  [key]: branch,
});

const negate = (not: Raw) => ({ not });

describe("schema depth", () => {
  it(
    "checks the leaf of a 509-level dictionary and keeps directional references",
    { timeout: 30_000 },
    async () => {
      const id = { type: "integer", readOnly: true };
      const secret = { type: "string", writeOnly: true };

      const schemas = {
        Rows: nested(509, { type: "integer", maximum: 8 }, dictionary),
        Person: {
          type: "object",
          required: ["id", "secret"],
          properties: { id, secret },
        },
        Directory: nested(30, ref("Person"), dictionary),
        Matrix: nested(
          3,
          { type: "integer", format: "int64", minimum: 2 },
          dictionary
        ),
      };

      const source = doc({ openapi: "3.2.1", components: { schemas } });
      const result = await pets({ source });
      const person = '["x"]'.repeat(30);

      const diagnostics = await consumerDiagnostics(
        result,
        `
          type Leaf = Assert<Equal<api.Rows${'["x"]'.repeat(509)}, number>>;
          // Identical input and output graphs have only one public type.
          type Redundant = api./*TS2694*/RowsInput/*end*/;
          const input: api.DirectoryInput${person} = { secret: "password" };
          const output: api.Directory${person} = { id: 1 };
          // The write-only field is required on input.
          const /*TS2322*/missing/*end*/: api.DirectoryInput${person} = output;
        `
      );

      expect(diagnostics).toStrictEqual([]);

      const directory = await temporaryClientDirectory();
      await Sta.write(result, { directory });
      await runExample(
        directory,
        `
          import assert from "node:assert/strict";

          import {
            RowsSchema,
            DirectoryInputSchema,
            DirectorySchema,
            MatrixSchema,
          } from "./index.ts";
          function nested(levels, value) {
            for (let level = 0; level < levels; level += 1) value = { x: value };
            return value;
          }
          const valid = nested(509, 8);
          assert.deepEqual(RowsSchema.parse(valid), valid);
          const issues = RowsSchema.safeParse(nested(509, 9)).error.issues;
          assert.equal(issues.length, 1);
          assert.equal(issues[0].code, "too_big");
          assert.deepEqual(issues[0].path, Array(509).fill("x"));
          assert.deepEqual(RowsSchema.safeParse({ x: [] }).error.issues[0].path, ["x"]);
          let repeated = 9;
          for (let level = 0; level < 12; level += 1) {
            repeated = { x: repeated, y: repeated };
          }
          assert.deepEqual(RowsSchema.safeParse(nested(497, repeated)).error.issues, [
            { code: "custom", path: [], message: "Validation exceeds the maximum number of checks." }
          ]);
          const input = nested(30, { secret: "s" });
          const output = nested(30, { id: 1 });
          assert.deepEqual(DirectoryInputSchema.parse(input), input);
          assert.deepEqual(DirectorySchema.parse(output), output);
          assert.equal(DirectoryInputSchema.safeParse(output).success, false);
          assert.equal(DirectorySchema.safeParse(input).success, false);
          const shared = { ["__proto__"]: { count: 2 } };
          const table = { first: shared, second: shared };
          const parsed = MatrixSchema.parse(table);
          assert.equal(parsed.first.__proto__.count, 2n);
          assert.equal(parsed.second.__proto__.count, 2n);
          assert.equal(Object.getPrototypeOf(parsed.first), Object.prototype);
          assert.equal(shared.__proto__.count, 2);
          const invalid = { first: { ["__proto__"]: { count: 1 } } };
          const issue = MatrixSchema.safeParse(invalid).error.issues[0];
          assert.equal(issue.code, "custom");
          assert.deepEqual(issue.path, ["first", "__proto__"]);
        `
      );
    }
  );

  it(
    "walks deep nullable and untyped dictionaries when selecting runtime types",
    { timeout: 30_000 },
    async () => {
      const leaf = { type: "integer" };

      const schemas = {
        Nullable: nested(509, leaf, (additionalProperties) => ({
          type: ["object", "null"],
          additionalProperties,
        })),
        Unspecified: nested(509, leaf, (additionalProperties) => ({
          additionalProperties,
        })),
      };

      const get = {
        operationId: "ping",
        responses: { 200: { description: "OK" } },
      };

      const source = doc({
        openapi: "3.2.1",
        components: { schemas },
        paths: { "/ping": { get } },
      });

      const result = await pets({ source });

      const consumer = await consumerDiagnostics(
        result,
        `
      const nullable: api.Nullable = { x: null };
      const untyped: api.Unspecified = { x: true };
      // This dictionary requires an object or null.
      const wrong: api.Nullable = { /*TS2322*/x/*end*/: true };
    `
      );

      expect(consumer).toStrictEqual([]);

      const directory = await temporaryClientDirectory();
      await Sta.write(result, { directory });

      const { stdout } = await runExample(
        directory,
        `
        import assert from "node:assert/strict";
        import { NullableSchema, UnspecifiedSchema } from "./index.ts";
        assert.equal(NullableSchema.safeParse({ x: true }).success, false);
        assert.equal(NullableSchema.safeParse({ x: null }).success, true);
        assert.equal(UnspecifiedSchema.safeParse({ x: true }).success, true);
      `
      );

      expect(stdout).toBe("");
    }
  );

  it("bounds repeated field and index projections even when used directly by an operation", async () => {
    const schema = nested(40, { type: "integer" }, (child) => ({
      type: "object",
      properties: { x: child },
      additionalProperties: { type: "string" },
    }));

    const content = { "application/json": { schema } };
    const get = { responses: { 200: { description: "Rows", content } } };
    const source = doc({ openapi: "3.2.1", paths: { "/rows": { get } } });
    const result = await Sta.generate({ source });
    expect(result.ok).toBeFalsy();
    expect(result.diagnostics.at(-1)).toMatchObject({
      code: "SCHEMA_EXPANSION",
      source: {
        pointer:
          "/paths/~1rows/get/responses/200/content/application~1json/schema",
      },
    });
  });

  it(
    "retains the chosen branch's evaluations and discards them under double negation",
    { timeout: 30_000 },
    async () => {
      const bounded = { type: "integer", maximum: 8 };
      const id = { type: "integer", format: "int64" };
      const fields = { type: "object", properties: { id }, required: ["id"] };

      const schemas = {
        Conditional: nested(509, bounded, conditional("then")),
        Odd: nested(509, bounded, negate),
        Even: nested(508, bounded, negate),
        Selected: {
          ...nested(140, fields, conditional("else")),
          unevaluatedProperties: false,
        },
        Hidden: {
          ...nested(140, fields, negate),
          unevaluatedProperties: false,
        },
        Unconverted: nested(140, id, negate),
      };

      const directory = await temporaryClientDirectory();
      await Sta.write(await pets({ source: sourceOf(schemas) }), { directory });
      await compileExample(
        directory,
        `
      type Then = Assert<Equal<api.Conditional, number>>;
      type Else = Assert<Equal<api.Selected["id"], bigint>>;
    `
      );

      const { stdout } = await runExample(
        directory,
        `
        import assert from "node:assert/strict";

        import {
          ConditionalSchema,
          OddSchema,
          EvenSchema,
          SelectedSchema,
          HiddenSchema,
          UnconvertedSchema,
        } from "./index.ts";
        for (const schema of [ConditionalSchema, EvenSchema]) {
          assert.equal(schema.parse(8), 8);
          assert.equal(schema.safeParse(9).success, false);
        }
        assert.equal(OddSchema.parse(9), 9);
        assert.equal(OddSchema.safeParse(8).success, false);
        assert.deepEqual(SelectedSchema.parse({ id: 1 }), { id: 1n });
        assert.equal(SelectedSchema.safeParse({ id: 1, extra: 2 }).success, false);
        assert.equal(HiddenSchema.safeParse({ id: 1 }).success, false);
        assert.equal(UnconvertedSchema.parse(2), 2);
      `
      );

      expect(stdout).toBe("");
    }
  );

  it(
    "compiles and validates an 8,000-edge alias chain",
    { timeout: 60_000 },
    async () => {
      const keys = Array.from({ length: 128 }, (_, index) => `id${index}`);

      const source = sourceOf({
        ...chain(8000, { type: "integer", minimum: 1 }),
        Limited: { ...ref("Link0"), maximum: 2 },
        Composed: { allOf: [ref("Link0")] },
        ReadOnly: { ...ref("Link0"), readOnly: true },
        Batch: {
          type: "object",
          properties: Object.fromEntries(
            keys.map((name) => [name, ref("ReadOnly")])
          ),
          required: keys,
        },
        Choice: {
          type: "integer",
          anyOf: keys.map((_, index) => ({ allOf: [ref(`Link${index}`)] })),
        },
      });

      const result = await pets({ source });

      const diagnostics = await consumerDiagnostics(
        result,
        `
          const first: api.Link0 = 1;
          const middle: api.Link4000 = first;
          const last: api.Link8000 = middle;
          const choice: api.Choice = last;
          declare const batch: api.Batch;
          const id: api.Link0 = batch.id127;
          type Hidden = Assert<Equal<api.BatchInput["id127"], undefined>>;
          // An alias retains the leaf type.
          const /*TS2322*/bad/*end*/: api.Link0 = "1";
          const value: number = api.Link0Schema.parse(last);
        `
      );

      expect(diagnostics).toStrictEqual([]);

      const directory = await temporaryClientDirectory();
      await Sta.write(result, { directory });
      await runExample(
        directory,
        `
          import assert from "node:assert/strict";

          import {
            Link0Schema,
            Link4000Schema,
            Link8000Schema,
            ComposedSchema,
            LimitedSchema,
            ChoiceSchema,
            BatchInputSchema,
            BatchSchema,
          } from "./index.ts";
          for (const schema of [
            Link0Schema,
            Link4000Schema,
            Link8000Schema,
            ComposedSchema,
            LimitedSchema,
            ChoiceSchema,
          ]) {
            assert.equal(schema.parse(1), 1);
            assert.equal(schema.safeParse(0).success, false);
            assert.equal(schema.safeParse("1").success, false);
          }
          assert.equal(Link0Schema.parse(3), 3);
          assert.equal(LimitedSchema.safeParse(3).success, false);
          const batch = Object.fromEntries(Array.from({ length: 128 }, (_, i) => ["id" + i, i + 1]));
          assert.deepEqual(BatchSchema.parse(batch), batch);
          assert.equal(BatchInputSchema.safeParse(batch).success, false);
          assert.deepEqual(BatchInputSchema.parse({}), {});
        `
      );
    }
  );

  it("bounds repeated expansion of one value through a diamond", async () => {
    const schemas: Raw = { Link0: { type: "integer" } };

    for (let index = 1; index <= 18; index += 1) {
      const child = ref(`Link${index - 1}`);
      schemas[`Link${index}`] = { oneOf: [child, child] };
    }

    const result = await Sta.generate({ source: sourceOf(schemas) });
    expect(result.ok).toBeFalsy();
    expect(result.diagnostics.at(-1)).toMatchObject({
      code: "SCHEMA_EXPANSION",
      source: { uri: "memory:/openapi", pointer: "/components/schemas/Link16" },
    });
  });

  it("rejects an exhausted schema graph at its source location", async () => {
    const schemas: Raw = { Link600: { type: "integer" } };

    for (let index = 0; index < 600; index += 1) {
      schemas[`Link${index}`] = {
        anyOf: [ref(`Link${index + 1}`), { type: "string" }],
      };
    }

    await expect(
      Sta.generate({ source: sourceOf(schemas) })
    ).resolves.toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: "SCHEMA_DEPTH",
          source: {
            uri: "memory:/openapi",
            pointer: "/components/schemas/Link87",
          },
        },
      ],
    });
  });

  it.each(["anyOf", "oneOf"])(
    "preserves repeated %s choices in bounded tuples",
    async (keyword) => {
      const filter = {
        type: "object",
        required: ["id", "values"],
        properties: {
          id: { type: "string", readOnly: true },
          values: {
            type: "array",
            minItems: 1,
            maxItems: 100,
            items: { type: "integer", format: "int64" },
          },
        },
      };

      const choice = { [keyword]: [filter, { type: "boolean" }] };

      const Search = nested(2, choice, (items) => ({
        type: "array",
        minItems: 1,
        maxItems: 32,
        items,
      }));

      const result = await pets({ source: sourceOf({ Search }) });

      const diagnostics = await consumerDiagnostics(
        result,
        `
          const input: api.SearchInput = [[true, { values: [1n] }]];
          const output: api.Search = [[{ id: "one", values: [1n] }]];
          type Length = Assert<Equal<Extract<api.Search["length"], 0 | 1 | 32 | 33>, 1 | 32>>;
          type Missing = Assert<Equal<[[{ values: [1n] }]] extends api.Search ? true : false, false>>;
          type Wrong = Assert<Equal<[[{ values: [string] }]] extends api.SearchInput ? true : false, false>>;
        `
      );

      expect(diagnostics).toStrictEqual([]);
      const directory = await temporaryClientDirectory();
      await Sta.write(result, { directory });
      await runExample(
        directory,
        `
          import assert from "node:assert/strict";
          import { SearchSchema, SearchInputSchema } from "./index.ts";
          const input = [[true, { values: [1] }]];
          assert.deepEqual(SearchInputSchema.parse(input), [[true, { values: [1n] }]]);
          assert.equal(SearchSchema.safeParse(input).success, false);
          const output = [[{ id: "one", values: [1n] }]];
          assert.deepEqual(SearchSchema.parse(output), output);
          assert.equal(SearchSchema.safeParse([Array(33).fill(true)]).success, false);
          assert.equal(SearchInputSchema.safeParse([[{ values: [] }]]).success, false);
        `
      );
    }
  );

  it("keeps item bounds in a union of referenced tuples", async () => {
    const rows = Object.fromEntries(
      [125, 126, 127, 128].map((minItems) => [
        `Row${minItems}`,
        { type: "array", minItems: 128, items: { minItems } },
      ])
    );

    const Tagged = { anyOf: Object.keys(rows).map(ref) };
    const source = sourceOf({ ...rows, Tagged });

    const diagnostics = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
        const item: api.Tagged[number] = [${"0,".repeat(125)}];
        const /*TS2322*/short/*end*/: api.Tagged[number] = [${"0,".repeat(124)}];
        const /*TS2322*/empty/*end*/: api.Tagged = [];
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("keeps sibling tables and nested item bounds in referenced rows", async () => {
    const schemas: Raw = {};

    for (const [i, type] of ["number", "string", "boolean"].entries()) {
      schemas[`Row${i}`] = {
        type: "object",
        properties: {
          table: nested(3, { type }, boundedArray(32)),
          values: nested(2, { minItems: i + 1 }, boundedArray(90)),
        },
      };
    }

    schemas["Tagged"] = {
      type: "object",
      required: ["id", "row"],
      properties: {
        id: { type: "integer", readOnly: true },
        row: { anyOf: Object.keys(schemas).map(ref) },
      },
    };

    const diagnostics = await consumerDiagnostics(
      await generateForMode(sourceOf(schemas), "standalone"),
      `
        const row: api.Tagged["row"] = { table: [[[1]]], values: [[[1]]] };
        const own: api.Row0 = { values: [[{ constructor: 1 }]] };
        const cell: api.TaggedInput["row"] = { table: [[[/*TS2322*/{}/*end*/]]] };
        const short: api.Tagged["row"] = { values: [[/*TS2322*/[]/*end*/]] };
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("shares a nullable table while keeping directional intersections separate", async () => {
    const value = { minItems: 1, maxItems: 2 };
    const table = nested(3, { type: "number" }, boundedArray(32));

    const source = sourceOf({
      Shared: {
        type: "object",
        properties: { value, table: { anyOf: [table, { type: "null" }] } },
      },
      Person: {
        type: "object",
        required: ["id", "secret"],
        properties: {
          id: { type: "integer", readOnly: true },
          secret: { type: "string", writeOnly: true },
        },
      },
      Label: { type: "object", required: ["name"] },
      Choice: {
        type: "object",
        properties: {
          value,
          view: { anyOf: [ref("Shared"), { type: "null" }] },
          owner: { allOf: [ref("Person"), ref("Label")] },
        },
      },
    });

    const diagnostics = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
        const input: api.ChoiceInput = { owner: { secret: "s", name: "A" }, view: { table: null } };
        const output: api.Choice = { owner: { id: 1, name: "A" }, view: { table: [[[1]]], value: [1] } };
        const cell: api.ChoiceInput = { view: { table: [[[/*TS2322*/"bad"/*end*/]]] } };
        const wrong: api.Choice = { /*TS2322*/owner/*end*/: input.owner! };
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("keeps input and output requirements for pattern keys beside an array bound", async () => {
    const users = { type: "object", patternProperties: { "^x": ref("User") } };

    const source = sourceOf({
      User: {
        required: ["id", "secret"],
        properties: {
          id: { type: "integer", readOnly: true },
          secret: { type: "string", writeOnly: true },
        },
      },
      Choice: {
        type: "object",
        properties: {
          value: { minItems: 1, maxItems: 2 },
          id: { type: "integer", readOnly: true },
          users,
          optional: { anyOf: [users, { type: "null" }] },
        },
      },
    });

    const diagnostics = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
        const writer = { x: { secret: "s" } };
        const reader = { x: { id: 1 } };
        const input: api.ChoiceInput = { users: writer, optional: writer };
        const output: api.Choice = { users: reader, optional: reader };
        const wrongInput: api.ChoiceInput = { /*TS2322*/users/*end*/: reader };
        const wrongOutput: api.Choice = { /*TS2322*/optional/*end*/: writer };
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("keeps distinct array bounds across linked object alternatives", async () => {
    const schemas: Raw = {
      Choice: {
        type: "object",
        required: ["id", "row"],
        properties: {
          id: { type: "integer", readOnly: true },
          row: { oneOf: [ref("Row599"), { type: "null" }] },
        },
      },
    };

    for (let i = 0; i < 600; i += 1) {
      const value = { minItems: Math.floor(i / 5), maxItems: 124 + (i % 5) };

      schemas[`Row${i}`] = {
        type: "object",
        properties: {
          value,
          batch: boundedArray(40)(value),
          ...(i > 0 && { prev: ref(`Row${i - 1}`) }),
        },
      };
    }

    const diagnostics = await consumerDiagnostics(
      await generateForMode(sourceOf(schemas), "standalone"),
      `
        const input: api.ChoiceInput = { row: { value: [${"0,".repeat(119)}] } };
        const output: api.Choice = { id: 1, row: input.row };
        const batch: api.ChoiceInput = { row: { batch: [/*TS2322*/[]/*end*/] } };
        const short: api.ChoiceInput = { row: { prev: { /*TS2322*/value/*end*/: [] } } };
        const long: api.Choice["row"] = { /*TS2322*/value/*end*/: [${"0,".repeat(129)}] };
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("shares nested record types across bounded tuple positions", async () => {
    const Config = nested(3, { type: "string" }, (items) => ({
      type: "array",
      maxItems: 50,
      items: {
        type: "object",
        required: ["values"],
        properties: { values: items },
      },
    }));

    const result = await pets({ source: sourceOf({ Config }) });

    const diagnostics = await consumerDiagnostics(
      result,
      `
        const config: api.Config = [{ values: [{ values: [{ values: "test" }] }] }];
        type Wrong = Assert<Equal<[{ values: [false] }] extends api.Config ? true : false, false>>;
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it.each(["object", "anyOf", "oneOf"])(
    "keeps component names and removes impossible %s tuple tails",
    async (keyword) => {
      const item = {
        type: "object",
        properties: { count: { type: "number" } },
      };

      const impossible =
        keyword === "object"
          ? { ...item, not: {} }
          : { [keyword]: [false, false] };

      const rows = { type: "array", maxItems: 2, items: impossible };

      const result = await pets({
        source: sourceOf({
          Rows: { ...rows, items: item },
          Allowed: {
            ...rows,
            items: { [keyword === "oneOf" ? "oneOf" : "anyOf"]: [false, item] },
          },
          RowsItem: { type: "string" },
          TupleItem: { type: "boolean" },
          Empty: rows,
          Impossible: { ...rows, minItems: 1 },
          Prefix: {
            ...rows,
            prefixItems: [{ type: "string" }],
            minItems: 1,
            maxItems: 3,
          },
          Closed: {
            type: "array",
            minItems: 1,
            prefixItems: [{ type: "string" }, impossible],
          },
          Nested: { ...rows, items: { anyOf: [false, impossible] } },
          Excluded: impossible,
          Referenced: { ...rows, items: ref("Excluded") },
          Outer: { ...rows, items: { ...rows, minItems: 1 } },
          RequiredOuter: { ...rows, minItems: 1, items: ref("Impossible") },
          OptionalInner: { ...rows, items: rows },
        }),
      });

      const diagnostics = await consumerDiagnostics(
        result,
        `
          const row: api.RowsItem = "one";
          const value: api.TupleItem = true;
          const rows: api.Rows = [{ count: 1 }];
          const allowed: api.Allowed = [{ count: 1 }];
          type Empty = Assert<Equal<api.Empty, []>>;
          type Impossible = Assert<Equal<api.Impossible, never>>;
          type Prefix = Assert<Equal<api.Prefix, [string]>>;
          type Closed = Assert<Equal<api.Closed, [string]>>;
          type Nested = Assert<Equal<api.Nested, []>>;
          type Referenced = Assert<Equal<api.Referenced, []>>;
          type Outer = Assert<Equal<api.Outer, []>>;
          type RequiredOuter = Assert<Equal<api.RequiredOuter, never>>;
          const optionalInner: api.OptionalInner = [[], []];
        `
      );

      expect(diagnostics).toStrictEqual([]);
    }
  );

  it("counts both container aliases towards the schema projection limit", async () => {
    // Each tuple tree takes 1 + 32 + 32² + 32³ expressions.
    const tree = nested(3, { type: "integer" }, (items) => ({
      type: "array",
      maxItems: 32,
      items,
    }));

    const Mixed = { properties: { row: tree }, items: tree };
    const result = await Sta.generate({ source: sourceOf({ Mixed }) });
    expect(result.ok).toBeFalsy();
    expect(result.diagnostics.at(-1)).toMatchObject({
      code: "SCHEMA_EXPANSION",
      message:
        "A schema projection exceeds 65536 type expressions, including any generated aliases.",
      source: { pointer: "/components/schemas/Mixed" },
    });
  });

  it("limits multiplicative tuple expansion before printing the types", async () => {
    let matrix: Raw = { type: "integer" };

    for (let i = 0; i < 4; i += 1) {
      matrix = { type: "array", maxItems: 128, items: matrix };
    }

    const result = await Sta.generate({ source: sourceOf({ Matrix: matrix }) });
    expect(result.ok).toBeFalsy();
    expect(result.diagnostics.at(-1)).toMatchObject({
      code: "SCHEMA_EXPANSION",
      source: { uri: "memory:/openapi", pointer: "/components/schemas/Matrix" },
    });
  });

  it.each(["2.0", "3.0.4", ...schemaVersions])(
    "requires an id only on recursive parents in %s",
    async (version) => {
      const swagger = version === "2.0";
      const root = swagger ? { $ref: "#/definitions/Root" } : ref("Root");
      const parent = { allOf: [root, { required: ["id"] }] };
      const properties = { id: { type: "string" }, parent };
      const schemas = { Root: { type: "object", properties } };

      const source = doc(
        swagger
          ? { swagger: version, definitions: schemas }
          : { openapi: version, components: { schemas } }
      );

      const result = await pets({ source });
      expect(result.diagnostics).toStrictEqual([]);
      const directory = await temporaryClientDirectory();
      await Sta.write(result, { directory });

      await compileExample(
        directory,
        `
          const root: api.Root = {};
          const tree: api.Root = { parent: { id: "a", parent: { id: "b" } } };
          type Parent = NonNullable<api.Root["parent"]>;
          type Id = Assert<Equal<Parent["id"], string>>;
          type Nested = Assert<Equal<NonNullable<Parent["parent"]>, Parent>>;
        `
      );

      await runExample(
        directory,
        `
          import assert from "node:assert/strict";
          import { RootSchema } from "./index.ts";
          assert.equal(RootSchema.safeParse({}).success, true);
          assert.equal(RootSchema.safeParse({ parent: { id: "a", parent: { id: "b" } } }).success, true);
          assert.equal(RootSchema.safeParse({ parent: { id: "a", parent: {} } }).success, false);
        `
      );
    }
  );

  it("keeps input and output aliases distinct under productive recursion", async () => {
    const source = sourceOf(
      chain(12, {
        type: "object",
        properties: {
          id: { type: "integer", readOnly: true },
          secret: { type: "string", writeOnly: true },
          child: ref("Link0"),
        },
        required: ["id", "secret"],
      })
    );

    const result = await pets({ source });

    const diagnostics = await consumerDiagnostics(
      result,
      `
        const request: api.Link0Input = { secret: "s", child: { secret: "t" } };
        const reply: api.Link0 = { id: 1, child: { id: 2 } };
        // An input alias must still require the write-only property.
        const /*TS2375*/missing/*end*/: api.Link6Input = reply;
        // The read-only property is still required on output.
        const /*TS2375*/invalid/*end*/: api.Link6 = request;
      `
    );

    expect(diagnostics).toStrictEqual([]);
    const directory = await temporaryClientDirectory();
    await Sta.write(result, { directory });
    await runExample(
      directory,
      `
        import assert from "node:assert/strict";

        import { Link0InputSchema, Link0Schema } from "./index.ts";
        const input = { secret: "s" };
        const output = { id: 1 };
        for (const [schema, valid, invalid] of [
          [Link0InputSchema, input, output],
          [Link0Schema, output, input],
        ]) {
          assert.equal(schema.safeParse({ ...valid, child: valid }).success, true);
          assert.equal(schema.safeParse({ ...valid, child: invalid }).success, false);
        }
      `
    );
  });

  it("loads long inline validators without overflowing the TypeScript parser", async () => {
    let tree: Raw = { type: "integer" };
    let matrix: Raw = { type: "integer" };

    for (let index = 0; index < 250; index += 1) {
      tree = { type: "object", properties: { child: tree } };
    }

    for (let index = 0; index < 508; index += 1) {
      matrix = { type: "array", items: matrix };
    }

    const directory = await temporaryClientDirectory();
    await Sta.write(
      await pets({ source: sourceOf({ Tree: tree, Matrix: matrix }) }),
      {
        directory,
      }
    );

    const { stdout } = await runExample(
      directory,
      `
        import assert from "node:assert/strict";

        import { TreeSchema, MatrixSchema } from "./index.ts";
        let good = 1;
        let bad = "wrong";
        for (let index = 0; index < 250; index += 1) {
          good = { child: good };
          bad = { child: bad };
        }
        assert.equal(TreeSchema.safeParse(good).success, true);
        assert.equal(TreeSchema.safeParse(bad).success, false);
        let matrix = 1;
        for (let index = 0; index < 508; index += 1) matrix = [matrix];
        assert.equal(MatrixSchema.safeParse(matrix).success, true);
      `
    );

    expect(stdout).toBe("");
  });

  it("decodes deeply nested alternatives in the default client", async () => {
    const tree = ref("Tree");
    const id = { type: "integer" };

    const schemas = {
      Tree: {
        anyOf: [
          { allOf: [ref("Label"), ref("Branch")] },
          { type: "object", required: ["id"], properties: { id } },
        ],
      },
      Label: {
        type: "object",
        required: ["label"],
        properties: { label: { type: "string" } },
      },
      Branch: {
        type: "object",
        required: ["id"],
        properties: { id: { ...id, format: "int64" }, next: tree },
      },
    };

    const content = { "application/json": { schema: tree } };

    const get = {
      operationId: "read",
      responses: { 200: { description: "Tree", content } },
    };

    const source = doc({
      openapi: "3.1.2",
      components: { schemas },
      paths: { "/trees": { get } },
    });

    const directory = await temporaryClientDirectory();

    await Sta.write(await generateForMode(source, "default"), { directory });

    const { stdout } = await runExample(
      directory,
      `
        import assert from "node:assert/strict";
        import { createClient } from "./index.ts";

        let tree = { id: 0 };
        for (let id = 1; id < 510; id++) tree = { id, label: "branch", next: tree };
        const client = createClient({
          baseUrl: "https://example.test",
          fetch: async () => Response.json(tree),
        });
        const { body } = await client.trees.read();
        if (body.kind === "invalid") throw body.cause;
        assert.equal(body.kind, "decoded");
        let node = body.data;
        for (let id = 509n; id > 0n; id--) {
          assert.equal(node.id, id);
          node = node.next;
        }
        assert.deepEqual(node, { id: 0 });
      `
    );

    expect(stdout).toBe("");
  });

  it.each([false, true])(
    "rejects recursive inputs before hooks and resets the guard (int64 %s)",
    async (int64) => {
      const id = int64
        ? { type: "integer", format: "int64" }
        : { type: "integer" };

      const tree = ref("Tree");

      const schemas = {
        Tree: { type: "object", properties: { child: tree, other: tree, id } },
        Excluded: { not: tree },
      };

      const content = { "application/json": { schema: tree } };

      const post = {
        operationId: "submit",
        security: [{ apiKey: [] }],
        requestBody: { required: true, content },
        responses: { 200: { description: "Tree", content } },
      };

      const securitySchemes = {
        apiKey: { type: "apiKey", in: "header", name: "X-Key" },
      };

      const source = doc({
        openapi: "3.1.0",
        components: { schemas, securitySchemes },
        paths: { "/trees": { post } },
      });

      const directory = await temporaryClientDirectory();
      await Sta.write(await pets({ source }), { directory });

      const { stdout } = await runExample(
        directory,
        `
          import assert from "node:assert/strict";

          import { createClient, TreeSchema, ExcludedSchema } from "./index.ts";

          const calls = [];
          const deepResponse = '{"child":'.repeat(8000) + "{}" + "}".repeat(8000);
          const { submit } = createClient({
            baseUrl: "https://example.org",
            authorize() {
              calls.push("authorize");
              return { apiKey: { headers: { "X-Key": "k" } } };
            },
            fetch() {
              calls.push("fetch");
              return new Response(deepResponse, {
                headers: { "content-type": "application/json" },
              });
            },
          }).trees;
          function checkIssue(error) {
            assert.deepEqual(error.issues, [
              {
                code: "custom",
                path: [],
                message: "Validation exceeds the maximum nesting depth.",
              },
            ]);
          }
          const cycle = {};
          cycle.child = cycle;
          let deep = {};
          for (let index = 0; index < 8000; index += 1) deep = { child: deep };
          for (const body of [deep, cycle]) {
            checkIssue(TreeSchema.safeParse(body).error);
            checkIssue(ExcludedSchema.safeParse(body).error);
            await assert.rejects(submit({ body }), (error) => {
              assert.equal(error.constructor, TypeError);
              assert.equal(error.message, "Invalid request body");
              checkIssue(error.cause);
              return true;
            });
          }
          await assert.rejects(submit({ body: { undeclared: deep } }), {
            name: "TypeError",
            message: "Validation exceeds the maximum nesting depth.",
          });
          let sharedTree = {};
          for (let index = 0; index < 21; index += 1)
            sharedTree = [sharedTree, sharedTree];
          await assert.rejects(submit({ body: { undeclared: sharedTree } }), {
            name: "TypeError",
            message: "JSON exceeds the maximum number of repeated values.",
          });
          assert.deepEqual(calls, []);

          const failure = new RangeError("getter failed");
          assert.throws(
            () =>
              TreeSchema.safeParse({
                get id() {
                  throw failure;
                },
              }),
            (error) => error === failure
          );
          let reads = 0;
          const source = {
            get id() {
              assert.equal(TreeSchema.safeParse({id: 2}).success, true);
              return ++reads === 1 ? 1 : "invalid";
            },
            extra: "kept",
          };
          const expected = {id: ${int64 ? "1n" : "1"}, extra: "kept"};
          assert.deepEqual(TreeSchema.parse(source), expected);
          assert.equal(reads, 1);
          reads = 0;
          const parsed = TreeSchema.parse({child: source, other: source});
          assert.deepEqual(parsed, {child: expected, other: expected});
          assert.equal(reads, 1);

          const shared = { id: 1 };
          const body = {
            child: shared,
            other: shared,
            text: String.fromCharCode(34, 92) + "[{".repeat(800),
          };
          assert.equal(TreeSchema.safeParse(body).success, true);
          const { body: reply } = await submit({ body });
          assert.equal(reply.kind, "invalid");
          assert.match(reply.cause.message, /maximum nesting depth/);
          assert.deepEqual(calls, ["authorize", "fetch"]);
        `
      );

      expect(stdout).toBe("");
    }
  );
});
