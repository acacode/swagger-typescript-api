import { describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { fetchModes, generateForMode, schemaVersions } from "../support.ts";

const branch = (key: "then" | "else", schema: Raw) => ({ [key]: schema });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

describe("Unevaluated items", () => {
  it.each([
    { form: "referenced", limit: { unevaluatedItems: false } },
    { form: "inline", limit: { maxItems: 0 } },
  ])(
    "keeps both $form recursive arms under a length bound",
    async ({ form, limit }) => {
      const shared = ref("Shared");
      const left = { ...shared, properties: { x: { const: 1 } } };
      const right = { allOf: [shared, { minimum: 1 }] };

      const anyOf =
        form === "inline" ? [left, right] : [ref("Left"), ref("Right")];

      const source = schemaDocument("3.1.2", {
        Item: { anyOf, ...limit },
        List: { type: "array", anyOf, ...limit },
        Left: left,
        Right: right,
        Shared: {
          properties: { n: ref("Item") },
          patternProperties: { "^n": ref("Left"), e$: ref("Right") },
        },
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, "standalone"),
        `
        declare const row: { n: 0; x: 0 };
        function forward<T extends typeof row>(value: T): api.Item { return value; }
        const right: api.Item = row;
        const scalar: api.Item = false;
        const empty: api.List & api.Item = [];
        declare const nested: { n: [0] };
        const /*TS2322*/invalid/*end*/: api.Item = nested;
        const /*TS2322*/extra/*end*/: api.Item = [0];
        const /*TS2322*/object/*end*/: api.List = row;
        const /*TS2322*/value/*end*/: api.List = false;
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it.each(fetchModes)(
    "retains oneOf exclusions under a sibling array bound in %s",
    async (mode) => {
      const shared = ref("Shared");
      const required = [{ required: ["a"] }, { required: ["b"] }];

      const source = schemaDocument("3.1.2", {
        Shared: {
          properties: { n: ref("Either") },
          patternProperties: { "^n": ref("Left"), e$: ref("Right") },
        },
        Left: { ...shared, prefixItems: [{ type: "integer" }] },
        Right: { allOf: [shared, { not: { type: "string" } }] },
        Empty: { oneOf: [{ ...shared, minItems: 1 }, shared], maxItems: 0 },
        Either: {
          oneOf: [ref("Left"), ref("Right")],
          unevaluatedItems: false,
        },
        Exclusive: { oneOf: required, maxItems: 0 },
        Impossible: { type: "array", oneOf: required, maxItems: 0 },
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        const empty: api.Empty = [];
        const text: api.Either = "x";
        declare const unannotated: [false];
        const /*TS2322*/item/*end*/: api.Either = unannotated;
        const row: api.Exclusive = { a: 1 };
        const both = { a: 1, b: 2 };
        const /*TS2322*/overlap/*end*/: api.Exclusive = both;
        const /*TS2322*/duplicates/*end*/: api.Impossible = [];
        const /*TS2322*/record/*end*/: api.Empty = both;
        const /*TS2322*/extra/*end*/: api.Empty = [1];
        const /*TS2322*/flag/*end*/: api.Either | api.Empty = false;
        const /*TS2322*/none/*end*/: api.Either | api.Empty = null;
        declare const flags: [false, true];
        const /*TS2322*/pair/*end*/: api.Either = flags;
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it("preserves recursive object choices when closing the array alternative", async () => {
    const field = { properties: { x: { const: 1 } } };

    const source = schemaDocument("3.1.2", {
      Root: {
        anyOf: [ref("Left"), ref("Right")],
        unevaluatedProperties: { type: "integer" },
        unevaluatedItems: false,
      },
      Left: { ...ref("Shared"), ...field },
      Right: { allOf: [ref("Shared"), field] },
      Shared: {
        properties: { n: ref("Root") },
        patternProperties: { "^n": ref("Left"), e$: ref("Right") },
      },
    });

    const result = await generateForMode(source, "standalone");

    const diagnostics = await consumerDiagnostics(
      result,
      `
        declare const nested: { n: [0] };
        const noItems: api.Root = { n: [] };
        const /*TS2322*/extra/*end*/: api.Root = nested;
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it.each(schemaVersions)(
    "bounds only arrays by the prefix that siblings can evaluate in %s",
    async (openapi) => {
      const first = ref("First");

      const source = schemaDocument(openapi, {
        Empty: {
          anyOf: [{ properties: { n: { type: "integer" } } }, { minimum: 1 }],
          unevaluatedProperties: { type: "integer" },
          unevaluatedItems: false,
        },
        First: { prefixItems: [{ type: "integer", format: "int64" }] },
        RecordWithId: {
          properties: { id: { type: "integer" } },
          required: ["id"],
          unevaluatedItems: false,
        },
        Single: {
          allOf: [first, { properties: { x: { const: 1 } } }],
          unevaluatedItems: false,
        },
        Choice: {
          oneOf: [
            { type: "string", items: true },
            {
              type: "array",
              anyOf: [first, { prefixItems: [true, true] }],
            },
          ],
          unevaluatedItems: false,
        },
        Guard: { if: { prefixItems: [true] }, unevaluatedItems: false },
        Ignored: {
          not: { contains: { type: "string" } },
          dependentSchemas: { key: { items: true } },
          unevaluatedItems: false,
        },
        Exclusive: {
          oneOf: [{ properties: { x: { const: 1 } } }, { required: ["x"] }],
          unevaluatedItems: false,
        },
        Conditional: {
          if: { prefixItems: [{ const: 1 }] },
          ...branch("then", { prefixItems: [true, true] }),
          ...branch("else", { prefixItems: [true, true, true] }),
          unevaluatedItems: false,
        },
        Matches: {
          allOf: [{ contains: { type: "integer" } }],
          unevaluatedItems: false,
        },
        Open: {
          anyOf: [{ items: true }, first],
          unevaluatedItems: false,
        },
        Fallback: {
          allOf: [{ unevaluatedItems: { type: "string" } }],
          unevaluatedItems: false,
        },
      });

      const result = await generateForMode(source, "standalone");

      const diagnostics = await consumerDiagnostics(
        result,
        `
        declare const one: [0];
        declare const pair: [1n, 2];
        declare const triple: [0, 1, 2];
        const none: api.Empty = [];
        const value: api.Empty = false;
        const object: api.Empty = { n: 1 };
        const /*TS2322*/extra/*end*/: api.Empty = one;
        interface Row { id: number }
        declare const row: Row;
        const record: api.RecordWithId = row;
        const /*TS2322*/wide/*end*/: api.RecordWithId = 1n;
        const /*TS2322*/arrayWithId/*end*/: api.RecordWithId = Object.assign(one, row);
        const openAlias: api.First = pair;
        const exact: api.Single = [1n];
        const scalar: api.Single = null;
        const field: api.Single = { x: 1 };
        const /*TS2322*/second/*end*/: api.Single = pair;
        const /*TS2322*/wrong/*end*/: api.Single = one;
        const short: api.Choice = [1, 2];
        const text: api.Choice = "ok";
        const /*TS2322*/third/*end*/: api.Choice = triple;
        const tested: api.Guard = one;
        const /*TS2322*/outsideGuard/*end*/: api.Guard = pair;
        const ignored: api.Ignored = [];
        const /*TS2322*/unmatched/*end*/: api.Ignored = one;
        const exclusive: api.Exclusive = {};
        const /*TS2322*/overlap/*end*/: api.Exclusive = false;
        const positive: api.Conditional = [1, 2];
        const negative: api.Conditional = triple;
        const matches: api.Matches = triple;
        const items: api.Open = triple;
        const fallback: api.Fallback = ["a", "b"];
      `
      );

      expect(diagnostics).toStrictEqual([]);
    }
  );
});
