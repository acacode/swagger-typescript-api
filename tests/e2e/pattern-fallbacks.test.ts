import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const text = { type: "string" };
const count = { type: "integer" };
const flag = { type: "boolean" };
const labels = { patternProperties: { "^to": text } };
const fallback = { unevaluatedProperties: count };

const source = schemaDocument("3.1.2", {
  Labels: labels,
  Row: { ...fallback, allOf: [labels] },
  Via: { ...fallback, allOf: [ref("Labels"), { items: count }] },
  Optional: {
    ...fallback,
    anyOf: [{ ...labels, properties: { constructor: flag } }, {}],
  },
  Dictionary: {
    ...fallback,
    anyOf: [{ ...labels, additionalProperties: flag }, {}],
  },
  Conditional: {
    ...fallback,
    if: { required: ["id"], properties: { enabled: flag } },
    else: labels,
  },
  Nested: {
    ...fallback,
    anyOf: [{ patternProperties: { "^to": { type: "array" } } }, {}],
  },
  Open: { ...fallback, allOf: [labels, { additionalProperties: true }] },
  Shared: {
    allOf: [
      ref("Row"),
      { properties: { amount: { ...count, format: "int64" } } },
    ],
  },
});

source.value.paths = {
  "/rows": {
    post: {
      operationId: "save",
      tags: ["items"],
      requestBody: {
        required: true,
        content: { "application/json": { schema: ref("Row") } },
      },
      responses: { 204: { description: "Saved" } },
    },
  },
};

describe("Scalar fallbacks for pattern properties", () => {
  it.each([...fetchModes, "standalone"] as const)(
    "bounds object values by the possible annotations in %s",
    async (mode) => {
      const calls =
        mode === "standalone"
          ? ""
          : `
          declare const items: api.Client["items"];
          interface Named { total: string; amount: number }
          declare const named: Named;
          items.save({ body: named });
          items.save({ body: { toJSON() { return { total: "ok" }; } } });
          function forward<T extends api.Row>(body: T) { items.save({ body }); }
        `;

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        const row: api.Row & api.Via = { total: "yes", toString: "own", amount: 1 };
        const array: api.Via = [1];
        const other: api.Row = false;
        const matched: api.Optional & api.Dictionary = { toString: "own", constructor: true };
        const fallback: api.Optional & api.Dictionary = { toString: 1, constructor: 2 };
        const selected: api.Conditional = { total: "yes" };
        const alternate: api.Conditional = { id: 1, enabled: true };
        const nested: api.Nested = { total: [1] };
        const unbounded: api.Open = { amount: [1] };
        const shared: api.Shared = { amount: 1n };
        const bad = { amount: false };
        const /*TS2322*/inline/*end*/: api.Row = bad;
        const /*TS2322*/alias/*end*/: api.Via = bad;
        const /*TS2322*/method/*end*/: api.Optional = { toString: true };
        const /*TS2322*/additional/*end*/: api.Dictionary = { toString: true };
        const /*TS2322*/conditional/*end*/: api.Conditional = { amount: [1] };
        ${calls}
        `
      );

      expect(issues).toStrictEqual([]);
    }
  );
});
