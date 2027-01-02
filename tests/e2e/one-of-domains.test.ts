import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument, validators } from "../schema.ts";
import { doc, fetchModes, generateForMode } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const optional = { properties: { x: { const: 1 } } };
const required = { required: ["x"] };
const prefix = { prefixItems: [{ type: "integer" }] };
const shared = ref("Shared");

const scoped = (id: string, value: number) => ({
  $id: `https://schemas.example.invalid/${id}`,
  $defs: { Local: { const: value } },
  properties: { x: { $ref: "#/$defs/Local" } },
});

const schemas = {
  NeedsX: required,
  Referenced: {
    oneOf: [
      { allOf: [{ properties: { x: { readOnly: true } } }, ref("NeedsX")] },
      ref("NeedsX"),
    ],
  },
  Directional: {
    oneOf: [
      { allOf: [{ properties: { x: { readOnly: true } } }, required] },
      required,
    ],
  },
  Present: { oneOf: [{}, optional] },
  WithoutX: { oneOf: [required, true] },
  Conditional: { oneOf: [{ if: { required: ["n"] }, else: required }, {}] },
  Direct: {
    type: "object",
    oneOf: [{ if: { required: ["n"] }, else: required }, {}],
  },
  Similar: { oneOf: [optional, { properties: { x: { type: "integer" } } }] },
  Mixed: { oneOf: [optional, { minimum: 1 }] },
  Tuple: { oneOf: [{}, prefix] },
  Empty: { oneOf: [{}, { ...prefix, minItems: 1 }] },
  Limited: { oneOf: [{}, { ...optional, maxProperties: 1 }] },
  Shared: { prefixItems: [ref("Nested")] },
  Nested: { oneOf: [ref("Left"), ref("Right")] },
  Left: shared,
  Right: { allOf: [shared, optional] },
  Three: { oneOf: [{ type: "object" }, optional, { type: "array" }] },
  Blocked: {
    oneOf: [shared, { ...shared, ...optional }, { ...shared, ...prefix }],
  },
};

