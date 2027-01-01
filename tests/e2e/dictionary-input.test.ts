import { describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, fetchModes, generateForMode } from "../support.ts";

const integer = { type: "integer" };
const label = { type: "string" };

const open = {
  type: "object",
  properties: { label },
  required: ["label"],
  additionalProperties: true,
};

const counted = { ...open, additionalProperties: integer };

function operation(operationId: string, content: Raw) {
  return {
    post: {
      operationId,
      tags: ["items"],
      requestBody: {
        required: true,
        content,
      },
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
      const saved = { body: counts };
      const fraction = { x: 1.5 } as const;
      items.outer(saved);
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
