import { describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const text = { type: "string" };
const flag = { type: "boolean" };
const integer = { type: "integer" };
const exact = { ...integer, format: "int64" };
const labels = { $ref: "#/components/schemas/Labels" };

const source = schemaDocument("3.1.2", {
  Labels: {
    type: "object",
    patternProperties: { "^to": text },
    additionalProperties: flag,
  },
  Pair: {
    type: "object",
    required: ["left", "right"],
    properties: {
      left: {
        type: "object",
        patternProperties: { "^val": text },
        additionalProperties: flag,
      },
      right: labels,
      counts: {
        type: "object",
        patternProperties: { x$: integer },
        additionalProperties: flag,
      },
      ids: {
        type: "object",
        patternProperties: { "^item-": text },
        additionalProperties: exact,
      },
      shared: {
        type: "object",
        patternProperties: { "^to": integer, g$: exact },
        additionalProperties: flag,
      },
    },
    additionalProperties: integer,
  },
});

function save(operationId: string, schema: Raw, required: boolean) {
  return {
    post: {
      operationId,
      tags: ["items"],
      requestBody: {
        required,
        content: { "application/json": { schema } },
      },
      responses: { 204: { description: "Saved" } },
    },
  };
}

source.value.paths = {
  "/pairs": save("save", { $ref: "#/components/schemas/Pair" }, true),
  "/labels": save(
    "labels",
    {
      type: "object",
      properties: { right: labels },
      additionalProperties: true,
    },
    false
  ),
};

describe.each(fetchModes)("Nested pattern dictionaries (%s)", (mode) => {
  it("checks each submitted child against its own patterns and extra values", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const items: api.Client["items"];
        const left = { valueOf: "ok", other: true };
        const right = { toString: "ok", misc: false };
        const valid = { left, right };
        const bad = { left, right: { misc: "text" } };
        items.save({ body: valid });
        items.save({ body: { ...valid, count: 1, counts: { ax: 2 }, ids: { "item-1": "a", id: 3n } } });
        items.save({ body: { left: {}, right: { topic: "a", valueOf: true } } });
        declare const model: api.Pair;
        items.save({ body: model });
        items.save({ body: { ...model, count: 1 } });
        function forward<T extends api.Pair>(body: T) {
          items.save({ body });
        }
        function forwardChild<T extends { topic: string }>(right: T) {
          items.save({ body: { left, right } });
        }
        function forwardValues<T extends string, U extends number>(topic: T, ax: U) {
          items.save({ body: { left, right: { topic }, counts: { ax } } });
        }
        items.save({ body: { ...valid, shared: { toString: 1n } } });
        items.labels();
        items.labels({ body: { right: bad.right, toJSON() { return { right }; } } });
        items.labels({ /*TS2322*/body/*end*/: { right: bad.right } });
        items.save({ /*TS2741*/body/*end*/: { left } });
        items.save({ /*TS2322*/body/*end*/: { left, right: { misc: "text" } } });
        items.save({ /*TS2322*/body/*end*/: bad });
        items.save({ /*TS2322*/body/*end*/: { ...valid, left: { topic: "a" } } });
        items.save({ /*TS2322*/body/*end*/: { ...valid, counts: { ax: false } } });
        items.save({ /*TS2322*/body/*end*/: { ...valid, ids: { id: "text" } } });
        items.save({ /*TS2322*/body/*end*/: { ...valid, count: 1.5 } });
      `
    );

    expect(issues).toStrictEqual([]);
  });
});
