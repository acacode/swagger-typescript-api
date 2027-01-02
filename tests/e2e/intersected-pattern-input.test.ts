import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const integer = { type: "integer" };
const exact = { ...integer, format: "int64" };

const source = schemaDocument("3.1.2", {
  Counts: {
    allOf: [{ patternProperties: { "^to": integer } }],
    unevaluatedProperties: exact,
  },
  Count: { anyOf: [integer, { type: "null" }] },
  Values: { patternProperties: { "^x": ref("Count") } },
  Other: { patternProperties: { g$: { format: "int64" } } },
  Joined: { allOf: [ref("Values"), ref("Other")] },
  Flags: {
    allOf: [ref("Values")],
    unevaluatedProperties: { type: "boolean" },
  },
});

function save(operationId: string, name: string, required = true) {
  return {
    post: {
      operationId,
      tags: ["items"],
      requestBody: {
        required,
        content: { "application/json": { schema: ref(name) } },
      },
      responses: { 204: { description: "Saved" } },
    },
  };
}

source.value.paths = {
  "/counts": save("counts", "Counts"),
  "/joined": save("joined", "Joined", false),
  "/flags": save("flags", "Flags"),
};

describe.each(fetchModes)("Intersected pattern inputs (%s)", (mode) => {
  it("checks integer literals only on matched object keys", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const items: api.Client["items"], n: number;
        const fraction = { toString: 1.5 } as const;
        items.counts({ body: {} });
        items.counts({ body: { toString: 0, total: 1, id: 1n } });
        items.counts({ body: { toString: n, total: n } });
        items.counts({ body: { toString() { return "text"; } } });
        items.counts({ body: { toJSON() { return { total: 1 }; } } });
        items.counts({ body: { total: 1.5, toJSON() { return { total: 1 }; } } });
        const projected = { toJSON: () => ({ total: 1.5 } as const) };
        items.counts({ /*TS2322*/body/*end*/: projected });
        items.counts({ body: [1.5] });
        items.counts({ body: 1.5 });
        items.counts({ /*TS2322*/body/*end*/: fraction });
        items.counts({ /*TS2322*/body/*end*/: { toString: 1.5 } });
        items.counts({ /*TS2322*/body/*end*/: { total: 1.5 } });
        function forward<T extends api.CountsInput>(input: T) {
          return items.counts(input);
        }
        function send<T extends api.Counts>(body: T) {
          return items.counts({ body });
        }
        function count<T extends number>(total: T) {
          return items.counts({ body: { total } });
        }
        items.joined();
        declare const maybe: { x?: 1.5 } | null;
        items.joined({ /*TS2322*/body/*end*/: maybe });
        items.joined({ body: { x: null, xy: 1, other: 1.5 } });
        items.joined({ /*TS2322*/body/*end*/: { xy: 1.5 } });
        items.flags({ body: { x: 1, other: true } });
        items.flags({ /*TS2322*/body/*end*/: { x: 1, other: 1 } });
        items.flags({ /*TS2322*/body/*end*/: { x: 1.5, other: true } });
      `
    );

    expect(issues).toStrictEqual([]);
  });
});
