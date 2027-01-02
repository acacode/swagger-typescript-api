import { describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, fetchModes, generateForMode } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const integer = { type: "integer" };
const label = { type: "string" };

const open = {
  type: "object",
  properties: { label },
  required: ["label"],
  additionalProperties: true,
};

const counted = { ...open, additionalProperties: integer };

function operation(operationId: string, content: Raw, required = true) {
  return {
    post: {
      operationId,
      tags: ["items"],
      requestBody: { required, content },
      responses: { 204: { description: "Saved" } },
    },
  };
}

function save(operationId: string, schema: Raw) {
  return operation(operationId, { "application/json": { schema } });
}

const source = doc({
  openapi: "3.1.2",
  info: { title: "Dictionary requests", version: "1" },
  paths: {
    "/open": save("saveOpen", open),
    "/shadow": save("saveNamed", { $ref: "#/components/schemas/Supplied0" }),
    "/mixed": operation("saveMixed", {
      "application/json": { schema: counted },
      "application/x+json": {
        schema: { ...open, additionalProperties: { type: "boolean" } },
      },
    }),
    "/range": operation("saveRange", { "application/*": { schema: counted } }),
    "/counts": save("saveCounts", { $ref: "#/components/schemas/Counts" }),
    "/numeric": save("saveNumeric", {
      ...counted,
      properties: { "0": label },
      required: ["0"],
    }),
    "/map": save("saveMap", { type: "object", additionalProperties: integer }),
    "/empty": save("saveEmpty", {
      type: "object",
      additionalProperties: false,
    }),
    "/key": save("saveKey", { ...open, required: ["key"] }),
  },
  components: {
    schemas: { Counts: counted, Supplied0: counted, DictionaryKeys: label },
  },
});

