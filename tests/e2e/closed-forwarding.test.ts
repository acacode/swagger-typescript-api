import { describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, fetchModes, generateForMode } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const id = { type: "integer" };
const name = { type: "string" };
const closed = { type: "object", additionalProperties: false };
const key = { ...closed, properties: { id }, required: ["id"] };

function save(operationId: string, schema: Raw, media = "application/json") {
  return {
    post: {
      operationId,
      tags: ["items"],
      requestBody: { required: true, content: { [media]: { schema } } },
      responses: { 204: { description: "Saved" } },
    },
  };
}

describe("Closed allOf projections", () => {
  it.each([...fetchModes, "standalone"] as const)(
    "keeps optional closed keys across allOf siblings (%s)",
    async (mode) => {
      const open = { type: "object", additionalProperties: true };
      const object = { type: "object" };
      const optional = { ...closed, properties: { name } };
      const pattern = { ...closed, patternProperties: { "^name$": name } };
      const mixed = { type: ["object", "array"], properties: { name } };
      const nullable = { type: ["object", "null"] };
      const pair = { ...closed, properties: { name, id } };

      const source = doc({
        openapi: "3.1.2",
        components: {
          schemas: {
            Pattern: pattern,
            Mixed: mixed,
            Indexed: { allOf: [open, ref("Pattern")] },
            Repeated: { allOf: [pattern, { anyOf: [object, object] }] },
            Arrays: { allOf: [ref("Pattern"), ref("Mixed")] },
            Strings: {
              allOf: [{ ...mixed, type: ["string", "object"] }, optional],
            },
            Nullable: { allOf: [optional, nullable] },
            Both: {
              allOf: [
                { ...pattern, ...nullable },
                { ...open, ...nullable },
              ],
            },
            RequiredName: {
              allOf: [
                { ...optional, required: ["name"] },
                {
                  type: "object",
                  properties: { id },
                  additionalProperties: name,
                },
              ],
            },
            Labelled: {
              allOf: [
                pair,
                { type: "object", properties: { name: { const: "ok" } } },
              ],
            },
            Alternatives: {
              allOf: [
                open,
                pair,
                {
                  anyOf: [
                    { type: "object", properties: { name } },
                    { type: "object", properties: { id } },
                    { type: "array" },
                  ],
                },
              ],
            },
            Typed: {
              allOf: [pair, { type: "object", additionalProperties: name }],
            },
            Open: { allOf: [open, { type: "object", properties: { name } }] },
          },
        },
        paths: {
          "/arrays": save("arrays", ref("Arrays")),
          "/repeated": save("repeated", ref("Repeated")),
          "/indexed": save("indexed", ref("Indexed")),
        },
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        interface Named { name: string }
        interface Identified { id: number }
        declare const named: Named, idOnly: Identified;
        const valid: api.Indexed = named;
        const repeated: api.Repeated = named;
        const surplusKey: api.Repeated = {name:"yes", /*TS2353*/extra/*end*/: 1};
        const arrayObject: api.Arrays = named;
        const empty: api.Strings = {};
        const nullable: api.Nullable = named;
        const disjoint: api.Labelled = idOnly;
        const nullValue: api.Both = null;
        const required: api.RequiredName = named;
        const typed: api.Typed = named;
        const alternative: api.Alternatives = named;
        const /*TS2322*/list/*end*/: api.Alternatives = [];
        const more: api.Alternatives = {/*TS2353*/extra/*end*/: 1};
        const open: api.Open = {name:"yes", extra: true};
        const extra: api.Indexed = {name:"yes", /*TS2353*/extra/*end*/: 1};
        const unwanted: api.RequiredName = {name:"yes", /*TS2353*/extra/*end*/: "no"};
        const surplus: api.Both = {/*TS2353*/extra/*end*/: 1};
        const /*TS2322*/scalar/*end*/: api.Strings = "bad";
        const /*TS2322*/array/*end*/: api.Arrays = ["bad"];
        const /*TS2322*/nil/*end*/: api.Nullable = null;
        const label: api.Labelled = {/*TS2322*/name/*end*/:"bad"};
        const /*TS2322*/number/*end*/: api.Typed["id"] = 1;
        ${
          mode === "standalone"
            ? ""
            : `
          declare const items: api.Client["items"];
          items.arrays({body:named});
          items.indexed({body:named});
          items.repeated({body:named});
          interface WithExtra extends Named { extra: number }
          declare const withExtra: WithExtra;
          items.repeated({/*TS2322*/body/*end*/:withExtra});
          items.arrays({/*TS2322*/body/*end*/:[]});
          items.arrays({/*TS2322*/body/*end*/:["bad"]});
          items.indexed({body:{/*TS2322*/extra/*end*/:1}});
        `
        }
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );
});

describe.each(fetchModes)("Closed JSON forwarding (%s)", (mode) => {
  it("forwards generated models whose fields also occur on native bodies", async () => {
    const source = doc({
      openapi: "3.1.2",
      components: {
        schemas: {
          Name: { ...closed, properties: { name }, required: ["name"] },
          Choice: { oneOf: [key, ref("Name")] },
          Flags: {
            ...closed,
            properties: { id, name, constructor: true, toString: true },
          },
        },
      },
      paths: {
        "/name": save("name", ref("Name")),
        "/choice": save("choice", ref("Choice")),
        "/flags": save("flags", ref("Flags")),
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      declare const items: api.Client["items"];
      function byName<T extends api.Name>(body:T) { return items.name({body}) }
      function choose<T extends api.Choice>(body:T) { return items.choice({body}) }
      function omitted<T extends {constructor:undefined}>(body:T) {
        return items.flags({body});
      }
      function indexed<T extends {name:string,0:string}>(body:T) {
        return items.name({/*TS2322*/body/*end*/});
      }
      function native<T extends File>(body:T) {
        return items.choice({/*TS2322*/body/*end*/});
      }
      declare const file: File, named: api.Name, branded: api.Name & boolean;
      declare const both: {id:number,name:string}, union: File | api.Name;
      items.name({body:named});
      items.name({/*TS2322*/body/*end*/:file});
      items.name({/*TS2322*/body/*end*/:branded});
      items.choice({/*TS2322*/body/*end*/:both});
      items.choice({/*TS2322*/body/*end*/:union});
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("limits allOf fields to the names allowed by each closed object", async () => {
    const source = doc({
      openapi: "3.1.2",
      components: {
        schemas: {
          Key: key,
          Label: { type: "object", properties: { name } },
          Limited: { allOf: [ref("Key"), ref("Label")] },
          Indexed: {
            allOf: [ref("Key"), { type: "object", additionalProperties: id }],
          },
          Impossible: { allOf: [ref("Key"), { required: ["name"] }] },
        },
      },
      paths: {
        "/send": save("send", ref("Indexed")),
        "/limited": save("limited", ref("Limited"), "application/*"),
        "/indexed": save("indexed", ref("Indexed"), "application/*"),
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      declare const items: api.Client["items"];
      const contentType = "application/json";
      interface Row {id:number}
      declare const row: Row, extra: {id:number,name:string};
      declare const branded: Row & boolean, union: Row | (Row & boolean);
      declare const file: Row & File, missing:File;
      const indexed: api.Indexed = row;
      items.send({body:row});
      items.send({/*TS2322*/body/*end*/:branded});
      items.send({/*TS2322*/body/*end*/:union});
      items.indexed({contentType,/*TS2322*/body/*end*/:branded});
      items.indexed({contentType,/*TS2322*/body/*end*/:union});
      const original: api.Label = extra;
      const /*TS2322*/invalid/*end*/: api.Limited = extra;
      type Empty = Assert<Equal<api.Impossible,never>>;
      function limited<T extends api.Limited>(body:T) {
        return items.limited({contentType,body});
      }
      function indexedBody<T extends api.Indexed>(body:T) {
        return items.indexed({contentType,body});
      }
      function extraField<T extends {id:number,name:string}>(body:T) {
        return items.limited({contentType,/*TS2322*/body/*end*/});
      }
      function numeric<T extends {id:number,0:string}>(body:T) {
        return items.indexed({contentType,/*TS2322*/body/*end*/});
      }
      function callable<T extends {id:number} & (() => string)>(body:T) {
        return items.indexed({contentType,/*TS2322*/body/*end*/});
      }
      ${
        mode === "default"
          ? "items.limited({contentType,body:file});"
          : "items.limited({contentType,/*TS2322*/body/*end*/:file});"
      }
      items.limited({contentType,/*TS2322*/body/*end*/:missing});
      items.limited({contentType,/*TS2322*/body/*end*/:extra});
      items.indexed({contentType,/*TS2322*/body/*end*/:{id:1.5}});
    `
    );

    expect(issues).toStrictEqual([]);
  });
});
