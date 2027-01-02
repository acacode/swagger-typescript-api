import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const integer = { type: "integer" };
const count = { $ref: "#/components/schemas/Count" };
const decimal = { type: "number" };

const source = schemaDocument("3.1.2", {
  Count: integer,
  Stats: {
    type: "object",
    properties: { toString: count, "a.b": integer, average: decimal },
    additionalProperties: decimal,
  },
  Row: {
    type: "object",
    additionalProperties: integer,
    properties: {
      stats: { $ref: "#/components/schemas/Stats" },
      metrics: {
        type: "object",
        properties: { rate: decimal, label: { type: "string" } },
        additionalProperties: count,
      },
      counts: {
        type: "object",
        patternProperties: { "^countA$": count },
        additionalProperties: decimal,
      },
      costs: {
        type: "object",
        patternProperties: { "^rate$": decimal },
        additionalProperties: count,
      },
      input: {
        type: "object",
        properties: {
          created: { ...decimal, readOnly: true },
          units: { ...integer, writeOnly: true },
        },
        additionalProperties: decimal,
      },
      open: {
        type: "object",
        properties: { total: integer },
        additionalProperties: true,
      },
    },
  },
});

source.value.paths = {
  "/rows": {
    post: {
      operationId: "save",
      tags: ["items"],
      requestBody: {
        required: true,
        content: {
          "application/json": { schema: { $ref: "#/components/schemas/Row" } },
        },
      },
      responses: { 204: { description: "Saved" } },
    },
  },
};

describe.each(fetchModes)("Nested scalar fields (%s)", (mode) => {
  it("distinguishes integer properties and references from decimal siblings", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const save: api.Client["items"]["save"];
        declare const value: number, stats: api.Stats, row: api.RowInput;
        const metrics = { rate: 0.5, label: "test", total: 2 };
        save({ body: row });
        save({ body: { stats, metrics } });
        save({ body: { stats: { toString: 1, "a.b": 2, axb: 0.5 }, metrics: { ...metrics, total: value } } });
        save({ body: { counts: { countA: 1, other: 0.5 }, costs: { rate: 0.5, other: 1 } } });
        save({ body: { open: { toJSON() { return { total: 1 }; } } } });
        function forward<T extends 1 | 2>(n: T) {
          save({ body: { stats: { toString: n, average: 0.5 }, metrics: { total: n } } });
        }
        function branded<T extends number & { readonly id: unique symbol }>(units: T) {
          save({ body: { input: { units }, metrics: { total: units } } });
        }
        save({ /*TS2322*/body/*end*/: { input: { units: 0.5 } } });
        const fraction = { stats: { toString: 1.5 } } as const;
        save({ /*TS2322*/body/*end*/: fraction });
        save({ /*TS2322*/body/*end*/: { stats: { "a.b": -0.5 } } });
        save({ /*TS2322*/body/*end*/: { metrics: { ...metrics, total: 1.5 } } });
        save({ /*TS2322*/body/*end*/: { counts: { countA: 0.5 } } });
        save({ /*TS2322*/body/*end*/: { costs: { rate: 0.5, other: 0.5 } } });
      `
    );

    expect(issues).toStrictEqual([]);
  });
});
