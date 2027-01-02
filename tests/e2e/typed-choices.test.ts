import { describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, fetchModes, generateForMode, pets } from "../support.ts";

const name = { type: "string" };
const count = { type: "integer" };
const counted = { required: ["count"], properties: { count } };
const alternatives = [{ required: ["name"], properties: { name } }, counted];

const branch = (key: "then" | "else", properties: Raw) => ({
  [key]: { properties },
});

const open = {
  type: "object",
  properties: { name, label: name },
  additionalProperties: true,
};

const declared = {
  type: "object",
  properties: {
    name,
    count,
    total: { type: ["integer", "null"] },
    tags: { type: "array", items: name },
  },
  oneOf: [{ required: ["name"] }, { required: ["count"] }],
};

function save(operationId: string, model: string, required = true) {
  return {
    post: {
      operationId,
      tags: ["items"],
      requestBody: {
        required,
        content: {
          "application/json": {
            schema: { $ref: `#/components/schemas/${model}` },
          },
        },
      },
      responses: { 204: { description: "Saved" } },
    },
  };
}

const source = doc({
  openapi: "3.1.2",
  info: { title: "Typed alternatives", version: "1" },
  paths: {
    "/single": save("single", "Single"),
    "/both": save("both", "Both"),
    "/tagged": save("tagged", "Tagged"),
    "/extra": save("extra", "Extra"),
    "/counts": save("counts", "Counts"),
    "/pair": save("pair", "Pair"),
    "/declared": save("declared", "Declared"),
    "/closed": save("closed", "Closed"),
    "/implicit": save("implicit", "Implicit"),
  },
  components: {
    schemas: {
      Single: { ...open, oneOf: alternatives },
      Declared: { ...declared, additionalProperties: true },
      Closed: { ...declared, additionalProperties: false },
      Implicit: declared,
      Both: { ...open, anyOf: alternatives },
      Counts: { type: "object", additionalProperties: count },
      Pair: {
        ...open,
        anyOf: [
          { required: ["name"] },
          { required: ["count", "total"], properties: { count, total: count } },
        ],
      },
      Tag: { enum: ["one", "two"] },
      Tagged: {
        ...open,
        properties: { label: { $ref: "#/components/schemas/Tag" } },
        oneOf: alternatives,
      },
      Extra: {
        ...open,
        oneOf: [{ required: ["extra"] }, counted],
      },
    },
  },
});