describe.each(fetchModes)("JSON dictionary inputs (%s)", (mode) => {
  it("checks the entries of named interfaces without demanding a string index", async () => {
    const result = await generateForMode(source, mode);

    const issues = await consumerDiagnostics(
      result,
      `
      declare const items: api.Client["items"];
      interface Labelled { label: string; count: number }
      interface Count { count: number }
      interface Missing { value: number }
      interface Wrong { label: number }
      declare const data: Labelled, saved: { body: Labelled };
      declare const entry: Count, missing: Missing, wrong: Wrong;
      items.saveOpen({body:data});
      items.saveOpen(saved);
      items.saveMap({body:entry});
      items.saveOpen({/*TS2741*/body/*end*/:missing});
      items.saveOpen({/*TS2322*/body/*end*/:wrong});
      items.saveMap({body:{/*TS2322*/value/*end*/:"bad"}});
      items.saveOpen({/*TS2741*/body/*end*/:new Blob()});
      items.saveEmpty({/*TS2322*/body/*end*/:entry});
      items.saveKey({body:{/*TS2322*/key/*end*/:undefined}});
      declare const model: api.Counts;
      const read: string | number | undefined = model["total"];
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks nested values on named dictionaries without a string index", async () => {
    const child = {
      type: "object",
      properties: { value: true },
      required: ["value"],
    };

    const nested = {
      type: "object",
      properties: { label, child },
      additionalProperties: true,
    };

    const result = await generateForMode(
      doc({
        openapi: "3.1.2",
        components: { schemas: { Child: child, Count: integer } },
        paths: {
          "/nested": save("nested", nested),
          "/named": save("named", {
            ...nested,
            properties: {
              count: { anyOf: [ref("Child"), ref("Count"), label] },
              measure: {
                anyOf: [ref("Child"), ref("Count"), { type: "number" }],
              },
            },
          }),
          "/required": save("required", { ...nested, required: ["key"] }),
          "/own": save("own", { ...nested, required: ["constructor"] }),
          "/values": save("values", {
            ...nested,
            properties: { child, count: { anyOf: [child, integer] } },
            additionalProperties: label,
          }),
          "/mixed": operation("mixed", {
            "application/json": { schema: nested },
            "text/plain": { schema: label },
          }),
        },
      }),
      mode
    );

    const issues = await consumerDiagnostics(
      result,
      `
      declare const items: api.Client["items"];
      interface Named { label: string }
      interface Row<T> { child: { value: T } }
      interface Count<T> { count: T; extra: string }
      interface Own { constructor: string }
      interface Primitive { child: string & { value: 1 } }
      interface Projected { child: { value: 1; toJSON(): {value: undefined} } }
      interface RequestBody extends Row<1> { toJSON(): {child: {}} }
      declare const label: Named, row: Row<null>, stored: {body: Row<number>};
      declare const missing: Row<undefined>, dropped: {body: Row<symbol>};
      declare const union: Named | Row<undefined>, primitive: string & Named;
      declare const whole: Count<2>, fraction: Count<1.5>, nested: Count<{value: 1}>;
      declare const mixed: Named | (string & Named), invalid: Primitive, own: Own;
      declare const unsafe: Count<1.5 | {value: 1}>;
      declare const hidden: Row<1> | Primitive, projected: Projected, body: RequestBody;
      items.nested({body: label});
      items.own({body: own});
      items.own({/*TS2322*/body/*end*/: label});
      items.nested({body: row});
      items.nested(stored);
      items.mixed({contentType:"application/json", body:row});
      items.named({body: whole});
      items.named({body: {count:"none", measure:1.5}});
      items.named({/*TS2322*/body/*end*/: fraction});
      items.values({body: whole});
      items.values({body: nested});
      items.nested({/*TS2322*/body/*end*/: missing});
      items.nested(/*TS2345*/dropped/*end*/);
      items.nested({/*TS2322*/body/*end*/: union});
      items.nested({/*TS2322*/body/*end*/: primitive});
      items.nested({/*TS2322*/body/*end*/: mixed});
      items.nested({/*TS2322*/body/*end*/: invalid});
      items.nested({/*TS2322*/body/*end*/: hidden});
      items.nested({/*TS2322*/body/*end*/: projected});
      items.nested({/*TS2322*/body/*end*/: body});
      items.nested({/*TS2322*/body/*end*/: new Blob()});
      items.mixed({contentType:"application/json", /*TS2322*/body/*end*/: missing});
      items.required({body: {key: 1, /*TS2322*/child/*end*/: {value: undefined}}});
      items.values({/*TS2322*/body/*end*/: fraction});
      items.values({/*TS2322*/body/*end*/: unsafe});
      items.values({/*TS2322*/body/*end*/: {count: 1.5}});
      items.values({body: {count: 1, /*TS2322*/extra/*end*/: 1}});
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("drops pattern indexes that add no constraints to a closed sibling", async () => {
    const closed = { type: "object", additionalProperties: false };
    const names = { type: "object", patternProperties: { "^x": label } };

    const result = await generateForMode(
      doc({
        openapi: "3.1.2",
        components: {
          schemas: {
            Key: { ...closed, properties: { id: integer } },
            Row: { allOf: [ref("Key"), names] },
            Identified: {
              allOf: [
                ref("Key"),
                { type: "object", patternProperties: { "^id": integer } },
              ],
            },
            Named: { allOf: [{ ...closed, properties: { x: true } }, names] },
          },
        },
        paths: {
          "/rows": save("submit", ref("Row")),
          "/ids": save("identify", ref("Identified")),
        },
      }),
      mode
    );

    const issues = await consumerDiagnostics(
      result,
      `
      declare const items: api.Client["items"], row: api.Row;
      interface Id { id: number }
      declare const key: Id, saved: api.SubmitInput;
      declare const identified: api.Identified;
      const model: api.Row = key;
      items.submit({body: row});
      items.submit({body: key});
      items.submit(saved);
      items.identify({body: identified});
      items.submit({body: {id: 1, /*TS2322*/xName/*end*/: "extra"}});
      const extra: api.Row = {id: 1, /*TS2353*/xName/*end*/: "extra"};
      const valid: api.Named = {x: "value"};
      const /*TS2322*/wrong/*end*/: api.Named = {x: 1};
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("keeps a closed key set across dictionary alternatives", async () => {
    const closed = { type: "object", additionalProperties: false };
    const scores = { ...closed, patternProperties: { "^x$": integer } };
    const numbers = { type: "object", additionalProperties: integer };
    const either = [numbers, { type: "object" }];

    const result = await generateForMode(
      doc({
        openapi: "3.1.2",
        components: {
          schemas: {
            Some: { allOf: [scores, { anyOf: either }] },
            Single: { allOf: [scores, { oneOf: either }] },
            Missing: {
              allOf: [
                scores,
                {
                  oneOf: [{ ...numbers, required: ["x"] }, { type: "object" }],
                },
              ],
            },
            Mixed: {
              allOf: [
                { ...closed, properties: { x: true } },
                {
                  oneOf: [
                    numbers,
                    { type: "object", properties: { x: label } },
                  ],
                },
              ],
            },
          },
        },
        paths: { "/scores": save("score", ref("Some")) },
      }),
      mode
    );

    const issues = await consumerDiagnostics(
      result,
      `
      interface Score { x: number }
      declare const items: api.Client["items"], value: Score;
      const model: api.Some = value;
      items.score({body: model});
      items.score({body: {x: 1}});
      items.score({body: {/*TS2322*/z/*end*/: true}});
      const extra: api.Some = {/*TS2353*/z/*end*/: true};
      const /*TS2322*/one/*end*/: api.Single = {z: true};
      const /*TS2322*/overlap/*end*/: api.Single = {x: 1};
      const empty: api.Missing = {};
      const present: api.Missing = {/*TS2322*/x/*end*/: 1};
      const valid: api.Mixed = {x: "text"};
      const count: api.Mixed = {x: 1};
      const wrong: api.Mixed = {/*TS2322*/x/*end*/: true};
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks dictionaries separately from array and string alternatives", async () => {
    const mixed = { type: ["object", "array", "string"], minLength: 1 };
    const items = { items: { type: "number" } };
    const values = { additionalProperties: integer };

    const result = await generateForMode(
      doc({
        openapi: "3.1.2",
        paths: {
          "/outer": save("outer", { ...mixed, ...values, allOf: [items] }),
          "/inner": save("inner", {
            ...mixed,
            allOf: [{ ...items, ...values }],
          }),
          "/open": save("open", { ...mixed, allOf: [items] }),
          "/either": save("either", {
            ...values,
            items: { type: ["integer", "null"] },
          }),
          "/both": save("both", { ...mixed, ...values, items: integer }),
        },
      }),
      mode
    );

    const issues = await consumerDiagnostics(
      result,
      `
      declare const items: api.Client["items"];
      interface Counts { count: number }
      interface Label { label: string }
      declare const counts: Counts, label: Label;
      declare const either: Counts | number[];
      declare const nullable: Counts | null;
      declare const request: {body: Counts} | {body: number[]};
      declare const invalid: Counts | (Counts & Label);
      declare const invalidArray: Counts | string[];
      const saved = { body: counts };
      const fraction = { x: 1.5 } as const;
      items.outer(saved);
      items.outer(request);
      items.inner({body:either});
      items.either({body:nullable});
      items.inner({/*TS2322*/body/*end*/:nullable});
      items.inner({/*TS2322*/body/*end*/:invalid});
      items.outer({/*TS2322*/body/*end*/:invalidArray});
      items.inner({body:counts});
      items.open({body:label});
      items.outer({body:"ok"});
      items.inner({body:[1.5]});
      items.either({body:[1,null]});
      items.both({body:[1]});
      items.either({/*TS2322*/body/*end*/:[1.5]});
      items.both({/*TS2322*/body/*end*/:[1.5]});
      items.inner({/*TS2322*/body/*end*/:label});
      items.outer({/*TS2322*/body/*end*/:fraction});
      items.inner({/*TS2322*/body/*end*/:{x:1.5}});
      items.open({/*TS2322*/body/*end*/:new FormData()});
      items.outer({/*TS2322*/body/*end*/:false});
      function saveInput<T extends api.OuterInput>(input:T) { return items.outer(input); }
      function saveBody<T extends api.InnerInput["body"]>(body:T) { return items.inner({body}); }
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("keeps integer dictionaries independent of checked and enum array items", async () => {
    const values = { additionalProperties: integer };
    const mixed = { ...values, type: ["object", "array"] };
    const checked = { ...integer, minimum: 0 };
    const options = { enum: [0, 1, 1.5] };

    const result = await generateForMode(
      doc({
        openapi: "3.1.2",
        paths: {
          "/checked": save("checked", { ...mixed, items: checked }),
          "/nested": save("nested", {
            ...mixed,
            items: { type: "array", items: integer },
          }),
          "/options": save("options", { ...mixed, items: options }),
          "/implicit": save("implicit", { ...values, items: checked }),
          "/choices": save("choices", { ...values, items: options }),
        },
      }),
      mode
    );

    const issues = await consumerDiagnostics(
      result,
      `
      declare const items: api.Client["items"];
      interface Counts { qty: number }
      declare const counts: Counts;
      items.checked({body:[1]});
      items.nested({body:counts});
      items.nested({body:[[1]]});
      items.nested({/*TS2322*/body/*end*/:{qty:1.5}});
      items.nested({body:[[/*TS2322*/"bad"/*end*/]]});
      items.options({body:[1.5]});
      items.implicit({body:[0,1]});
      items.choices({body:[1,1.5]});
      items.checked({/*TS2322*/body/*end*/:[1.5]});
      items.checked({/*TS2322*/body/*end*/:[-1]});
      items.implicit({/*TS2322*/body/*end*/:[-1]});
      items.implicit({/*TS2322*/body/*end*/:[1.5]});
      items.checked({/*TS2322*/body/*end*/:{x:1.5}});
      items.options({/*TS2322*/body/*end*/:{x:1.5}});
      items.choices({body:[/*TS2322*/2/*end*/]});
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks integer items even when a dictionary allows fractional values", async () => {
    const mixed = { type: ["object", "array"], additionalProperties: true };

    const result = await generateForMode(
      doc({
        openapi: "3.1.2",
        paths: {
          "/open": save("open", { ...mixed, items: integer }),
          "/tuple": save("tuple", {
            ...mixed,
            prefixItems: [integer],
            items: label,
          }),
          "/either": save("either", {
            additionalProperties: integer,
            items: { anyOf: [integer, label] },
          }),
        },
      }),
      mode
    );

    const issues = await consumerDiagnostics(
      result,
      `
      declare const items: api.Client["items"];
      items.open({body:{x:1.5}});
      items.open({body:[1]});
      items.tuple({body:[1,"ok"]});
      items.either({body:["ok",1]});
      items.open({/*TS2322*/body/*end*/:[1.5]});
      items.tuple({/*TS2322*/body/*end*/:[1.5,"ok"]});
      items.either({/*TS2322*/body/*end*/:["ok",1.5]});
      function forward<T extends api.OpenInput>(request:T) { return items.open(request); }
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("intersects the permitted fractional literals of integer item choices", async () => {
    const counts = { additionalProperties: integer };
    const items = { anyOf: [integer, { const: 1.5 }, { const: -0.25 }] };
    const other = { items: { anyOf: [integer, { const: -0.25 }] } };

    const result = await generateForMode(
      doc({
        openapi: "3.1.2",
        paths: {
          "/implicit": save("implicit", { ...counts, items }),
          "/mixed": save("mixed", {
            ...counts,
            type: ["object", "array"],
            items,
            allOf: [other],
          }),
          "/both": save("both", { ...counts, items, allOf: [other] }),
        },
      }),
      mode
    );

    const issues = await consumerDiagnostics(
      result,
      `
      declare const items: api.Client["items"];
      items.implicit({body:[1,1.5,-0.25]});
      items.mixed({body:[1,-0.25]});
      items.both({body:[1,-0.25]});
      items.implicit({/*TS2322*/body/*end*/:[2.5]});
      items.mixed({/*TS2322*/body/*end*/:[1.5]});
      items.both({/*TS2322*/body/*end*/:[1.5]});
      items.mixed({/*TS2322*/body/*end*/:{x:-0.25}});
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("matches declared interface keys against an open dictionary prefix", async () => {
    const mixed = { type: ["object", "array", "string"], items: integer };
    const names = { patternProperties: { "^x\\.": label } };

    const result = await generateForMode(
      doc({
        openapi: "3.1.2",
        paths: {
          "/names": save("names", { ...mixed, allOf: [names] }),
          "/many": save("many", {
            ...mixed,
            patternProperties: { "^x": label, "^count$": integer },
          }),
          "/tagged": save("tagged", {
            ...open,
            ...mixed,
          }),
          "/counts": save("counts", {
            ...mixed,
            patternProperties: { "^x": integer },
          }),
        },
      }),
      mode
    );

    const issues = await consumerDiagnostics(
      result,
      `
      declare const items: api.Client["items"];
      interface Labels { "x.label"?: string; x0: number }
      interface Wrong { "x.label": number }
      interface Counts { xyz: 1; title: string }
      declare const labels: Labels, wrong: Wrong, counts: Counts;
      interface Extra { count: 1; counters: string; xyz: string }
      interface Tagged { label: string; other: boolean }
      declare const extra: Extra, tagged: Tagged;
      items.many({body:extra});
      items.many({/*TS2322*/body/*end*/:{count:1.5}});
      items.many({/*TS2322*/body/*end*/:{xyz:1}});
      items.tagged({body:tagged});
      items.tagged({/*TS2322*/body/*end*/:[1.5]});
      items.tagged({/*TS2322*/body/*end*/:{other:true}});
      items.names({body:labels});
      items.names({body:"ok"});
      items.names({body:[1]});
      items.names({body:{"x.label":"ok",x0:1}});
      items.counts({body:counts});
      items.names({/*TS2322*/body/*end*/:wrong});
      items.names({/*TS2322*/body/*end*/:{"x.label":1}});
      items.names({/*TS2322*/body/*end*/:{"x.label":undefined}});
      items.names({/*TS2322*/body/*end*/:{"x.label":{toJSON:()=>"ok"}}});
      items.names({/*TS2322*/body/*end*/:[1.5]});
      items.counts({/*TS2322*/body/*end*/:{xyz:1.5}});
      function forward<T extends api.NamesInput>(input:T) { return items.names(input); }
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks matching keys before applying the dictionary fallback", async () => {
    const patterns = {
      type: "object",
      properties: { label, xCount: integer, total: integer },
      patternProperties: { "^x": integer, Count$: integer, "a\\$": label },
    };

    const result = await generateForMode(
      doc({
        openapi: "3.1.2",
        paths: {
          "/closed": save("closed", {
            ...patterns,
            additionalProperties: false,
          }),
          "/open": save("open", { ...patterns, additionalProperties: integer }),
          "/overlap": save("overlap", {
            type: "object",
            patternProperties: { "^a": label, b$: integer },
            additionalProperties: false,
          }),
          "/numeric": save("numeric", {
            type: "object",
            patternProperties: { "^1": label },
            additionalProperties: integer,
          }),
        },
      }),
      mode
    );

    const issues = await consumerDiagnostics(
      result,
      `
      declare const items: api.Client["items"];
      interface Counts { label: string; xCount?: number; unitCount: number; "ra$e": string }
      interface Extra extends Counts { other: number }
      interface Wrong extends Counts { xName: string }
      declare const counts: Counts, extra: Extra, wrong: Wrong;
      declare const saved: { body: Counts }, invalid: { body: Wrong };
      items.closed({body:counts});
      items.closed(saved);
      items.open({body:extra});
      items.closed({body:{label:"ok",unitCount:1,"ra$e":"ok"}});
      items.closed({/*TS2322*/body/*end*/:extra});
      items.closed({/*TS2322*/body/*end*/:wrong});
      items.closed(/*TS2345*/invalid/*end*/);
      items.closed({/*TS2322*/body/*end*/:{unitCount:1.5}});
      items.closed({/*TS2322*/body/*end*/:{xCount:1.5}});
      interface Fraction { total: 1.5 }
      declare const fraction: Fraction;
      items.closed({/*TS2322*/body/*end*/:fraction});
      items.closed({/*TS2322*/body/*end*/:{total:1.5}});
      items.closed({/*TS2322*/body/*end*/:{"ra$e":1}});
      items.open({/*TS2322*/body/*end*/:{other:1.5}});
      items.open({/*TS2322*/body/*end*/:{other:"bad"}});
      items.overlap({body:{a:"ok",b:2}});
      items.overlap({/*TS2322*/body/*end*/:{ab:"bad"}});
      items.overlap({/*TS2322*/body/*end*/:{ab:1}});
      items.numeric({body:{1:"ok",2:2}});
      items.numeric({/*TS2322*/body/*end*/:{1:1}});
      items.numeric({/*TS2322*/body/*end*/:{2:"bad"}});
      const broad: Record<string,string|number> = {1:1};
      const labels: Record<\`1\${string}\`,string> = {"1":"ok","1a":"ok"};
      const model: api.NumericInput["body"] = labels;
      const /*TS2322*/invalidModel/*end*/: api.NumericInput["body"] = broad;
      const invalidKey: api.NumericInput["body"] = {/*TS2322*/"1"/*end*/:1};
      const indices: Record<2, number> = {2:2};
      const wrongIndex: Record<1, number> = {1:1};
      declare const union: {1:string} | {1:string,2:string};
      declare const uncertain: Record<string,unknown>;
      items.numeric({/*TS2322*/body/*end*/:broad});
      items.numeric({/*TS2322*/body/*end*/:{...broad}});
      items.numeric({/*TS2322*/body/*end*/:uncertain});
      items.numeric({body:labels});
      items.numeric({body:{...model,2:2}});
      items.numeric({/*TS2322*/body/*end*/:{...model,1:1}});
      items.numeric({/*TS2322*/body/*end*/:{...model,2:"bad"}});
      items.numeric({body:indices});
      items.numeric({/*TS2322*/body/*end*/:wrongIndex});
      items.numeric({/*TS2322*/body/*end*/:union});
      function submit(body: typeof labels) { return items.numeric({body}); }
      function relay<T extends api.NumericInput>(input:T) { return items.numeric(input); }
      function forward<T extends api.ClosedInput>(input:T) { return items.closed(input); }
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks scalar alternatives and referenced field types on submitted keys", async () => {
    const closed = { type: "object", additionalProperties: false };

    const result = await generateForMode(
      doc({
        openapi: "3.1.2",
        components: {
          schemas: { Count: integer, Text: label, Alias: ref("Text") },
        },
        paths: {
          "/mapped": save("mapped", {
            ...closed,
            patternProperties: {
              "^a": ref("Alias"),
              "^b": { type: ["integer", "null"] },
              "^c": { oneOf: [integer, label] },
            },
            additionalProperties: ref("Count"),
          }),
          "/aliases": save("aliases", {
            ...closed,
            patternProperties: { "^a/": label, "^a\\/": integer },
          }),
          "/format": save("format", {
            type: "object",
            patternProperties: { "^a": integer, "^ab": { format: "int64" } },
          }),
          "/numbers": save("numbers", {
            ...closed,
            properties: { "item-id": { ...integer, format: "int64" } },
            patternProperties: { "^item": { type: "number" } },
          }),
          "/own": save("own", {
            ...closed,
            properties: { toString: true },
            required: ["toString"],
            patternProperties: { x$: label },
          }),
        },
      }),
      mode
    );

    const issues = await consumerDiagnostics(
      result,
      `
      declare const items: api.Client["items"];
      items.mapped({body:{a:"ok",b:null,c:2,other:1}});
      items.mapped({body:{c:"ok",b:2}});
      items.mapped({/*TS2322*/body/*end*/:{a:1}});
      items.mapped({/*TS2322*/body/*end*/:{b:1.5}});
      items.mapped({/*TS2322*/body/*end*/:{c:1.5}});
      items.mapped({/*TS2322*/body/*end*/:{other:1.5}});
      items.aliases({body:{}});
      items.aliases({/*TS2322*/body/*end*/:{"a/b":1}});
      items.aliases({/*TS2322*/body/*end*/:{"a/b":"wrong"}});
      items.numbers({body:{"item-id":1n,item:1.5}});
      items.format({body:{ab:1}});
      items.format({/*TS2322*/body/*end*/:{ab:1n}});
      items.own({body:{toString:"own",x:"ok"}});
      items.own({/*TS2322*/body/*end*/:{x:"missing"}});
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("uses the declared additional value type for keys outside the named fields", async () => {
    const result = await generateForMode(source, mode);

    const issues = await consumerDiagnostics(
      result,
      `
      declare const items: api.Client["items"];
      interface Counts { label: string; recognised: number }
      interface Invalid { label: string; recognised: string }
      declare const data: Counts, saved: {body: Counts}, wrong: Invalid;
      const variable = { label: "orders", recognised: "wrong" };
      items.saveCounts({body:data});
      items.saveCounts(saved);
      items.saveCounts({body: { label: "orders", recognised: 10 }});
      items.saveCounts({/*TS2322*/body/*end*/:variable});
      items.saveCounts({/*TS2322*/body/*end*/:wrong});
      items.saveCounts({body:{label:"x",/*TS2322*/recognised/*end*/:"wrong"}});
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks dictionary interfaces when an alternative requires an extra key", async () => {
    const dictionary = {
      type: "object",
      properties: { name: label, description: label },
      additionalProperties: integer,
    };

    const branches = [
      { required: ["name"], properties: { name: label } },
      { required: ["count"], properties: { count: integer } },
    ];

    const result = await generateForMode(
      doc({
        openapi: "3.1.2",
        info: { title: "Counts", version: "1" },
        paths: {
          "/either": save("either", { ...dictionary, oneOf: branches }),
          "/both": save("both", { ...dictionary, anyOf: branches }),
        },
      }),
      mode
    );

    const issues = await consumerDiagnostics(
      result,
      `
      declare const items: api.Client["items"];
      interface Named { name: string }
      interface Counts { count: number; sum: number }
      interface Both extends Named, Counts {}
      interface Invalid extends Named { sum: string }
      declare const named: Named, counts: Counts, both: Both, invalid: Invalid;
      items.either({ body: named });
      items.either({ body: counts });
      items.both({ body: named });
      items.both({ body: counts });
      items.both({ body: both });
      items.either({ /*TS2322*/body/*end*/: both });
      items.both({ /*TS2322*/body/*end*/: invalid });
      items.either({ /*TS2322*/body/*end*/: { count: 1.5 } });
      items.both({ /*TS2322*/body/*end*/: { name: "one", sum: 2.5 } });
      items.both({ body: { name: "one", /*TS2322*/sum/*end*/: "no" } });
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks known extra keys without losing a dictionary bound", async () => {
    const result = await generateForMode(source, mode);

    const issues = await consumerDiagnostics(
      result,
      `
      declare const items: api.Client["items"];
      function save<T extends api.SaveCountsInput["body"]>(body:T) {
        return items.saveCounts({body});
      }
      interface Totals { label: string; count: 1.5 }
      interface Ready { label: string; count?: number }
      interface Whole { label: string; count: 1e21 }
      declare const invalid:Totals, ready:Ready, whole:Whole;
      const indexed = {label:"m",1:"incorrect"};
      const wrong = { label: "q", x: 1, y: "wrong" };
      declare const either:Ready|Totals;
      items.saveCounts({body:ready});
      items.saveCounts({body:whole});
      items.saveCounts({/*TS2322*/body/*end*/:wrong});
      items.saveCounts({/*TS2322*/body/*end*/:invalid});
      items.saveCounts({/*TS2322*/body/*end*/:indexed});
      items.saveCounts({/*TS2322*/body/*end*/:either});
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("distinguishes numeric field names and literal fractional counts", async () => {
    const result = await generateForMode(source, mode);

    const issues = await consumerDiagnostics(
      result,
      `
      declare const items: api.Client["items"];
      const bad = { label:"count",x:1.5 } as const;
      const fine = { label: "count",x:10 };
      items.saveCounts({body:fine});
      items.saveCounts({/*TS2322*/body/*end*/:bad});
      items.saveCounts({/*TS2322*/body/*end*/:{label:"m",x:1.5}});
      items.saveMap({/*TS2322*/body/*end*/:{x:-0.25}});
      items.saveMap({body:{x:-2,y:1e21}});
      items.saveNumeric({body:{0:"zero",1:1}});
      items.saveNumeric({body:{0:"zero",/*TS2322*/1/*end*/:"wrong"}});
      interface Factory { new():object; [Symbol.hasInstance](value: unknown):boolean }
      declare const factory:Factory;
      items.saveMap({/*TS2322*/body/*end*/:factory});
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("keeps model names distinct from inferred dictionary keys", async () => {
    const result = await generateForMode(source, mode);

    const issues = await consumerDiagnostics(
      result,
      `
      declare const items: api.Client["items"];
      declare const totals: api.Supplied0;
      items.saveNamed({ body: totals });
      items.saveNamed({ body: { label: "boxes", n: 3 } });
      items.saveNamed({ /*TS2322*/body/*end*/: "wrong" });
      items.saveNamed({ body: { /*TS2322*/label/*end*/: 1 } });
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks optional dictionaries alongside a text body", async () => {
    const result = await generateForMode(
      doc({
        openapi: "3.1.2",
        paths: {
          "/items": operation(
            "save",
            {
              "application/json": { schema: counted },
              "text/plain": { schema: label },
            },
            false
          ),
        },
      }),
      mode
    );

    const issues = await consumerDiagnostics(
      result,
      `
      const { save } = api.createClient().items;
      const contentType = "application/json";
      interface Count { label: string; total: number }
      declare const body: Count, request: api.SaveInput;
      const input: Parameters<typeof save>[0] = request;
      save();
      save(undefined, {});
      save(input);
      save({ contentType, body });
      save({ contentType, body: { label: "stock", total: 3 } });
      save({ contentType: "text/plain", body: "stock" });
      function forward<T extends api.SaveInput>(value: T) { return save(value); }
      save(/*TS2345*/{ contentType, body: { total: 3 } }/*end*/);
      save(/*TS2345*/{ contentType, body: { label: "stock", total: "3" } }/*end*/);
      save(/*TS2345*/{ contentType, body: { label: "stock", total: 1.5 } }/*end*/);
      save(/*TS2345*/{ contentType: "text/plain", body }/*end*/);
      save(/*TS2345*/{ contentType, body: "stock" }/*end*/);
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("selects extra fields by media type and preserves a generic request", async () => {
    const result = await generateForMode(source, mode);

    const issues = await consumerDiagnostics(
      result,
      `
      declare const items: api.Client["items"];
      interface Named { label: string; n: number }
      interface Flags { label: string; flag: boolean }
      declare const counts: Named, flags: Flags;
      const bad = { label: "boxes", n: "three" };
      const partial = { label: "boxes", n: 1.5 } as const;
      const json = "application/json";
      const other = "application/x+json";
      items.saveMixed({ contentType: json, body: counts });
      items.saveMixed({ contentType: other, body: flags });
      items.saveMixed({ contentType: json, /*TS2322*/body/*end*/: bad });
      items.saveMixed({ contentType: json, /*TS2322*/body/*end*/: flags });
      items.saveMixed({ contentType: other, /*TS2322*/body/*end*/: counts });
      items.saveMixed({ contentType: json, /*TS2322*/body/*end*/: partial });
      function forward<T extends api.SaveMixedInput>(request: T) {
        return items.saveMixed(request);
      }
      items.saveRange({ contentType: other, body: counts });
      items.saveRange({ contentType: other, /*TS2322*/body/*end*/: bad });
      items.saveRange({ contentType: other, /*TS2322*/body/*end*/: partial });
    `
    );

    expect(issues).toStrictEqual([]);
  });
});
