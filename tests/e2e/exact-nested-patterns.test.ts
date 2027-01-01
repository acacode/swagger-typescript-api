import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const integer = { type: "integer" };
const decimal = { type: "number" };
const text = { type: "string" };

const source = schemaDocument("3.1.2", {
  Methods: {
    type: "object",
    patternProperties: { "^toString$": integer },
    additionalProperties: decimal,
  },
  Row: {
    type: "object",
    properties: {
      methods: { $ref: "#/components/schemas/Methods" },
      metrics: {
        type: "object",
        patternProperties: { "^ratio$": decimal },
        additionalProperties: integer,
      },
      labels: {
        type: "object",
        patternProperties: { "^label$": text },
        additionalProperties: integer,
      },
      open: {
        type: "object",
        patternProperties: { "^label$": text },
        additionalProperties: true,
      },
    },
    additionalProperties: integer,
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

describe.each(fetchModes)("Exact nested patterns (%s)", (mode) => {
  it("checks the projected name and additional values independently", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const save: api.Client["items"]["save"];
        declare const methods: api.Methods, value: number;
        save({ body: { methods } });
        save({ body: { methods: {}, metrics: { ratio: 0.5, other: 1 } } });
        save({ body: { methods: { toString: 2, toStringExtra: 1.5 }, labels: { label: "ok", other: 3 } } });
        save({ body: { methods: { toString: value } } });
        save({ body: { open: { label: "value", other: undefined } } });
        save({ body: { open: { toJSON() { return { label: "ok" }; } } } });
        function forward<T extends number>(count: T) {
          save({ body: { methods: { toString: count }, metrics: { total: count } } });
        }
        const fraction = { methods: { toString: 1.5 } } as const;
        save({ /*TS2322*/body/*end*/: fraction });
        save({ /*TS2322*/body/*end*/: { methods: { toString: -0.5 } } });
        save({ /*TS2322*/body/*end*/: { metrics: { ratio: 1.5, ratio2: 0.5 } } });
        save({ /*TS2322*/body/*end*/: { labels: { label: "ok", qty: 0.5 } } });
      `
    );

    expect(issues).toStrictEqual([]);
  });
});
