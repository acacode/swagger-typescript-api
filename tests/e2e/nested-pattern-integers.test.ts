import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const integer = { type: "integer" };
const decimal = { type: "number" };

const source = schemaDocument("3.1.2", {
  Totals: {
    type: "object",
    additionalProperties: integer,
    properties: {
      counts: {
        type: "object",
        patternProperties: { "^count": integer },
        additionalProperties: decimal,
      },
      measurements: {
        type: "object",
        patternProperties: { "^(?:cost|rate)": decimal },
        additionalProperties: integer,
      },
      ids: {
        type: "object",
        patternProperties: { "^id": { ...integer, format: "int64" } },
        additionalProperties: integer,
      },
      labels: {
        type: "object",
        patternProperties: { "^label": { type: "string" } },
        additionalProperties: integer,
      },
    },
  },
});

source.value.paths = {
  "/totals": {
    post: {
      operationId: "save",
      tags: ["items"],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Totals" },
          },
        },
      },
      responses: { 204: { description: "Saved" } },
    },
  },
};

describe.each(fetchModes)("Nested integer dictionaries (%s)", (mode) => {
  it("checks whole numbers only on the integer side of each pattern", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const save: api.Client["items"]["save"];
        declare const n: number, model: api.Totals;
        const counts = { count: 2, average: 1.5 };
        const measurements = { cost: 1.5, rate: -0.5, total: 0 };
        save({ body: { counts, measurements, ids: { id: 1n, total: 2 } } });
        save({ body: { counts: { count: n }, measurements: { total: n } } });
        save({ body: model });
        function forward<T extends number, U extends string>(count: T, label: U) {
          save({ body: { counts: { count }, labels: { label, total: count } } });
        }
        function make<T extends { count: number }>(fn: () => T) {
          save({ body: { counts: fn() } });
        }
        function siblings<T extends number>(average: T) {
          save({ body: { counts: { count: 2, average } } });
          save({ /*TS2322*/body/*end*/: { counts: { count: 1.5, average } } });
        }
        function spread<T extends api.Totals>(body: T) {
          save({ body: { ...body, measurements: { rate: 0.5 } } });
          save(/*TS2345*/{ body: { ...body, measurements: { total: 0.5 } } }/*end*/);
        }
        declare const indexed: { count: 1.5 } & Record<string, number>;
        save({ /*TS2322*/body/*end*/: { counts: indexed } });
        const fraction = { counts: { count: 1.5 } } as const;
        const request = { body: { measurements: { total: -0.25 } } } as const;
        save({ /*TS2322*/body/*end*/: { counts: { count: 1.5, average: n } } });
        save({ /*TS2322*/body/*end*/: fraction });
        save(/*TS2345*/request/*end*/);
        save({ /*TS2322*/body/*end*/: { measurements: { ...measurements, total: 0.5 } } });
        save({ /*TS2322*/body/*end*/: { ids: { id: 2n, other: 1.5 } } });
        save({ /*TS2322*/body/*end*/: { labels: { label: "ok", qty: 1e-7 } } });
      `
    );

    expect(issues).toStrictEqual([]);
  });
});
