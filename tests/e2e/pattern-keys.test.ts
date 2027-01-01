import { assert, describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { modelSchemas } from "../schema.ts";
import { doc, fetchModes, generateForMode, pets } from "../support.ts";

const text = { type: "string" };
const integer = { type: "integer" };

const fields = {
  type: "object",
  additionalProperties: false,
  properties: { a: text },
  patternProperties: { "^x$": integer, "^x-label$": text },
};

const choice = {
  ...fields,
  anyOf: [{ required: ["a"] }, { required: ["x"] }],
};

describe.each(fetchModes)("Closed pattern keys (%s)", (mode) => {
  it("checks named bodies and stored keys against literal patterns", async () => {
    const source = doc({
      openapi: "3.1.2",
      info: { title: "Patterns", version: "1" },
      components: { schemas: { Choice: choice } },
      paths: {
        "/save": {
          post: {
            operationId: "save",
            tags: ["items"],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Choice" },
                },
              },
            },
            responses: { 204: { description: "Done" } },
          },
        },
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        interface Score { x: number }
        declare const items: api.Client["items"], score: Score;
        const body: api.Choice = score;
        const extra = {body: {x: 1, other: 2}};
        items.save({body});
        items.save({body: score});
        items.save({body: {a: "ok", "x-label": "A"}});
        items.save({body: {/*TS2322*/x/*end*/: "wrong"}});
        items.save(/*TS2345*/extra/*end*/);
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("restricts only closed objects with literal patterns", async () => {
    const schemas = {
      Local: { ...fields, propertyNames: { enum: ["x"] } },
      Inline: { type: "object", properties: { inner: fields } },
      Open: { ...fields, additionalProperties: true },
      Broad: {
        ...fields,
        patternProperties: { "^x$": integer, "^a.b$": text },
      },
      Escaped: { ...fields, patternProperties: { "^x\\.id$": integer } },
      Digits: { ...fields, patternProperties: { "^x\\d$": integer } },
      Overlap: {
        ...fields,
        patternProperties: { "^x/y$": integer, "^x\\/y$": { const: 2 } },
      },
      Combined: { ...fields, properties: { x: { const: 2 } } },
      Hidden: { ...fields, properties: { x: { ...integer, readOnly: true } } },
    };

    const source = doc({
      openapi: "3.1.2",
      info: { title: "Patterns", version: "1" },
      components: { schemas },
      paths: {},
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        const local: api.Local = {x: 1};
        const limited: api.Local = {x: 1, /*TS2322*/a/*end*/: "extra"};
        const valid: api.Inline = {inner: {x: 1}};
        const invalid: api.Inline = {inner: {/*TS2322*/x/*end*/: "wrong"}};
        const open: api.Open = {x: 1, extra: true};
        const broad: api.Broad = {x: 1, axb: "ok"};
        const digits: api.Digits = {x2: 1};
        const exact: api.Escaped = {"x.id": 1};
        const invalidEscape: api.Escaped = {/*TS2322*/"x.id"/*end*/: "wrong"};
        const overlap: api.Overlap = {"x/y": 2};
        const wrong: api.Overlap = {/*TS2322*/"x/y"/*end*/: 1};
        const combined: api.Combined = {x: 2};
        const conflict: api.Combined = {/*TS2322*/x/*end*/: 3};
        const hidden: api.HiddenInput = {/*TS2322*/x/*end*/: 2};
        const shown: api.Hidden = {x: 2};
      `
    );

    expect(issues).toStrictEqual([]);
  });
});

describe.each(fetchModes)("Open pattern keys (%s)", (mode) => {
  it("narrows each literal part of a pattern without losing the string index", async () => {
    const dictionary = {
      type: "object",
      patternProperties: {
        "^item-": integer,
        "-label$": text,
        "-ready-": { type: "boolean" },
      },
    };

    const entries = {
      type: "object",
      properties: {
        left: { type: "object", patternProperties: { "^x-": text } },
        right: { type: "object", patternProperties: { "^y-": text } },
      },
      required: ["left", "right"],
      additionalProperties: integer,
    };

    const source = doc({
      openapi: "3.1.2",
      info: { title: "Patterns", version: "1" },
      paths: {
        "/save": {
          post: {
            operationId: "save",
            tags: ["items"],
            requestBody: {
              required: true,
              content: { "application/json": { schema: entries } },
            },
            responses: { 204: { description: "Done" } },
          },
        },
      },
      components: {
        schemas: {
          Values: dictionary,
          Counts: {
            ...dictionary,
            properties: { "item-pinned": { const: 2 } },
            additionalProperties: false,
          },
          Nested: {
            type: "object",
            patternProperties: { "^item-": integer, "^item-id": text },
          },
          Escaped: {
            type: "object",
            patternProperties: { "^x\\.`\\$\\{\\\\😀": text },
          },
          Entries: entries,
          Alternatives: {
            type: "object",
            anyOf: [
              { patternProperties: { "^x-": integer } },
              { patternProperties: { "^y-": text } },
            ],
          },
          Mixed: {
            type: "object",
            patternProperties: {
              "^item-": integer,
              id$: { ...integer, format: "int64" },
            },
          },
        },
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      const values: api.Values = {"item-a": 1, "a-label": "ok", "a-ready-b": true, extra: null};
      const count: number | undefined = values["item-a"];
      const label: string | undefined = values["a-label"];
      const state: boolean | undefined = values["a-ready-b"];
      const prefix: api.Values = {/*TS2322*/"item-"/*end*/: "wrong"};
      const suffix: api.Values = {/*TS2322*/"x-label"/*end*/: 0};
      const anywhere: api.Values = {/*TS2322*/"-ready-"/*end*/: 0};
      const conflict: api.Values = {/*TS2322*/"item-label"/*end*/: "wrong"};
      const nested: api.Nested = {/*TS2322*/"item-id"/*end*/: 3};
      const typed: api.Counts = {"item-pinned": 2, "a-label": "ok"};
      const pinned: api.Counts = {/*TS2322*/"item-pinned"/*end*/: 3};
      const extra: api.Counts = {/*TS2322*/other/*end*/: null};
      const escaped: api.Escaped = {"x.\`\${\\\\😀-id": "ok", "xy": true};
      const wrong: api.Escaped = {/*TS2322*/"x.\`\${\\\\😀-id"/*end*/: true};
      const entries: api.Entries = {left: {"y-a": 1}, right: {"x-a": 2}};
      const inline: api.SaveInput["body"] = entries;
      const spread: api.Counts = {...typed, "item-more": 1};
      const own: api.Alternatives = {toString: "label", constructor: 1};
      const mixed: api.Mixed = {"item-id": 1n, "item-a": 1};
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("distinguishes line separators from literal backslashes in keys", async () => {
    const lines = {
      type: "object",
      patternProperties: {
        "^row\n": text,
        "^row\\\\n": integer,
        "end\r$": integer,
        "x\u2028": text,
        "y\u2029": text,
      },
    };

    const source = doc({
      openapi: "3.1.2",
      info: { title: "Patterns", version: "1" },
      components: { schemas: { Lines: lines } },
      paths: {
        "/save": {
          post: {
            operationId: "save",
            tags: ["items"],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Lines" },
                },
              },
            },
            responses: { 204: { description: "Done" } },
          },
        },
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      String.raw`
        declare const items: api.Client["items"];
        interface Rows { "row\na": string; "row\\na": number }
        declare const rows: Rows;
        items.save({body: rows});
        items.save({/*TS2322*/body/*end*/: {"row\na": 1}});
        const valid: api.Lines = {"row\na": "ok", "row\\na": 1, "end\r": 2};
        const lf: api.Lines = {/*TS2322*/"row\na"/*end*/: 1};
        const slash: api.Lines = {/*TS2322*/"row\\na"/*end*/: "no"};
        const cr: api.Lines = {/*TS2322*/"the-end\r"/*end*/: "no"};
        const line: api.Lines = {/*TS2322*/"a-x\u2028b"/*end*/: 1};
        const paragraph: api.Lines = {/*TS2322*/"a-y\u2029b"/*end*/: 1};
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("keeps pattern keys separate when compacting intersected dictionaries", async () => {
    const values = Array.from({ length: 17 }, (_, index) => ({
      type: "object",
      additionalProperties: {
        anyOf: ["red", "blue"].map((colour) => ({
          type: "object",
          required: [`f${index}`],
          properties: { [`f${index}`]: { const: colour } },
        })),
      },
    }));

    const schemas = {
      Labels: { type: "object", patternProperties: { "^label-": text } },
      Counts: { type: "object", patternProperties: { "-count$": integer } },
      Row: {
        allOf: [
          { $ref: "#/components/schemas/Labels" },
          { $ref: "#/components/schemas/Counts" },
          ...values,
        ],
      },
    };

    const source = doc({
      openapi: "3.1.2",
      info: { title: "Patterns", version: "1" },
      paths: {},
      components: { schemas },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        const child: api.Row[string] = {
          ${values.map((_, index) => `f${index}: "red"`).join(",")}
        };
        const row: api.Row = {child};
        const /*TS2322*/bad/*end*/: api.Row[string]["f16"] = "green";
        const wrong: api.Row = {/*TS2322*/"label-key"/*end*/: child};
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks named literal patterns without closing the rest of the dictionary", async () => {
    const open = {
      type: "object",
      patternProperties: { "^x$": integer, "^a\\.b$": text },
    };

    const source = doc({
      openapi: "3.1.2",
      info: { title: "Patterns", version: "1" },
      paths: {},
      components: {
        schemas: {
          Open: open,
          Other: { ...open, additionalProperties: { type: "boolean" } },
          Overlap: { ...open, properties: { x: { enum: [1, 2] } } },
          Subset: {
            ...open,
            patternProperties: { "^x$": integer, "^x": { enum: [2, "a"] } },
          },
          Outer: {
            ...open,
            patternProperties: { "^x$": integer, "^y": text },
            additionalProperties: false,
          },
          Legacy: {
            ...open,
            patternProperties: { "^toString$": integer, "^__proto__$": text },
            additionalProperties: { type: "boolean" },
          },
          Slash: {
            ...open,
            patternProperties: { "^a/b$": integer, "^a\\/b$": { const: 2 } },
          },
          Combined: {
            allOf: [
              open,
              {
                type: "object",
                properties: { x: { enum: [1, 2] } },
                required: ["x"],
              },
            ],
          },
        },
      },
    });

    const result = await generateForMode(source, mode);

    const issues = await consumerDiagnostics(
      result,
      `
      const empty:api.Open={};
      const valid:api.Open={x:1,"a.b":"a",extra:false};
      const typed:api.Other={x:1,extra:true};
      const validMore:api.Other={extra:false};
      const x: number | undefined = valid.x;
      const nested:api.Combined={x:2};
      const shared:api.Subset={x:2,x1:"a",extra:false};
      const wide:api.Outer={x:1,y:"yes",y2:"okay"};
      const none:api.Legacy={};
      const own:api.Legacy={toString:1,["__proto__"]:"A",rest:false};
      const maybe:api.Legacy={rest:true};
      const blocked:api.Legacy={/*TS2322*/toString/*end*/:"no"};
      const /*TS2322*/multiple/*end*/:api.Subset["x"]=1;
      const /*TS2322*/exact/*end*/:api.Subset["x"]="a";
      const badSibling:api.Outer={/*TS2322*/x/*end*/:"no"};
      const wrong:api.Open={/*TS2322*/x/*end*/:"a"};
      const bad:api.Other={/*TS2322*/"a.b"/*end*/:true};
      const /*TS2322*/escaped/*end*/:api.Slash["a/b"]=3;
      const /*TS2322*/declared/*end*/:api.Overlap["x"]=3;
      const /*TS2322*/ignored/*end*/:api.Combined["x"]=3;
    `
    );

    expect(issues).toStrictEqual([]);
  });
});

function savePaths(names: string[]) {
  return Object.fromEntries(
    names.map((name) => [
      `/${name}`,
      {
        post: {
          operationId: `save${name}`,
          tags: ["items"],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: `#/components/schemas/${name}` },
              },
            },
          },
          responses: { 204: { description: "Done" } },
        },
      },
    ])
  );
}

describe.each(fetchModes)("Intersected request fields (%s)", (mode) => {
  it("checks integers projected from a closed pattern onto a sibling key", async () => {
    const number = { type: "number" };
    const closed = { type: "object", additionalProperties: false };
    const row = { ...closed, properties: { a: text, b: number } };

    const counts = {
      ...closed,
      patternProperties: { "^a": text, "^b": integer, "^c": text },
    };

    const schemas = {
      Count: { allOf: [row, counts] },
      Measure: {
        allOf: [
          {
            ...closed,
            patternProperties: { "^b": { anyOf: [integer, number] } },
          },
          row,
        ],
      },
      Identifier: {
        allOf: [
          counts,
          { ...closed, properties: { b: { ...integer, format: "int64" } } },
        ],
      },
    };

    const source = doc({
      openapi: "3.1.2",
      components: { schemas },
      paths: savePaths(Object.keys(schemas)),
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const items: api.Client["items"];
        interface Row<N> { b: N }
        declare const count: Row<2>, fraction: Row<1.5>, saved: {body: Row<1.5>};
        const row: api.Count = count;
        items.saveCount({body: count});
        items.saveCount({body: row});
        items.saveCount({body: {a: "ok"}});
        items.saveCount({/*TS2322*/body/*end*/: fraction});
        items.saveCount(/*TS2345*/saved/*end*/);
        items.saveCount({/*TS2322*/body/*end*/: {b: 1.5}});
        items.saveMeasure({body: fraction});
        items.saveIdentifier({body: {b: 3n}});
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("keeps integer and dictionary checks alongside nested fields", async () => {
    const child = {
      type: "object",
      properties: { value: true },
      required: ["value"],
    };

    const base = {
      type: "object",
      properties: { label: text, child },
      allOf: [{ type: "object", properties: { x: integer } }],
    };

    const exact = {
      patternProperties: { "^x$": integer },
      unevaluatedProperties: false,
    };

    const own = {
      type: "object",
      properties: { child, constructor: true },
      required: ["constructor"],
    };

    const prefix = {
      patternProperties: { "^x": integer },
      additionalProperties: true,
    };

    const schemas = {
      Combined: {
        type: "object",
        ...exact,
        patternProperties: {
          ...exact.patternProperties,
          "^measure$": { type: "number" },
        },
        properties: {
          child,
          x: { anyOf: [child, integer] },
          measure: { anyOf: [integer, { type: "number" }] },
          id: { ...integer, format: "int64" },
        },
      },
      Exact: { ...base, ...exact },
      Counts: { ...base, additionalProperties: integer },
      Labels: { ...base, additionalProperties: text },
      Open: { ...base, additionalProperties: true },
      Prefix: { ...base, ...prefix },
      NamedCounts: { ...own, additionalProperties: integer },
      NamedPrefix: { ...own, ...prefix },
    };

    const source = doc({
      openapi: "3.1.2",
      components: { schemas },
      paths: savePaths(Object.keys(schemas)),
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const items: api.Client["items"];
        interface Row { child: { value: null } }
        interface Extra extends Row { x: 2; more: 1 }
        interface Fraction { x: 1.5 }
        interface Missing { child: { value: undefined } }
        interface Coerced { child: string & { value: 1 } }
        interface Dropped { child: { value: 1, toJSON(): {} } }
        interface Projected<X> extends Row { toJSON(): { x: X } }
        interface Optional extends Row { toJSON?(): { child: {} } }
        interface Own { constructor: number }
        interface Hidden extends Own { toJSON(): {} }
        declare const row: Row, extra: { body: Extra }, missing: Missing;
        declare const fraction: Fraction, coerced: Coerced, dropped: Dropped;
        declare const own: Own, saved: {body: Own}, hidden: Hidden;
        declare const whole: Projected<1>, partial: Projected<1.5>, optional: Optional;
        items.saveCombined({body: {x: 2, measure: 1.5, id: 3n}});
        items.saveCombined({/*TS2322*/body/*end*/: fraction});
        items.saveCombined({/*TS2322*/body/*end*/: {x: 1.5}});
        items.saveExact({body: row});
        items.saveExact(/*TS2345*/extra/*end*/);
        items.saveExact({/*TS2322*/body/*end*/: {x: 1, more: 2}});
        items.saveCounts(extra);
        items.saveCounts({/*TS2322*/body/*end*/: {more: 1.5}});
        items.saveCounts({/*TS2322*/body/*end*/: missing});
        items.saveCounts({/*TS2322*/body/*end*/: coerced});
        items.saveLabels({body: row});
        items.saveOpen(extra);
        items.saveOpen({body: whole});
        items.saveOpen({/*TS2322*/body/*end*/: partial});
        items.savePrefix({/*TS2322*/body/*end*/: optional});
        items.saveOpen({/*TS2322*/body/*end*/: missing});
        items.savePrefix({body: row});
        items.savePrefix({/*TS2322*/body/*end*/: {"x-more": 1.5}});
        items.savePrefix({/*TS2322*/body/*end*/: dropped});
        items.saveNamedCounts({body: own});
        items.saveNamedCounts({/*TS2322*/body/*end*/: row});
        items.saveNamedPrefix(saved);
        items.saveNamedPrefix({/*TS2322*/body/*end*/: hidden});
      `
    );

    expect(issues).toStrictEqual([]);
  });
});

const patterns = doc({
  openapi: "3.1.2",
  info: { title: "Patterns", version: "1" },
  components: {
    schemas: {
      State: { enum: ["on", "off"] },
      Alias: { $ref: "#/components/schemas/State" },
      Switch: { enum: ["on", "standby"] },
      NamedSignal: {
        type: "object",
        properties: {
          "state-default": { $ref: "#/components/schemas/Switch" },
        },
        patternProperties: {
          "^state-": { $ref: "#/components/schemas/State" },
        },
      },
      Signals: {
        type: "object",
        patternProperties: {
          "^state-": { $ref: "#/components/schemas/State" },
          "-switch$": { $ref: "#/components/schemas/Switch" },
          "^score-": { anyOf: [integer, { const: 0.5 }] },
        },
      },
      Name: { ...text, minLength: 1 },
      Count: integer,
      Labels: {
        type: "object",
        patternProperties: {
          "^name-": { $ref: "#/components/schemas/Name" },
          "^count-": { $ref: "#/components/schemas/Count" },
          "^state-": { $ref: "#/components/schemas/Alias" },
          "-on$": { const: "on" },
          "^flag-": { enum: [false, null] },
          "^to": { const: true },
        },
      },
      Closed: {
        type: "object",
        patternProperties: {
          "^state-": { $ref: "#/components/schemas/State" },
        },
        additionalProperties: false,
      },
      Lines: {
        type: "object",
        patternProperties: {
          "^x\\..+$": { $ref: "#/components/schemas/State" },
          "^y.*$": { const: true },
        },
        additionalProperties: { const: false },
      },
      Shared: {
        type: "object",
        properties: { "count-total": { ...integer, format: "int64" } },
        patternProperties: {
          "^count-": { $ref: "#/components/schemas/Count" },
        },
      },
    },
  },
  paths: savePaths(["Labels", "Closed", "Lines", "Signals", "NamedSignal"]),
});

describe.each(fetchModes)("Scalar pattern values (%s)", (mode) => {
  it("checks aliases and literals on model reads, writes and requests", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(patterns, mode),
      `
        declare const items: api.Client["items"];
        interface Entry { "state-on": "on"; "flag-x": false | null }
        declare const entry: Entry, wide: Record<string, api.State>;
        const labels: api.Labels = {"state-a": "on", "flag-x": null, extra: true};
        const state: api.State | undefined = labels["state-a"];
        const count: number | undefined = labels["count-1"];
        const name: string | undefined = labels["name-a"];
        const bad: api.Labels = {/*TS2322*/"state-a"/*end*/: "other"};
        const overlap: api.Labels = {/*TS2322*/"state-on"/*end*/: "off"};
        const wrong: api.Labels = {/*TS2322*/"flag-x"/*end*/: true};
        const shared: api.Shared = {"count-total": 2n, "count-one": 1};
        const extra = {body: {"state-a": "off", extra: "on"}} as const;
        items.saveLabels({body: entry});
        items.saveLabels({body: labels});
        items.saveLabels({body: {toString: true}});
        items.saveLabels({/*TS2322*/body/*end*/: {toString: false}});
        items.saveLabels({/*TS2322*/body/*end*/: {"count-a": 1.5}});
        items.saveSignals({body: {"score-a": 0.5}});
        items.saveSignals({/*TS2322*/body/*end*/: {"score-a": 0.25}});
        items.saveClosed({body: wide});
        items.saveClosed({body: {"state-a": "on"}});
        items.saveClosed(/*TS2345*/extra/*end*/);
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("matches only non-line-breaking tails at the request boundary", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(patterns, mode),
      `
        declare const items: api.Client["items"];
        interface Lines { "x.1": "on"; "y": true; "x.": false; "x.\\n": false }
        declare const saved: {body: Lines}, wide: api.Lines;
        declare const dynamic: Record<\`x.\${string}\`, false>;
        items.saveLines({body: dynamic});
        items.saveLines(saved);
        items.saveLines({body: wide});
        items.saveLines({body: {"x.😀": "off", y: true, x: false}});
        items.saveLines({body: {"x.": false, "x.\\n": false, "y\\r": false,
          "x.abc\\u2028": false, "y\\u2029a": false}});
        items.saveLines({/*TS2322*/body/*end*/: {"x.": "on"}});
        items.saveLines({/*TS2322*/body/*end*/: {"x.a": false}});
        items.saveLines({/*TS2322*/body/*end*/: {"x.a\\n": "on"}});
        items.saveLines({/*TS2322*/body/*end*/: {y: false}});
        items.saveLines({/*TS2322*/body/*end*/: {"ya": "off"}});
      `
    );

    expect(issues).toStrictEqual([]);
  });
});

describe("Native scalar patterns", () => {
  it("shares conflicting native values only within an intersection of dictionaries", async () => {
    const first = { $ref: "#/components/schemas/First" };
    const second = { $ref: "#/components/schemas/Second" };
    const prefix = { type: "object", patternProperties: { "^s-": first } };
    const suffix = { type: "object", patternProperties: { "-id$": second } };
    const ref = { $ref: "#/components/schemas/Prefix" };

    const source = doc({
      openapi: "3.1.2",
      info: { title: "Patterns", version: "1" },
      paths: {},
      components: {
        schemas: {
          First: { enum: ["on", "off"] },
          Second: { enum: ["on", "standby"] },
          Prefix: prefix,
          Suffix: suffix,
          Both: { allOf: [ref, { $ref: "#/components/schemas/Suffix" }] },
          Inline: { allOf: [prefix, suffix] },
          Separate: {
            allOf: [
              ref,
              { type: "object", patternProperties: { "^x-": second } },
            ],
          },
          Named: {
            allOf: [
              ref,
              { type: "object", properties: { "s-id": second, other: second } },
            ],
          },
        },
      },
    });

    const issues = await consumerDiagnostics(
      await pets({ source, enumStyle: "enum", client: false }),
      `
        const both: api.Both = {"s-id": api.First.On};
        const inline: api.Inline = {"s-id": api.Second.On};
        const named: api.Named = {"s-id": api.Second.On};
        const bad: api.Both = {/*TS2322*/"s-id"/*end*/: api.Second.Standby};
        const own: api.Prefix = {/*TS2322*/"s-id"/*end*/: "on"};
        const other: api.Separate = {/*TS2322*/"x-id"/*end*/: "on"};
        const same: api.Named = {/*TS2322*/other/*end*/: "on"};
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("uses the selected native enum in model and request-only patterns", async () => {
    const issues = await consumerDiagnostics(
      await pets({ source: patterns, enumStyle: "enum" }),
      `
      declare const items: api.Client["items"];
      const labels: api.Labels = {"state-a": api.State.On};
      const raw: api.Labels = {/*TS2322*/"state-a"/*end*/: "on"};
      const named: api.NamedSignal = {"state-default": api.Switch.On};
      items.saveNamedSignal({body: {"state-default": api.Switch.On}});
      items.saveNamedSignal({body: {"state-default": "on"}});
      items.saveNamedSignal({/*TS2322*/body/*end*/: {"state-default": api.Switch.Standby}});
      const left: api.Signals = {"state-switch": api.State.On};
      const right: api.Signals = {"state-switch": api.Switch.On};
      const bad: api.Signals = {/*TS2322*/"state-switch"/*end*/: api.Switch.Standby};
      items.saveSignals({body: {"state-switch": api.State.On}});
      items.saveSignals({body: {"state-switch": api.Switch.On}});
      items.saveSignals({/*TS2322*/body/*end*/: {"state-switch": api.Switch.Standby}});
      items.saveSignals({/*TS2322*/body/*end*/: {"state-switch": "on"}});
      items.saveSignals({/*TS2322*/body/*end*/: {"state-a": api.Switch.On}});
      items.saveLines({body: {"x.a": api.State.On}});
      items.saveLines({/*TS2322*/body/*end*/: {"x.a": "on"}});
    `
    );

    expect(issues).toStrictEqual([]);
  });
});

describe("Pattern key validation", () => {
  it("validates every present key and records its evaluation", async () => {
    const { ClosedSchema } = await modelSchemas("3.1.2", {
      Closed: { allOf: [choice], unevaluatedProperties: false },
    });

    assert.isDefined(ClosedSchema);

    const value = Object.fromEntries([
      ["a", "ok"],
      ["x", undefined],
    ]);

    expect(ClosedSchema.safeParse({ x: 2 }).success).toBeTruthy();
    expect(ClosedSchema.safeParse({ x: "bad" }).success).toBeFalsy();
    expect(ClosedSchema.safeParse(value).success).toBeFalsy();
    expect(ClosedSchema.safeParse({ x: 2, other: 3 }).success).toBeFalsy();
  });

  it("validates an own __proto__ key", async () => {
    const { OwnSchema } = await modelSchemas("3.1.2", {
      Own: { ...fields, patternProperties: { "^__proto__$": integer } },
    });

    assert.isDefined(OwnSchema);
    expect(OwnSchema.safeParse({ ["__proto__"]: 1 }).success).toBeTruthy();
    expect(OwnSchema.safeParse({ ["__proto__"]: "bad" }).success).toBeFalsy();
  });
});
