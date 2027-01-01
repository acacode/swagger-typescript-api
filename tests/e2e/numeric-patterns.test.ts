import { describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, fetchModes, generateForMode } from "../support.ts";

const integer = { type: "integer" };
const exact = { ...integer, format: "int64" };
const counts = { type: "object", patternProperties: { "^x": integer } };
const ids = { type: "object", patternProperties: { "^y": exact } };
const overlap = { type: "object", patternProperties: { "^xb": exact } };
const mixed = { allOf: [counts, ids] };

const formatted = (branch: "then" | "else") => ({
  if: integer,
  [branch]: { format: "int64" },
});

const literalSibling = (schema: Raw) => ({
  allOf: [
    counts,
    ids,
    { type: "object", patternProperties: { "^xb$": schema } },
  ],
});

const nested = (sub: typeof mixed | typeof overlap) => ({
  type: "object",
  required: ["sub"],
  properties: { sub },
});

function save(operationId: string, name: string) {
  return {
    post: {
      operationId,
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
  };
}

const source = doc({
  openapi: "3.1.2",
  info: { title: "Numeric keys", version: "1" },
  components: {
    schemas: {
      Mixed: mixed,
      Count: integer,
      Local: {
        type: "object",
        properties: { x: integer, id: exact },
        patternProperties: {
          "^x": { $ref: "#/components/schemas/Count" },
          "^y": exact,
        },
      },
      FormatOnly: {
        allOf: [
          { ...counts, additionalProperties: false },
          { type: "object", additionalProperties: { format: "int64" } },
        ],
      },
      Matching: { allOf: [nested(mixed), nested(overlap)] },
      Predicate: {
        allOf: [
          counts,
          {
            type: "object",
            patternProperties: {
              "^xb": formatted("then"),
            },
          },
        ],
      },
      ConditionalKey: literalSibling(formatted("then")),
      SplitKey: literalSibling({
        allOf: [{ anyOf: [integer, { format: "int64" }] }, { format: "int64" }],
      }),
      ConditionalFallback: {
        allOf: [
          { type: "object", additionalProperties: integer },
          { type: "object", patternProperties: { "^xb$": formatted("then") } },
          ids,
        ],
      },
      Variable: {
        type: "object",
        patternProperties: {
          "^x": integer,
          "^xb$": {
            allOf: [{ anyOf: [integer, { maximum: 1 }] }, { format: "int64" }],
          },
        },
      },
      Declared: { ...counts, properties: { xa: exact } },
      Exception: {
        allOf: [
          counts,
          {
            type: "object",
            properties: { x: integer },
            additionalProperties: exact,
          },
        ],
      },
    },
  },
  paths: {
    "/store": save("store", "Mixed"),
    "/extra": save("extra", "Exception"),
  },
});

describe.each(fetchModes)("Numeric patterns (%s)", (mode) => {
  it("widens numeric indexes only for possible int64 keys", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        type X = Assert<Equal<api.Mixed["xa"], number>>;
        type Y = Assert<Equal<api.Mixed["ya"], bigint>>;
        type LocalX = Assert<Equal<api.Local["xb"], number>>;
        type ClosedX = Assert<Equal<api.FormatOnly["xa"], number>>;
        const mixed: api.Mixed = {xa: 1, ya: 2n};
        const wrong: api.Mixed = {/*TS2322*/xa/*end*/: 1n};
        const local: api.Local = {x: 1, xa: 2, y: 3n, id: 4n};
        const bad: api.Local = {/*TS2322*/xa/*end*/: 1n};
        const inner: api.Matching = {sub: {xa: 1, xb: 2n, y: 3n}};
        const promoted: api.Predicate = {xa: 1, xb: 2n};
        const conditional: api.ConditionalKey = {xb: 2n};
        const split: api.SplitKey = {xb: 2};
        const fallback: api.ConditionalFallback = {xb: 2n};
        const small: api.Variable = {xb: 1};
        const large: api.Variable = {xb: 2n};
        const malformed: api.ConditionalKey = {/*TS2322*/xb/*end*/: 2};
        const implicit: api.SplitKey = {/*TS2322*/xb/*end*/: 2n};
        const nonNumeric: api.Variable = {/*TS2322*/xb/*end*/: "2"};
        const declared: api.Declared = {xa: 1n, xb: 2};
        const exception: api.Exception = {x: 1, xa: 2n};
        declare const items: api.Client["items"];
        items.store({body: mixed});
        items.extra({body: exception});
        items.extra({body: {x: 1, xa: 2n}});
        items.extra({body: {x: 1, /*TS2322*/xa/*end*/: 2}});
        declare const saved: api.ExtraInput;
        items.extra(saved);
        items.store({body: {/*TS2322*/xa/*end*/: 1n}});
      `
    );

    expect(issues).toStrictEqual([]);
  });
});
