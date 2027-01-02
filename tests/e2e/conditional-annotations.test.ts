import { describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, fetchModes, generateForMode } from "../support.ts";

const text = { type: "string" };
const declaration = { properties: { x: { const: 1 } } };
const test = { required: ["y"] };
const closed = { unevaluatedProperties: false };
const row = { ...closed, type: "object" };
const named = { $ref: "#/components/schemas/Declaration" };
const branch = (key: "then" | "else", arm: Raw) => ({ [key]: arm });

function select(predicate: Raw, positive: Raw, negative: Raw) {
  return {
    if: predicate,
    ...branch("then", positive),
    ...branch("else", negative),
  };
}

const triggered = {
  dependentSchemas: { y: named },
  properties: { y: true },
};

const exact = { type: "integer", format: "int64" };

const numericTest = {
  type: "object",
  required: ["n"],
  properties: { n: exact },
};

const schemas = {
  Selected: {
    ...closed,
    ...select(
      numericTest,
      { type: "object", required: ["x"], properties: { x: exact } },
      { type: "object", required: ["n"], properties: { n: { type: "number" } } }
    ),
  },
  Tested: { ...row, ...select({ properties: { n: exact } }, {}, {}) },
  Nested: { ...row, ...select({ properties: { inner: numericTest } }, {}, {}) },
  Converted: {
    ...row,
    ...select(
      { properties: { n: { type: "number" } } },
      { properties: { n: exact } },
      {}
    ),
  },
  Declaration: declaration,
  Empty: { ...row, ...select(test, declaration, {}) },
  Negative: { ...row, ...select(test, {}, named) },
  Predicate: { ...row, ...select(declaration, {}, {}) },
  Either: { ...closed, ...select(named, {}, {}) },
  Present: {
    ...row,
    properties: { y: text },
    ...select(test, declaration, {}),
  },
  Dependent: { ...row, ...triggered },
  Together: { ...row, ...triggered, ...select(test, declaration, {}) },
  Uncovered: { ...row, dependentSchemas: { y: declaration } },
  Evaluated: {
    ...row,
    dependentSchemas: {
      y: { properties: { y: text, ...declaration.properties } },
    },
  },
  Optional: { ...closed, ...triggered },
};

function save(name: string) {
  const schema = { $ref: `#/components/schemas/${name}` };

  return {
    post: {
      operationId: `save${name}`,
      tags: ["items"],
      requestBody: {
        required: true,
        content: { "application/json": { schema } },
      },
      responses: { 204: { description: "Saved" } },
    },
  };
}

const source = doc({
  openapi: "3.1.2",
  paths: Object.fromEntries(
    Object.keys(schemas).map((name) => [`/${name}`, save(name)])
  ),
  components: { schemas },
});

describe.each(fetchModes)("Conditional property annotations (%s)", (mode) => {
  it("retains the predicate and rules out an unevaluated trigger", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const items: api.Client["items"];
        interface One { x: 1 }
        interface Two { x: 2 }
        interface Empty {}
        declare const one: One, two: Two, empty: Empty;
        declare const wrong: { body: Two }, only: { body: One };
        declare const itemsRequest: api.SaveSelectedInput;
        const selected: api.Selected = { n: 42, x: 4n };
        const tested: api.Tested = { n: 42 };
        items.saveSelected({ body: itemsRequest.body });
        items.saveSelected({ body: selected });
        items.saveTested({ body: tested });
        items.saveTested({ body: { /*TS2322*/n/*end*/: "no" } });
        items.saveNested({ body: { inner: { n: 42 } } });
        items.saveConverted({ body: { n: 42n } });
        const valid: api.Empty = empty;
        const negative: api.Negative = one;
        const predicate: api.Predicate = one;
        const scalar: api.Either = 42;
        const /*TS2322*/uncovered/*end*/: api.Empty = one;
        const /*TS2322*/invalid/*end*/: api.Negative = two;
        const /*TS2322*/failed/*end*/: api.Predicate = two;
        const /*TS2322*/named/*end*/: api.Either = two;
        items.saveEmpty({ body: {} });
        items.saveEmpty(/*TS2345*/only/*end*/);
        items.saveNegative(only);
        items.saveNegative(/*TS2345*/wrong/*end*/);
        items.savePredicate(only);
        items.savePredicate(/*TS2345*/wrong/*end*/);
        items.saveEither({ body: [1] });
        items.saveEither(/*TS2345*/wrong/*end*/);
        items.savePresent({ body: { y: "ok", x: 1 } });
        items.savePresent({ body: {} });
        items.savePresent(/*TS2345*/only/*end*/);
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("requires the active dependency even when all fields are optional", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const items: api.Client["items"];
        interface One { x: 1 }
        interface Both extends One { y: true }
        interface Wrong { x: 2; y: true }
        declare const both: Both, one: One, wrong: Wrong;
        declare const invalid: { body: Wrong }, alone: { body: One };
        const valid: api.Dependent = both;
        const /*TS2322*/uncovered/*end*/: api.Uncovered = both;
        const scalar: api.Optional = false;
        const /*TS2322*/missing/*end*/: api.Dependent = one;
        const /*TS2322*/bad/*end*/: api.Dependent = wrong;
        const /*TS2322*/invalidObject/*end*/: api.Optional = wrong;
        items.saveDependent({ body: { y: true } });
        items.saveDependent({ body: {} });
        items.saveDependent({ body: both });
        items.saveTogether({ body: both });
        items.saveTogether(/*TS2345*/alone/*end*/);
        items.saveUncovered({ body: {} });
        items.saveUncovered({ /*TS2322*/body/*end*/: both });
        items.saveEvaluated({ body: { y: "ok", x: 1 } });
        items.saveDependent(/*TS2345*/alone/*end*/);
        items.saveDependent(/*TS2345*/invalid/*end*/);
        items.saveOptional(/*TS2345*/invalid/*end*/);
      `
    );

    expect(issues).toStrictEqual([]);
  });
});