describe("Necessary conditions for oneOf alternatives", () => {
  it.each(fetchModes)(
    "retains the ways each rival can fail in %s",
    async (mode) => {
      const result = await generateForMode(
        schemaDocument("3.1.2", schemas),
        mode
      );

      const issues = await consumerDiagnostics(
        result,
        `
      interface Row { x: null; other: true }
      interface Unrelated { other: true }
      declare const row: Row, unrelated: Unrelated;
      const hidden: api.DirectionalInput & api.ReferencedInput = {};
      const visible: api.DirectionalInput = { x: null };
      const hasX: api.Present = row;
      const noX: api.WithoutX & api.Conditional = unrelated;
      const extra: api.Present = { x: 0, other: true };
      const nested: api.Nested = { x: 0 };
      const mixed: api.Mixed = 0;
      const similar: api.Similar = { x: 2 };
      const tuple: api.Tuple = [1.5];
      const empty: api.Empty = [];
      const limited: api.Limited = { n: 2, y: 1 };
      const scalar: api.Three = null;
      const object: api.Three = { x: null };
      const /*TS2322*/absent/*end*/: api.Present = unrelated;
      const /*TS2322*/present/*end*/: api.WithoutX = row;
      const withN = { n: null };
      const /*TS2322*/conditional/*end*/: api.Direct = withN;
      const /*TS2322*/duplicate/*end*/: api.Conditional = row;
      const /*TS2322*/invalidNested/*end*/: api.Nested = {};
      const /*TS2322*/invalidMixed/*end*/: api.Mixed = {};
      const /*TS2322*/invalidSimilar/*end*/: api.Similar = {};
      const /*TS2322*/invalidTuple/*end*/: api.Tuple = [];
      const /*TS2322*/invalidObject/*end*/: api.Three = {};
      const /*TS2322*/invalidArray/*end*/: api.Three = [];
      type Blocked = Assert<Equal<api.Blocked, never>>;
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it.each(fetchModes)(
    "accepts named inputs when a rival can fail on a value in %s",
    async (mode) => {
      const needsA = { required: ["a"] };
      const integer = { type: "integer" };

      const bounded = {
        ...required,
        properties: { x: { ...integer, maximum: 0 } },
      };

      const closed = {
        type: "object",
        properties: { a: { type: "string" }, x: integer },
        additionalProperties: false,
      };

      function save(operationId: string, model: string) {
        return {
          post: {
            operationId,
            tags: ["items"],
            requestBody: {
              required: true,
              content: { "application/json": { schema: ref(model) } },
            },
            responses: { 204: { description: "Saved" } },
          },
        };
      }

      const source = doc({
        openapi: "3.1.2",
        components: {
          schemas: {
            Choice: { oneOf: [needsA, bounded] },
            Bound: bounded,
            Directed: {
              ...closed,
              properties: {
                ...closed.properties,
                id: { ...integer, readOnly: true },
              },
              required: ["id"],
              oneOf: [needsA, bounded],
            },
            Named: { ...closed, oneOf: [needsA, ref("Bound")] },
            Negated: {
              ...closed,
              oneOf: [needsA, { ...required, not: needsA }],
            },
            Count: { ...required, properties: { x: integer } },
            Counted: { oneOf: [needsA, ref("Count")] },
          },
        },
        paths: {
          "/items": save("save", "Choice"),
          "/counted": save("counted", "Counted"),
        },
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        interface Row { a: "x"; x: 1 }
        declare const row: Row, saved: { body: Row }, items: api.Client["items"];
        const model: api.Choice = row;
        const closed: api.Named = row;
        const directed: api.DirectedInput = row;
        const /*TS2322*/noId/*end*/: api.Directed = row;
        const output: api.Directed = { a: "x", x: 1, id: 1 };
        const closedExtra: api.Named = { a: "x", /*TS2353*/extra/*end*/: true };
        const boundExtra: api.Named = { x: 0, /*TS2353*/extra/*end*/: true };
        const extra: api.Choice = { a: "x", x: 1, extra: true };
        items.save({ body: row });
        items.save(saved);
        function forward<T extends Row>(body: T) { return items.save({ body }); }
        items.save({ body: { a: "x", x: 1 } });
        interface Fraction { a: "x"; x: 1.5 }
        declare const fraction: Fraction;
        items.counted({ body: fraction });
        items.counted({ body: { x: 1 } });
        items.counted({ /*TS2322*/body/*end*/: row });
        items.counted(/*TS2345*/saved/*end*/);
        const array: never[] = [];
        const /*TS2322*/wrongKind/*end*/: api.Negated = array;
        const /*TS2322*/missing/*end*/: api.Choice = {};
        const wrong = { a: "x", x: "bad" };
        const /*TS2322*/badField/*end*/: api.Named = wrong;
        items.save({ /*TS2322*/body/*end*/: { x: "bad" } });
        `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it("compares scoped assertions even when model names and projections differ", async () => {
    const left = ref("Left");
    const right = ref("Right");

    const source = schemaDocument("3.1.2", {
      Left: optional,
      Right: optional,
      Target: { type: "string" },
      NamedOne: { properties: { x: ref("Target") } },
      NamedTwo: { properties: { x: ref("Target") } },
      CommonField: { oneOf: [ref("NamedOne"), ref("NamedTwo")] },
      Alias: right,
      Narrow: { type: "object", oneOf: [right, left] },
      Duplicate: { oneOf: [left, ref("Alias")] },
      Same: { oneOf: [{ ...left, ...optional }, { allOf: [left, optional] }] },
      Integer: { properties: { x: { type: "integer" } } },
      Number: { properties: { x: { type: "number" } } },
      Fraction: { oneOf: [ref("Integer"), ref("Number")] },
      First: scoped("a", 1),
      Second: scoped("b", 2),
      Scoped: { oneOf: [ref("First"), ref("Second")] },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
      type CommonField = Assert<Equal<api.CommonField, never>>;
      type Narrow = Assert<Equal<api.Narrow, never>>;
      type Duplicate = Assert<Equal<api.Duplicate, never>>;
      type Same = Assert<Equal<api.Same, never>>;
      const valid: api.Fraction = { x: 1.5 };
      const first: api.Scoped = { x: 1 };
      const second: api.Scoped = { x: 2 };
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("keeps independent multi-key failures within the intersection limit", async () => {
    const allOf = Array.from({ length: 20 }, (_, index) => ({
      oneOf: [{}, { required: [`x${index}`, `y${index}`] }],
    }));

    const source = schemaDocument("3.1.2", { Many: { allOf } });

    const issues = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
      const valid: api.Many = { x0: 1, y1: 2 };
      const /*TS2322*/wrong/*end*/: api.Many = [];
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("keeps every validation branch and its original predicate", async () => {
    const accepts = await validators("3.1.2", schemas);
    expect([1, 2].map((x) => accepts("Present", { x }))).toStrictEqual([
      false,
      true,
    ]);
    expect(accepts("WithoutX", { y: 1 })).toBeTruthy();
    expect(accepts("WithoutX", { x: null })).toBeFalsy();
    expect([1, 1.5].map((x) => accepts("Tuple", [x]))).toStrictEqual([
      false,
      true,
    ]);
  });
});
