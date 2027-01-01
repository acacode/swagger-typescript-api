import { assert, describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { modelSchemas } from "../schema.ts";
import { doc, fetchModes, generateForMode } from "../support.ts";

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
