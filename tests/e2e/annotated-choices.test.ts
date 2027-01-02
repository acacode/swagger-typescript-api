import { describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, fetchModes, generateForMode } from "../support.ts";

const text = { type: "string" };
const left = { type: "object", properties: { a: text }, required: ["a"] };
const right = { type: "object", properties: { b: text }, required: ["b"] };
const closed = { type: "object", unevaluatedProperties: false };

const patterned = {
  ...closed,
  patternProperties: { "^x$": { type: "integer" } },
};

const branch = (key: "then" | "else", arm: Raw) => ({ [key]: arm });

const conditional = {
  if: { required: ["a"] },
  ...branch("then", left),
  ...branch("else", right),
};

const literal = { properties: { x: { const: 1 } } };

const choices = [
  {},
  { ...left, properties: { a: text, ...literal.properties } },
  { ...right, properties: { b: text, x: { const: "ok" } } },
];

const schemas = {
  Any: { ...patterned, anyOf: [left, right] },
  One: { ...patterned, oneOf: [left, right] },
  EmptyPattern: { ...closed, patternProperties: {}, oneOf: [left, right] },
  Selected: { ...patterned, ...conditional },
  Shared: { ...patterned, ...conditional, properties: right.properties },
  Dependent: { ...patterned, dependentSchemas: { x: left } },
  SharedDependency: {
    ...patterned,
    properties: right.properties,
    dependentSchemas: { x: left, b: left },
  },
  Free: { ...closed, anyOf: [{}, literal] },
  Required: { ...closed, required: ["x"], anyOf: [{}, literal] },
  Mixed: { unevaluatedProperties: false, anyOf: [{}, literal] },
  Alternatives: { ...closed, anyOf: choices },
  Annotated: { ...patterned, anyOf: choices },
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

const fields = (keys: string[]) =>
  Object.fromEntries(keys.map((key) => [key, text]));

const source = doc({
  openapi: "3.1.2",
  paths: Object.fromEntries(
    Object.keys(schemas).map((name) => [`/${name}`, save(name)])
  ),
  components: { schemas },
});

describe.each(fetchModes)("Finite property annotations (%s)", (mode) => {
  it("keeps overlapping dependencies usable across all sets of triggers", async () => {
    const names = ["a", "b", "c", "d"];
    const sets = [""];

    for (const name of names) {
      sets.push(...sets.map((key) => key + name));
    }

    const dependentSchemas = Object.fromEntries(
      names.map((name) => [
        `on${name}`,
        {
          type: "object",
          required: [name],
          properties: fields(sets.filter((key) => key.includes(name))),
        },
      ])
    );

    const group = {
      ...closed,
      properties: fields(names.map((name) => `on${name}`)),
      dependentSchemas,
    };

    const spec = doc({
      openapi: "3.1.2",
      paths: {},
      components: { schemas: { Group: group } },
    });

    const groups = sets.map((active) => {
      const value: Record<string, string> = {};

      for (const name of active) {
        value[`on${name}`] = "on";
        value[name] = "ok";
      }

      return value;
    });

    const issues = await consumerDiagnostics(
      await generateForMode(spec, mode),
      `
        const combinations: api.Group[] = ${JSON.stringify(groups)};
        const valid: api.Group = { ona: "on", a: "ok", ab: "both" };
        const shared: api.Group = { onb: "on", ond: "on", b: "ok", d: "ok", bd: "both" };
        const /*TS2322*/missingA/*end*/: api.Group = { ona: "on" };
        const /*TS2322*/missingB/*end*/: api.Group = { onb: "on", ond: "on", d: "ok", bd: "both" };
        const /*TS2322*/missingC/*end*/: api.Group = { onc: "on", bc: "both" };
        const /*TS2322*/missingD/*end*/: api.Group = { ond: "on" };
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("requires a successful declaration even when an empty arm matches", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const items: api.Client["items"];
        interface Two { x: 2 }
        declare const two: Two, saved: { body: Two };
        const empty: api.Free = {};
        const one: api.Free = { x: 1 };
        const mixed: api.Mixed = [1];
        const /*TS2322*/bad/*end*/: api.Free = two;
        const /*TS2322*/badMixed/*end*/: api.Mixed = two;
        const wrong = { x: 1, b: "only" } as const;
        const /*TS2322*/unmatched/*end*/: api.Alternatives = wrong;
        items.saveFree({ body: {} });
        items.saveFree({ body: { x: 1 } });
        items.saveFree(/*TS2345*/saved/*end*/);
        items.saveRequired({ body: { x: 1 } });
        items.saveRequired(/*TS2345*/saved/*end*/);
        items.saveMixed({ body: "anything" });
        items.saveMixed({ /*TS2322*/body/*end*/: two });
        items.saveAlternatives({ body: { x: 1, a: "left" } });
        items.saveAlternatives({ body: { x: "ok", b: "right" } });
        items.saveAlternatives({ body: { a: "left", b: "right" } });
        items.saveAlternatives({ /*TS2322*/body/*end*/: wrong });
        items.saveAnnotated(saved);
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("retains values and checks which branches evaluate a submitted field", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const items: api.Client["items"];
        interface Left { a: string }
        interface Both extends Left { b: string }
        interface Wrong extends Left { b: number }
        interface Fraction extends Left { x: 1.5 }
        declare const left: Left, both: Both, wrong: Wrong, fraction: Fraction;
        declare const saved: { body: Left }, overlap: { body: Both }, decimal: { body: Fraction };
        const single: api.One = left;
        const many: api.Any = both;
        const /*TS2322*/extra/*end*/: api.One = both;
        const /*TS2322*/invalid/*end*/: api.Any = wrong;
        const /*TS2322*/inactive/*end*/: api.Dependent = left;
        const /*TS2322*/other/*end*/: api.Selected = both;
        items.saveOne({ body: left });
        items.saveOne(saved);
        items.saveOne(/*TS2345*/overlap/*end*/);
        items.saveEmptyPattern(/*TS2345*/overlap/*end*/);
        items.saveAny(overlap);
        items.saveAny({ /*TS2322*/body/*end*/: wrong });
        items.saveAny({ /*TS2322*/body/*end*/: fraction });
        items.saveOne(/*TS2345*/decimal/*end*/);
        items.saveSelected({ body: left });
        items.saveSelected(/*TS2345*/overlap/*end*/);
        items.saveShared(overlap);
        items.saveDependent({ body: {} });
        items.saveDependent({ body: { a: "valid", x: 1 } });
        items.saveDependent(/*TS2345*/saved/*end*/);
        items.saveDependent(/*TS2345*/decimal/*end*/);
        items.saveSharedDependency(overlap);
        items.saveSharedDependency({ body: { a: "second", x: 1 } });
        items.saveSharedDependency(/*TS2345*/saved/*end*/);
      `
    );

    expect(issues).toStrictEqual([]);
  });
});
