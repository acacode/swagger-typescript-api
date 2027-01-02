import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { doc, fetchModes, generateForMode } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const field = { properties: { x: { const: 1 } } };
const closed = { unevaluatedProperties: false };
const prefix = { prefixItems: [{ type: "integer" }] };
const composed = { allOf: [ref("Name"), ref("Field")] };

const schemas = {
  Field: field,
  Name: { properties: { n: { type: "string" } } },
  Numeric: { ...closed, type: "object", anyOf: [{ minimum: 1 }, field] },
  Mixed: { ...closed, anyOf: [prefix, ref("Field")] },
  Nested: { ...closed, allOf: [{ anyOf: [{}, field] }] },
  Choice: { anyOf: [{}, ref("Field")] },
  Alias: { ...closed, ...ref("Choice") },
  Parent: {
    ...closed,
    type: "object",
    properties: { y: true },
    anyOf: [{}, composed],
  },
  Sibling: { ...closed, anyOf: [{ properties: { y: true } }, composed] },
  Directed: {
    ...closed,
    type: "object",
    properties: { id: { type: "string", readOnly: true } },
    required: ["id"],
    anyOf: [{ minimum: 1 }, field],
  },
  Large: {
    ...closed,
    type: "object",
    anyOf: [
      prefix,
      { properties: { value: { type: "integer", format: "int64" } } },
    ],
  },
  Pair: { ...closed, anyOf: [prefix, composed] },
  Related: {
    ...closed,
    anyOf: [ref("Prefix"), { allOf: [ref("Prefix"), composed] }],
  },
  Shared: { ...closed, anyOf: [ref("Left"), ref("Right")] },
  Left: ref("Prefix"),
  Right: { allOf: [ref("Prefix"), field] },
  Prefix: { prefixItems: [ref("Shared")] },
};

function save(name: string) {
  return {
    post: {
      operationId: `save${name}`,
      tags: ["items"],
      requestBody: {
        required: true,
        content: { "application/json": { schema: ref(name) } },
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

describe.each(fetchModes)("Properties evaluated by anyOf (%s)", (mode) => {
  it("uses declarations from successful arms including shared array aliases", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      interface One { x: 1 }
      interface Zero { x: 0 }
      declare const yes: One, no: Zero, saved: { body: Zero };
      declare const items: api.Client["items"];
      const one: api.Numeric & api.Mixed & api.Shared & api.Nested & api.Alias = yes;
      const input: api.DirectedInput = yes;
      const output: api.Directed = { id: "number", x: 1 };
      const /*TS2741*/missingId/*end*/: api.Directed = yes;
      const wide: api.Large = { value: 1n };
      const rounded: api.Large = { /*TS2322*/value/*end*/: 1 };
      const omitted: api.Parent = { y: 1 };
      const both: api.Parent = { n: "ok", x: 1 };
      const array: api.Mixed = [false];
      const recursive: api.Shared = [[{ x: 1 }], false];
      const scalar: api.Shared = null;
      const pair: api.Pair & api.Related = yes;
      declare const unrelated: { y: 1 }, extra: { n: true };
      const /*TS2322*/unrelatedField/*end*/: api.Pair = unrelated;
      const /*TS2322*/unrelatedName/*end*/: api.Shared = extra;
      items.saveShared({ /*TS2322*/body/*end*/: extra });
      items.saveNumeric({ body: yes });
      items.saveMixed({ body: yes });
      items.saveShared({ body: yes });
      const /*TS2322*/numeric/*end*/: api.Numeric = no;
      const /*TS2322*/bare/*end*/: api.Mixed = no;
      const /*TS2322*/nested/*end*/: api.Nested = no;
      const /*TS2322*/alias/*end*/: api.Alias = no;
      const /*TS2322*/shared/*end*/: api.Shared = no;
      const badChild: [{ x: 0 }] = [{ x: 0 }];
      const /*TS2322*/child/*end*/: api.Shared = badChild;
      const /*TS2322*/sibling/*end*/: api.Sibling = no;
      const /*TS2322*/parent/*end*/: api.Parent = no;
      items.saveNumeric({ /*TS2322*/body/*end*/: no });
      items.saveMixed(/*TS2345*/saved/*end*/);
      items.saveShared(/*TS2345*/saved/*end*/);
      `
    );

    expect(issues).toStrictEqual([]);
  });
});