describe.each(fetchModes)("Unevaluated object properties (%s)", (mode) => {
  it("keeps nested dictionaries usable when a field and its index share the fallback", async () => {
    let schema: Raw = count;
    let entry = "api.Nested";

    for (let level = 0; level < 24; level += 1) {
      schema = {
        required: ["n"],
        allOf: [{ minimum: 1 }],
        unevaluatedProperties: schema,
      };
      entry = `Field<${entry}>`;
    }

    const dictionaries = doc({
      openapi: "3.1.2",
      components: { schemas: { Nested: schema } },
      paths: {},
    });

    const issues = await consumerDiagnostics(
      await generateForMode(dictionaries, mode),
      `
        type Field<T> = T extends { n: infer Value } ? Value : never;
        type Leaf = ${entry};
        const valid: Leaf = 1;
        const /*TS2322*/invalid/*end*/: Leaf = "x";
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("uses the fallback for every key when branches only test presence or non-objects", async () => {
    const remaining = { unevaluatedProperties: count };
    const prefix = { prefixItems: [name] };
    const presence = [{ required: ["n"] }, { required: ["x"] }];
    const allOf = [{ $ref: "#/components/schemas/Guard" }];
    const anyOf = [prefix, { prefixItems: [count] }];

    const choices = doc({
      openapi: "3.1.2",
      paths: {
        "/some": save("some", "Some"),
        "/all": save("all", "All"),
        "/one": save("one", "One"),
        "/mixed": save("mixed", "Mixed"),
      },
      components: {
        schemas: {
          Guard: { minimum: 1 },
          All: { ...remaining, allOf },
          Some: { ...remaining, anyOf },
          One: { type: "object", ...remaining, anyOf: presence },
          Mixed: { ...remaining, anyOf: presence },
          Wide: {
            anyOf,
            unevaluatedProperties: { ...count, format: "int64" },
          },
          Open: { ...remaining, allOf: [{ additionalProperties: true }] },
          Inner: { ...remaining, allOf: [{ unevaluatedProperties: name }] },
          Present: {
            type: "object",
            ...remaining,
            allOf: [{ required: ["x"] }],
          },
          Conditional: {
            type: "object",
            ...remaining,
            if: { type: "string" },
            else: { required: ["x"] },
          },
        },
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(choices, mode),
      `
        declare const items: api.Client["items"];
        const bad = { x: "a" };
        const data = { x: 1, y: 2 };
        const all: api.All = false;
        const some: api.Some = ["a"];
        const valid: api.All & api.Some & api.One = data;
        const big: api.Wide = { id: 2n };
        const open: api.Open & api.Inner = bad;
        const /*TS2322*/wrong/*end*/: api.All = bad;
        const /*TS2322*/extra/*end*/: api.Some = bad;
        const /*TS2322*/required/*end*/: api.One = bad;
        const /*TS2322*/missing/*end*/: api.One = {};
        const /*TS2322*/ordinary/*end*/: api.Wide = data;
        declare const one: api.One;
        const selected: number | undefined = one.x;
        interface Row { x: number }
        declare const row: Row;
        const requiredRow: api.Present & api.Conditional = row;
        const /*TS2322*/present/*end*/: api.Present = bad;
        const /*TS2322*/conditional/*end*/: api.Conditional = bad;
        items.one({ body: row });
        items.some({ body: [1] });
        items.mixed({ body: ["a"] });
        items.all({ body: null });
        items.all({ /*TS2322*/body/*end*/: bad });
        items.some({ /*TS2322*/body/*end*/: bad });
        items.one({ /*TS2322*/body/*end*/: bad });
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks extra request values without constraining evaluated fields", async () => {
    const remaining = { type: "object", unevaluatedProperties: count };
    const label = { properties: { label: name } };

    const choices = doc({
      openapi: "3.1.2",
      paths: {
        "/label": save("label", "Labelled"),
        "/value": save("value", "Value"),
        "/branch": save("branch", "Branch"),
      },
      components: {
        schemas: {
          Name: label,
          Guard: { minimum: 1 },
          Value: {
            ...label,
            allOf: [{ $ref: "#/components/schemas/Guard" }],
            unevaluatedProperties: count,
          },
          Labelled: {
            ...remaining,
            allOf: [{ $ref: "#/components/schemas/Name" }],
          },
          Branch: {
            ...remaining,
            anyOf: [label, { patternProperties: { "^tag": name } }],
          },
        },
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(choices, mode),
      `
        declare const items: api.Client["items"];
        interface Named { label: string; n: number }
        declare const row: Named;
        const named: api.Labelled = row;
        items.label({ body: row });
        items.value({ body: false });
        items.value({ body: null });
        function forward<T extends api.Labelled>(body: T) { items.label({ body }); }
        function bad<T extends { label: string; x: string }>(body: T) {
          items.label(/*TS2345*/{ body }/*end*/);
        }
        items.branch({ body: { label: "a", tag0: "b", x: 1 } });
        const wrong = { body: { label: "a", x: "bad" } };
        items.label(/*TS2345*/wrong/*end*/);
        items.branch(/*TS2345*/wrong/*end*/);
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("keeps non-objects when no branch can evaluate a property", async () => {
    const closed = { unevaluatedProperties: false };
    const arms = [{ $ref: "#/components/schemas/Rows" }, { minimum: 1 }];

    const choices = doc({
      openapi: "3.1.2",
      paths: {
        "/some": save("some", "Some"),
        "/all": save("all", "All"),
      },
      components: {
        schemas: {
          Rows: { prefixItems: [count] },
          All: { ...closed, allOf: arms },
          Some: { ...closed, anyOf: arms },
        },
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(choices, mode),
      `
        declare const items: api.Client["items"];
        interface Empty {}
        declare const empty: Empty;
        const extra = { n: 0 };
        const all: api.All = [2];
        const some: api.Some = {};
        const /*TS2322*/badAll/*end*/: api.All = extra;
        const /*TS2322*/badSome/*end*/: api.Some = extra;
        items.some({ body: empty });
        items.all({ body: empty });
        items.some({ body: false });
        items.all({ body: [1] });
        items.some({ /*TS2322*/body/*end*/: extra });
        items.all({ /*TS2322*/body/*end*/: extra });
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks unevaluated keys across successful alternatives", async () => {
    const left = { properties: { n: count } };
    const right = { properties: { y: name } };
    const closed = { unevaluatedProperties: false };
    const anyOf = [{ $ref: "#/components/schemas/Left" }, right];
    const item = { type: "object", ...closed, anyOf };

    const choices = doc({
      openapi: "3.1.2",
      paths: {
        "/item": save("item", "Item"),
        "/alias": save("alias", "Alias"),
        "/mixed": save("mixed", "Mixed"),
        "/outer": save("outer", "Outer"),
        "/one": save("one", "One"),
        "/open": save("open", "Open"),
        "/nested": save("nested", "Nested"),
        "/identifier": save("identifier", "Identifier"),
      },
      components: {
        schemas: {
          Left: left,
          Item: item,
          Alias: {
            $ref: "#/components/schemas/Item",
            description: "The referenced schema closes its own keys.",
            properties: { extra: true },
          },
          Mixed: { ...closed, anyOf: [left, right] },
          Exclusive: { ...closed, oneOf: [left, right] },
          Outer: {
            ...closed,
            type: "object",
            properties: { label: name },
            allOf: [{ anyOf }],
          },
          One: { ...closed, type: "object", oneOf: alternatives },
          Open: {
            ...closed,
            anyOf: [{ ...left, additionalProperties: true }, right],
          },
          Nested: {
            ...closed,
            anyOf: [
              { ...left, additionalProperties: false },
              { ...right, ...closed },
              { properties: { unit: name } },
            ],
          },
          Identifier: {
            ...item,
            anyOf: [
              { properties: { id: { ...count, format: "int64" } } },
              { properties: { toJSON: name } },
            ],
          },
        },
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(choices, mode),
      `
        declare const items: api.Client["items"];
        interface Both { n: number; y: string }
        declare const both: Both, saved: { body: Both };
        declare const omitted: Both & { extra?: never };
        const ambiguous = { body: { count: 2, name: "tea" } };
        const extra = { body: { n: 1, x: 2 } };
        const model: api.Item = both;
        const invalid: api.Item = { n: 1, /*TS2353*/x/*end*/: 2 };
        const /*TS2322*/invalidValue/*end*/: api.Mixed = { n: "oops", y: "ok" };
        const /*TS2322*/ambiguousValue/*end*/: api.Exclusive = both;
        items.item({ body: both });
        items.item({ body: omitted });
        items.item({ body: { n: 1, y: "ok" } });
        items.item({ body: { n: 1, /*TS2322*/x/*end*/: 2 } });
        items.item(/*TS2345*/extra/*end*/);
        items.alias(saved);
        items.alias(/*TS2345*/extra/*end*/);
        const sibling = { body: { n: 1, extra: true } };
        items.alias(/*TS2345*/sibling/*end*/);
        items.mixed(saved);
        items.mixed({ body: null });
        items.mixed({ body: [1] });
        items.mixed({ body: "ok" });
        items.mixed(/*TS2345*/extra/*end*/);
        items.outer({ body: { n: 1, y: "ok", label: "both" } });
        items.outer(/*TS2345*/extra/*end*/);
        items.one({ body: { count: 1 } });
        items.one(/*TS2345*/ambiguous/*end*/);
        items.one({ body: { count: 1, /*TS2322*/x/*end*/: 2 } });
        items.open(extra);
        items.nested({ body: { n: 1 } });
        items.nested({ body: { y: "ok" } });
        items.nested({ body: { unit: "kg" } });
        items.nested(/*TS2345*/extra/*end*/);
        items.identifier({ body: { id: 1n, toJSON: "ok" } });
        items.identifier({ body: { id: 1n, /*TS2322*/x/*end*/: 1 } });
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks names against patterns from any successful branch", async () => {
    const patterns = { patternProperties: { "^n": count, e$: name } };
    const labelled = { properties: { label: name } };
    const closed = { type: "object", unevaluatedProperties: false };

    const choices = doc({
      openapi: "3.1.2",
      paths: {
        "/choice": save("choice", "Choice"),
        "/parent": save("parent", "Parent"),
        "/open": save("open", "Open"),
      },
      components: {
        schemas: {
          Choice: { ...closed, anyOf: [patterns, labelled] },
          Parent: {
            ...closed,
            ...patterns,
            anyOf: [labelled, { properties: { unit: name } }],
          },
          Open: {
            ...closed,
            anyOf: [labelled, { patternProperties: { "[a-z]+": true } }],
          },
        },
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(choices, mode),
      `
        declare const items: api.Client["items"];
        interface Row { n1: number; size: string; label: string }
        declare const row: Row;
        const extra = { body: { ...row, x: true } };
        items.choice({ body: row });
        items.choice({ body: { n1: 1, size: "s", label: "ok" } });
        items.parent({ body: row });
        items.choice(/*TS2345*/extra/*end*/);
        items.parent(/*TS2345*/extra/*end*/);
        items.open(extra);
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("includes guard and dependency annotations but excludes negated keys", async () => {
    const choices = doc({
      openapi: "3.1.2",
      paths: { "/guard": save("guard", "Guard") },
      components: {
        schemas: {
          Guard: {
            type: "object",
            if: { properties: { name }, required: ["name"] },
            ...branch("then", { count }),
            ...branch("else", { label: name }),
            dependentSchemas: { name: { properties: { unit: name } } },
            not: {
              properties: { extra: { const: true } },
              required: ["extra"],
            },
            unevaluatedProperties: false,
          },
        },
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(choices, mode),
      `
        declare const items: api.Client["items"];
        interface Row { name: string; count: number; unit: string }
        declare const row: Row;
        const extra = { ...row, extra: false };
        const mixed = { ...row, label: "other" };
        items.guard({ body: row });
        items.guard({ body: { label: "ok" } });
        items.guard({ /*TS2322*/body/*end*/: extra });
        items.guard({ /*TS2322*/body/*end*/: mixed });
      `
    );

    expect(issues).toStrictEqual([]);
  });
});

describe.each(fetchModes)("Open object alternatives (%s)", (mode) => {
  it("excludes unevaluated keys tested only by required", async () => {
    const required = [{ required: ["name"] }, { required: ["extra"] }];

    const parent = {
      type: "object",
      properties: { name, label: name },
      patternProperties: {},
      unevaluatedProperties: false,
    };

    const choices = doc({
      openapi: "3.1.2",
      paths: {
        "/one": save("one", "One"),
        "/some": save("some", "Some"),
        "/open": save("open", "Open"),
        "/joined": save("joined", "Joined"),
      },
      components: {
        schemas: {
          One: { ...parent, oneOf: required },
          Some: { ...parent, anyOf: required },
          Open: { ...parent, oneOf: required, additionalProperties: true },
          Joined: {
            type: "object",
            allOf: [
              { properties: parent.properties },
              { oneOf: [{ required: ["name"] }, { required: ["label"] }] },
            ],
            unevaluatedProperties: false,
          },
        },
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(choices, mode),
      `
      declare const items: api.Client["items"];
      interface Named { name: string; label: string }
      interface Extra { extra: number }
      declare const named: Named, saved: { body: Named };
      declare const extra: Extra, request: { body: Extra };
      declare const typed: api.OneInput;
      const model: api.One = named;
      const surplus = { body: { name: "tea", other: true } };
      items.one({ body: named });
      items.some(saved);
      items.one(typed);
      items.one({ /*TS2322*/body/*end*/: extra });
      items.some(/*TS2345*/request/*end*/);
      items.one(/*TS2345*/surplus/*end*/);
      items.one({ body: { name: "tea", /*TS2322*/other/*end*/: true } });
      items.some({ body: { name: "tea", /*TS2322*/extra/*end*/: 1 } });
      items.open({ body: extra });
      items.open(request);
      items.open(surplus);
      items.joined({ body: { name: "tea" } });
      items.joined(/*TS2345*/saved/*end*/);
      function forward<T extends api.One>(body: T) { return items.one({ body }); }
      function relay<T extends api.SomeInput>(input: T) { return items.some(input); }
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("accepts an interface when a closed alternative forbids its required key", async () => {
    const named = { required: ["name"] };
    const onlyCount = { ...counted, additionalProperties: false };
    const parent = { type: "object", properties: { name, count } };

    const choices = doc({
      openapi: "3.1.2",
      paths: {
        "/closed": save("closed", "Closed"),
        "/implicit": save("implicit", "Implicit"),
        "/overlap": save("overlap", "Overlap"),
      },
      components: {
        schemas: {
          OnlyCount: onlyCount,
          Closed: {
            ...parent,
            additionalProperties: false,
            oneOf: [named, onlyCount],
          },
          Implicit: {
            ...parent,
            oneOf: [{ $ref: "#/components/schemas/OnlyCount" }, named],
          },
          ImpossibleName: {
            ...parent,
            additionalProperties: false,
            oneOf: [{ required: ["name", "extra"] }, onlyCount],
          },
          Overlap: {
            ...parent,
            additionalProperties: false,
            oneOf: [
              named,
              { required: ["count"], dependentRequired: { count: ["name"] } },
            ],
          },
        },
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(choices, mode),
      `
      declare const items: api.Client["items"];
      interface Row { name: "tea"; count: 1 }
      declare const body: Row, saved: { body: Row };
      const closed: api.Closed = body;
      const implicit: api.Implicit = body;
      const extra: api.Implicit = { name: "tea", more: true };
      const forbidden = { name: "tea", extra: 1 };
      const /*TS2322*/wrong/*end*/: api.ImpossibleName = forbidden;
      const surplus: api.Closed = { name: "tea", /*TS2353*/more/*end*/: true };
      items.closed({ body });
      items.closed(saved);
      items.implicit({ body });
      items.implicit(saved);
      items.closed({ body: { count: 1 } });
      items.implicit({ body: { name: "tea", extra: true } });
      items.closed({ body: { name: "tea", /*TS2322*/extra/*end*/: true } });
      items.closed({ /*TS2322*/body/*end*/: { name: "tea", count: 1.5 } });
      items.implicit({ /*TS2322*/body/*end*/: { name: "tea", count: 1.5 } });
      items.overlap({ /*TS2322*/body/*end*/ });
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks each integer when another key is omitted", async () => {
    const properties = { first: count, second: count, label: name };

    const oneOf = Object.keys(properties).map((field) => ({
      required: [field],
    }));

    const numbers = {
      type: "object",
      properties,
      additionalProperties: false,
      oneOf,
    };

    const choices = doc({
      openapi: "3.1.2",
      info: { title: "Omitted fields", version: "1" },
      paths: { "/pick": save("pick", "Numbers") },
      components: { schemas: { Numbers: numbers } },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(choices, mode),
      `
      declare const items: api.Client["items"];
      const bad = { first: 0.5, second: undefined } as const;
      items.pick({body: { first: 1, second: undefined }});
      items.pick({/*TS2322*/body/*end*/: bad});
      items.pick({/*TS2322*/body/*end*/: {first:undefined,second:1.5}});
      items.pick({/*TS2322*/body/*end*/: {first:1,second:1.5}});
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("requires a defined member when selecting a non-scalar field", async () => {
    const properties = {
      count,
      name,
      flags: { type: "array", items: name },
      id: { $ref: "#/components/schemas/Tag" },
      active: { type: "boolean" },
      note: { type: ["string", "null"] },
      code: { enum: ["yes", "no"] },
      point: { type: "object", required: ["x"], properties: { x: count } },
    };

    const required = Object.keys(properties).map((field) => ({
      required: [field],
    }));

    const common = { type: "object", properties, additionalProperties: false };

    const choices = doc({
      openapi: "3.1.2",
      info: { title: "Structured choices", version: "1" },
      paths: {
        "/pick": save("pick", "Pick"),
        "/accept": save("accept", "Accept"),
      },
      components: {
        schemas: {
          Tag: { enum: ["first", "last"] },
          Pick: { ...common, oneOf: required },
          Accept: { ...common, anyOf: required },
        },
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(choices, mode),
      `
      declare const items: api.Client["items"];
      declare const id:api.Tag;
      const iterable = { id, *[Symbol.iterator](){ yield 1; } };
      const array = Object.assign([], { id });
      items.pick({body:iterable});
      items.pick({/*TS2322*/body/*end*/:array});
      items.pick({body:{id,flags:undefined}});
      items.pick({body:{note:null}});
      items.accept({body:{point:{x:1},flags:["go"]}});
      items.pick({/*TS2322*/body/*end*/:{id:undefined}});
      items.pick({/*TS2322*/body/*end*/:{code:undefined}});
      items.pick({/*TS2322*/body/*end*/:{point:undefined}});
      items.pick({/*TS2322*/body/*end*/:{flags:undefined}});
      items.pick({/*TS2322*/body/*end*/:{note:undefined}});
      items.accept({/*TS2322*/body/*end*/:{flags:undefined, point:undefined}});
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks the parent's integer fields independently of the selected branch", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      declare const items: api.Client["items"];
      interface Count { count: 1.5; tags: string[] }
      declare const count: Count, saved: { body: Count };
      declare const branded: number & { readonly unit: unique symbol };
      enum Quantity { One = 1, Half = 0.5 }
      items.declared({ /*TS2322*/body/*end*/: count });
      items.closed(/*TS2345*/saved/*end*/);
      items.declared({ /*TS2322*/body/*end*/: { name: "x", total: 1e-7 } });
      items.closed({ /*TS2322*/body/*end*/: { count: 1.5 } });
      items.implicit({ /*TS2322*/body/*end*/: { count: 1.5 } });
      items.implicit({ /*TS2322*/body/*end*/: { count: Quantity.Half } });
      items.implicit({ body: { count: Quantity.One } });
      items.declared({ body: { count: branded, total: null, price: 1.5 } });
      items.closed({ body: { name: "x", total: 1.234e21 } });
      function value<T extends number>(count: T) { return items.declared({ body: { count } }); }
      function relay<T extends api.DeclaredInput>(request: T) { return items.declared(request); }
      function forward<T extends api.Declared>(body: T) { return items.declared({ body }); }
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks competing property values on inline and stored requests", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      declare const items: api.Client["items"];
      interface Named { name: string; count: string }
      interface Count { count: 1 }
      interface Overlap extends Count { name: string }
      declare const named: Named, saved: { body: Count }, overlap: { body: Overlap };
      declare const dynamic: number, extra: unknown;
      declare const branded: number & { readonly unit: unique symbol };
      declare const either: { body: Named } | { body: Overlap };
      enum Amount { Full = 1, Half = 0.5 }
      items.single({ body: named });
      items.single(saved);
      items.single({ body: { name: "x", count: "one" } });
      items.single({ body: { name: "x", count: 1.5 } });
      items.single({ body: { name: "x", count: dynamic } });
      items.single({ body: { name: "x", count: extra } });
      items.single({ body: { count: branded } });
      items.counts({ body: { total: 1.234e21, estimate: branded } });
      items.counts({ /*TS2322*/body/*end*/: { total: Amount.Half } });
      items.single({ body: { name: "x", count: Amount.Half } });
      items.tagged({ body: { label: "one", name: "x", count: "extra" } });
      items.tagged({ /*TS2322*/body/*end*/: { label: "one", name: "x", count: 1 } });
      items.tagged({ body: { /*TS2322*/label/*end*/: "other", name: "x" } });
      items.extra({ body: { extra, count: 1 } });
      items.extra({ body: { extra: undefined, count: 1 } });
      items.extra({ /*TS2322*/body/*end*/: { extra: null, count: 1 } });
      items.extra({ /*TS2322*/body/*end*/: { extra: undefined, count: 1.5 } });
      items.extra({ /*TS2322*/body/*end*/: { extra: () => 1, count: 1.5 } });
      items.extra({ /*TS2322*/body/*end*/: { extra: { toJSON: () => undefined }, count: 1.5 } });
      items.both(overlap);
      items.both({ body: { name: "x", count: 1 } });
      items.single(/*TS2345*/overlap/*end*/);
      items.single(/*TS2345*/either/*end*/);
      items.single({ /*TS2322*/body/*end*/: { name: "x", count: Amount.Full } });
      items.single({ /*TS2322*/body/*end*/: { count: Amount.Half } });
      items.single({ /*TS2322*/body/*end*/: { name: "x", count: 1 } });
      items.single({ /*TS2322*/body/*end*/: { count: 1.5 } });
      items.both({ /*TS2322*/body/*end*/: { count: 1.5 } });
      items.pair({ body: { count: dynamic, total: 1 } });
      items.pair({ body: { name: "one", count: dynamic, total: 1.5 } });
      items.pair({ /*TS2322*/body/*end*/: { count: dynamic, total: 1.5 } });
      function pair<T extends number>(total: T) { return items.pair({ body: { count: 1, total } }); }
      items.single({ body: { count: 1, /*TS2322*/label/*end*/: 1 } });
      function namedBody<T extends { name: string }>(body: T) { return items.single({ body }); }
      function count<T extends number>(count: T) { return items.single({ body: { count } }); }
      function both<T extends number>(count: T) { return items.single({ body: { name: "x", count } }); }
      function forward<T extends api.Single>(body: T) { return items.single({ body }); }
      function relay<T extends api.SingleInput>(request: T) { return items.single(request); }
    `
    );

    expect(issues).toStrictEqual([]);
  });
});

describe("Properties shared with typed alternatives", () => {
  it("preserves a named enum declared by the parent object", async () => {
    const result = await pets({ source, enumStyle: "enum" });

    const issues = await consumerDiagnostics(
      result,
      `
    declare const items: api.Client["items"];
    interface Named { name: string; label: api.Tag }
    interface Raw { name: string; label: "one" }
    declare const good: Named, raw: Raw;
    items.tagged({ body: good });
    items.tagged({ /*TS2322*/body/*end*/: raw });
    items.tagged({ body: { name: "val", /*TS2322*/label/*end*/: "one" } });
  `
    );

    expect(issues).toStrictEqual([]);
  });
});

const child = {
  type: "object",
  properties: { value: true },
  required: ["value"],
};

function nestedOperation(model: string, kind: string) {
  const schema = { $ref: `#/components/schemas/${model}` };
  const type = kind === "Range" ? "application/*" : "application/json";

  return {
    post: {
      operationId: model + kind,
      tags: ["items"],
      requestBody: {
        required: true,
        content: {
          [type]: { schema },
          ...(kind === "Mixed" && { "text/plain": { schema: name } }),
        },
      },
      responses: { 204: { description: "Saved" } },
    },
  };
}

const nestedSource = doc({
  openapi: "3.1.2",
  info: { title: "Nested", version: "1" },
  paths: Object.fromEntries(
    ["Choice", "Dictionary"].flatMap((model) =>
      ["Json", "Mixed", "Range"].map((kind) => [
        `/${model}${kind}`,
        nestedOperation(model, kind),
      ])
    )
  ),
  components: {
    schemas: {
      Choice: { ...open, properties: { name, child }, oneOf: alternatives },
      Dictionary: {
        type: "object",
        properties: { name, child, total: count },
        additionalProperties: count,
      },
    },
  },
});

describe.each(fetchModes)("Nested JSON properties (%s)", (mode) => {
  it("checks competing keys and pattern values alongside nested JSON", async () => {
    const parent = { type: "object", properties: { label: name, child } };
    const named = { required: ["label"], properties: { label: name } };
    const options = [named, counted];

    const patterned = {
      ...parent,
      patternProperties: { "^count": count },
      additionalProperties: true,
    };

    const required = [{ required: ["label"] }, { required: ["count"] }];

    const choices = doc({
      openapi: "3.1.2",
      paths: {
        "/implicit": save("implicit", "Implicit"),
        "/typed": save("typed", "Typed"),
        "/either": save("either", "Either"),
        "/both": save("both", "Both"),
        "/closed": save("closed", "Closed"),
      },
      components: {
        schemas: {
          Implicit: { ...parent, oneOf: options },
          Typed: { ...patterned, oneOf: options },
          Either: { ...patterned, oneOf: required },
          Both: { ...patterned, anyOf: required },
          Closed: { ...parent, oneOf: options, additionalProperties: false },
        },
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(choices, mode),
      `
      declare const items: api.Client["items"];
      const conflict = { body: { label: "tea", count: 1, child: { value: null } } } as const;
      const omitted = { label: "tea", child: { value: undefined } };
      items.implicit({ body: { label: "tea", count: "invalid" } });
      items.implicit({ body: { label: "tea", count: 1.5 } });
      items.implicit({ body: { count: 1, child: { value: null } } });
      items.implicit(/*TS2345*/conflict/*end*/);
      items.implicit({ /*TS2322*/body/*end*/: { label: "tea", count: 1 } });
      items.implicit({ /*TS2322*/body/*end*/: { count: 1.5 } });
      items.implicit({ /*TS2322*/body/*end*/: omitted });
      declare const typed: api.TypedInput;
      const submit: (input: api.TypedInput) => unknown = items.typed;
      items.typed(typed);
      items.typed({ body: { label: "tea", countOther: 2 } });
      items.typed({ /*TS2322*/body/*end*/: { label: "tea", count: 1 } });
      items.typed({ /*TS2322*/body/*end*/: { label: "tea", count: 1.5 } });
      items.typed({ /*TS2322*/body/*end*/: omitted });
      interface Counted { count: 1; child: { value: null } }
      declare const counted: Counted;
      items.either({ body: counted });
      items.either({ body: { count: 1 } });
      items.either({ /*TS2322*/body/*end*/: { label: "tea", count: 1 } });
      items.either({ /*TS2322*/body/*end*/: { count: 1.5 } });
      items.both(conflict);
      items.both({ /*TS2322*/body/*end*/: { count: 1.5 } });
      items.both({ /*TS2322*/body/*end*/: { label: "tea", countOther: 1.5 } });
      items.both({ /*TS2322*/body/*end*/: omitted });
      items.closed({ body: { label: "tea" } });
      items.closed({ body: { label: "tea", /*TS2322*/count/*end*/: 1 } });
      function named<T extends { label: string }>(body: T) { return items.implicit({ body }); }
      function relay<T extends api.ImplicitInput>(request: T) { return items.implicit(request); }
      function forward<T extends { count: 1 }>(body: T) { return items.typed({ body }); }
      function either<T extends { label: string }>(body: T) { return items.either({ body }); }
      function both<T extends { count: 1 }>(body: T) { return items.both({ body }); }
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks named interfaces with implicit and typed extra keys", async () => {
    const parent = { type: "object", properties: { name, child } };
    const required = [{ required: ["name"] }, { required: ["count"] }];

    const childOrName = [{ required: ["child"] }, { required: ["name"] }];

    const choices = doc({
      openapi: "3.1.2",
      paths: {
        "/one": save("one", "One"),
        "/some": save("some", "Some"),
        "/optional": save("optional", "One", false),
        "/by-child": save("byChild", "ByChild"),
        "/with-child": save("withChild", "WithChild"),
        "/text": save("text", "Text"),
      },
      components: {
        schemas: {
          One: { ...parent, oneOf: required },
          ByChild: { ...parent, oneOf: childOrName },
          WithChild: { ...parent, anyOf: childOrName },
          Some: { ...parent, anyOf: required },
          Text: { ...parent, oneOf: alternatives, additionalProperties: name },
        },
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(choices, mode),
      `
      declare const items: api.Client["items"];
      interface Named { name: string; child: { value: null } }
      interface Extra extends Named { count: string; other: string }
      interface Wrong extends Named { other: { value: 1 } }
      interface Missing extends Named { toJSON(): { name: string; child: {} } }
      interface Project<T> extends Named { toJSON(): T }
      declare const dropped: Project<undefined>, empty: Project<null>, valid: Project<Named>;
      interface Projected { name: string; child: { value: 1; toJSON(): { value: undefined } } }
      interface Only<T> { count: T }
      declare const named: Named, saved: { body: Named }, extra: Extra;
      declare const wrong: Wrong, missing: Missing, projected: Projected;
      declare const count: Only<null>, omitted: Only<{ toJSON(): undefined }>;
      const row = { name: "tea", child: { value: 1 } };
      const good = { ...row, toJSON() { return row; } };
      const bad = { ...row, toJSON() { return { name: "tea", child: {} }; } };
      const absent = { ...row, toJSON() { return undefined; } };
      const stored = { body: bad };
      const nested = { name: "tea", child: { value: 1, toJSON() { return {}; } } };
      items.one({ body: good });
      items.one({ body: { ...row, toJSON: { data: "ok" } } });
      function project<T extends typeof row & { toJSON(): Named }>(body: T) {
        return items.one({ body });
      }
      items.one({ /*TS2322*/body/*end*/: bad });
      items.some(/*TS2345*/stored/*end*/);
      items.some({ /*TS2322*/body/*end*/: nested });
      const droppedChild = { child: { value: 1, toJSON() { return undefined; } } };
      const savedChild = { body: droppedChild };
      items.byChild({ /*TS2322*/body/*end*/: droppedChild });
      items.byChild(/*TS2345*/savedChild/*end*/);
      items.byChild({ body: { name: "tea" } });
      items.withChild({ /*TS2322*/body/*end*/: droppedChild });
      items.withChild({ body: { name: "tea", ...droppedChild } });
      function omit<T extends typeof droppedChild & { name: string }>(body: T) {
        return items.withChild({ body });
      }
      items.byChild({ body: { child: { value: 1, toJSON() { return { value: null }; } } } });
      items.byChild({ body: { child: { value: 1, toJSON: "metadata" } } });
      items.one({ body: { ...droppedChild, name: "tea" } });
      items.one({ body: { ...row, toJSON: undefined } });
      items.optional();
      items.optional({ body: good });
      items.optional({ /*TS2322*/body/*end*/: absent });
      items.one({ body: named });
      items.one({ body: valid });
      items.one({ /*TS2322*/body/*end*/: dropped });
      items.some({ /*TS2322*/body/*end*/: empty });
      items.one(saved);
      items.one({ body: count });
      items.one({ /*TS2322*/body/*end*/: extra });
      items.one({ /*TS2322*/body/*end*/: omitted });
      items.one({ /*TS2322*/body/*end*/: projected });
      items.one({ /*TS2322*/body/*end*/: missing });
      items.some({ body: extra });
      items.some(saved);
      items.some({ /*TS2322*/body/*end*/: omitted });
      items.some({ /*TS2322*/body/*end*/: projected });
      items.some({ /*TS2322*/body/*end*/: missing });
      items.text({ body: named });
      items.text(saved);
      items.text({ body: extra });
      items.text({ body: { name: "tea", count: "large", other: "tag" } });
      items.text({ /*TS2322*/body/*end*/: wrong });
      items.text({ /*TS2322*/body/*end*/: projected });
      items.text({ /*TS2322*/body/*end*/: missing });
      items.text({ body: { name: "tea", /*TS2322*/count/*end*/: 1 } });
      function one<T extends { count: 1 }>(body: T) { return items.one({ body }); }
      function some<T extends { count: 1 }>(body: T) { return items.some({ body }); }
      function text<T extends { name: string }>(body: T) { return items.text({ body }); }
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks the root and child together for single, mixed and wildcard bodies", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(nestedSource, mode),
      `
      declare const items: api.Client["items"];
      interface Via {name:string; child:{value:number}}
      declare const via: Via;
      const conflict = { body: { name:"foo", count:1, child:{value:"a"} } } as const;
      const omitted = { body: { count:1, child:{value:undefined} } } as const;
      const fraction = { body: { count:0.5, child:{value:"a"} } } as const;
      const contentType = "application/json";
      ${["Json", "Mixed", "Range"]
        .map((kind) => {
          const type = kind === "Json" ? "" : "contentType, ";

          return `
          items.choice${kind}({${type}body:via});
          items.dictionary${kind}({${type}body:via});
          items.choice${kind}({${type}body:{name:"foo",count:0.5,child:{value:0}}});
          items.choice${kind}({${type}body:{count:1,child:{value:0}}});
          items.dictionary${kind}({${type}body:{name:"foo",count:1,child:{value:0}}});
          items.choice${kind}({${type}/*TS2322*/body/*end*/:{name:"foo",count:1,child:{value:0}}});
          items.choice${kind}({${type}/*TS2322*/body/*end*/:{count:1.5}});
          items.dictionary${kind}({${type}/*TS2322*/body/*end*/:{count:0.5}});
          items.choice${kind}({${type}/*TS2322*/body/*end*/:omitted.body});
          items.dictionary${kind}({${type}/*TS2322*/body/*end*/:omitted.body});
        `;
        })
        .join("\n")}
      function generic<T extends { name:string }>(body:T) { return items.choiceJson({ body }); }
      items.choiceJson(/*TS2345*/conflict/*end*/);
      items.dictionaryJson(/*TS2345*/fraction/*end*/);
      items.choiceMixed({contentType:"text/plain",body:"ok"});
    `
    );

    expect(issues).toStrictEqual([]);
  });
});

describe.each(fetchModes)("Declared scalar choices (%s)", (mode) => {
  it("checks the selected field after omitting undefined alternatives", async () => {
    const names = Array.from({ length: 12 }, (_, index) => `p${index}`);
    const required = names.map((key) => ({ required: [key] }));

    const common = {
      type: "object",
      properties: {
        ...Object.fromEntries(names.map((key) => [key, name])),
        p0: { type: "integer", format: "int64" },
        p1: count,
      },
      additionalProperties: false,
    };

    const choices = doc({
      openapi: "3.1.2",
      info: { title: "Scalar choices", version: "1" },
      paths: {
        "/single": save("single", "Single"),
        "/both": save("both", "Both"),
        "/optional": save("optional", "Single", false),
      },
      components: {
        schemas: {
          Single: { ...common, oneOf: required },
          Both: { ...common, anyOf: required },
        },
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(choices, mode),
      `
      declare const items: api.Client["items"];
      const last = { p11: "last", p1: undefined };
      const two = { p0: 1n, p11: "last" };
      declare const stored: { body: typeof last } | { body: { p1: 2 } };
      declare const conflict: { body: typeof last } | { body: typeof two };
      declare const extra: { body: typeof last & { extra: true } };
      const callable = Object.assign(() => 0, { p1: 1 });
      declare const construct: { new(): object; p1: 1 };
      declare const hidden: { body: { p1: number } } | { body: typeof callable };
      declare const symbolic: { p1: 1; [Symbol.hasInstance]: 7 };
      items.optional();
      items.optional({});
      items.optional({ body: { p1: 2 } });
      items.optional({ body: last });
      items.optional({ /*TS2322*/body/*end*/: two });
      items.optional({ /*TS2322*/body/*end*/: { p1: 1.5 } });
      items.single({ body: symbolic });
      items.single({ /*TS2322*/body/*end*/: construct });
      items.single(/*TS2345*/hidden/*end*/);
      items.single({ body: { p0: 9007199254740993n } });
      items.single({ body: { p1: 2 } });
      items.single({ body: last });
      items.single(stored);
      items.both({ body: last });
      items.both({ body: two });
      items.single(/*TS2345*/conflict/*end*/);
      items.single(/*TS2345*/extra/*end*/);
      items.single({ /*TS2322*/body/*end*/: callable });
      items.single({ /*TS2322*/body/*end*/: two });
      items.single({ /*TS2322*/body/*end*/: { p1: 1.5 } });
      items.single({ /*TS2322*/body/*end*/: { p1: 1.5, p0: undefined } });
      items.both({ /*TS2322*/body/*end*/: { p0: 1n, p1: 1.5 } });
      items.both({ /*TS2322*/body/*end*/: {} });
      items.single({ /*TS2375*/body/*end*/: { p0: undefined } });
      items.single({ /*TS2375*/body/*end*/: { p11: undefined } });
      items.single({ body: { p1: 2, /*TS2322*/extra/*end*/: true } });
      function value<N extends number>(p1: N) { return items.single({ body: { p1 } }); }
      function forward<T extends api.Single>(body: T) { return items.single({ body }); }
      function relay<T extends api.SingleInput>(request: T) { return items.single(request); }
    `
    );

    expect(issues).toStrictEqual([]);
  });
});

describe.each(fetchModes)("Wide property choices (%s)", (mode) => {
  it("checks integer matches on both sides of a 257-way choice", async () => {
    const oneOf = Array.from({ length: 257 }, (_, index) => {
      const key = `p${index}`;

      return { required: [key], properties: { [key]: count } };
    });

    const wideSource = doc({
      openapi: "3.1.2",
      info: { title: "Wide", version: "1" },
      paths: { "/wide": save("wide", "Wide") },
      components: { schemas: { Wide: { ...open, oneOf } } },
    });

    const result = await generateForMode(wideSource, mode);

    const issues = await consumerDiagnostics(
      result,
      `
      declare const items: api.Client["items"];
      interface First { p0: 1; p256: 0.5 }
      declare const first: First;
      items.wide({ body: first });
      items.wide({ body: { p256: 1, p0: 1.5 } });
      items.wide({ /*TS2322*/body/*end*/: { p0: 1, p256: 2 } });
      items.wide({ /*TS2322*/body/*end*/: { p256: 0.5 } });
    `
    );

    expect(issues).toStrictEqual([]);
  });
});
