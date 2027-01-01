import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument, validators } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const count = { type: "integer" };
const text = { type: "string" };
const flag = { properties: { x: { const: 1 } } };
const dictionary = { additionalProperties: text };

const schemas = {
  Flag: flag,
  Counts: {
    type: "object",
    anyOf: [{}, flag],
    unevaluatedProperties: count,
  },
  Strings: {
    type: "object",
    anyOf: [dictionary, ref("Flag")],
    unevaluatedProperties: false,
  },
  Labelled: {
    anyOf: [{ properties: { label: text } }, {}],
    unevaluatedProperties: count,
  },
  Rows: { prefixItems: [ref("Recursive")] },
  Label: { allOf: [ref("Rows"), flag] },
  Recursive: {
    anyOf: [ref("Rows"), ref("Label")],
    unevaluatedProperties: count,
    unevaluatedItems: false,
  },
  Wide: {
    anyOf: [{}, { properties: { id: { ...count, format: "int64" } } }],
    unevaluatedProperties: count,
  },
};

function save(operationId: string, model: string) {
  return {
    post: {
      operationId,
      tags: ["items"],
      requestBody: {
        required: true,
        content: { "application/json": { schema: ref(model) } },
      },
      responses: { 204: { description: "Saved" } },
    },
  };
}

describe("Typed fallbacks in anyOf", () => {
  it.each([...fetchModes, "standalone"] as const)(
    "bounds the possible values of evaluated and remaining properties in %s",
    async (mode) => {
      const source = schemaDocument("3.1.2", schemas);
      source.value.paths = {
        "/counts": save("counts", "Counts"),
        "/strings": save("strings", "Strings"),
        "/labelled": save("labelled", "Labelled"),
      };

      const calls =
        mode === "standalone"
          ? ""
          : `
        declare const items: api.Client["items"];
        interface Named { label: string; n: number }
        declare const row: Named;
        items.labelled({ body: row });
        items.counts({ body: valid });
        items.counts({ /*TS2322*/body/*end*/: { x: 1.5 } });
        items.counts({ /*TS2322*/body/*end*/: { y: 1.5 } });
        items.strings({ body: flag });
        interface Strings { y: string }
        declare const words: Strings;
        items.strings({ body: words });
        items.strings({ body: { x: "open", y: "ok" } });
        items.strings({ /*TS2322*/body/*end*/: other });
        interface WithExtra { x: 1; y: number }
        declare const wrongRow: WithExtra;
        items.strings({ /*TS2322*/body/*end*/: wrongRow });
        function forward<T extends api.Counts>(body: T) { items.counts({ body }); }
        function strings<T extends api.StringsInput>(input: T) { items.strings(input); }
      `;

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        const valid = { x: 2, y: 1, propertyIsEnumerable: 1 };
        const counts: api.Counts = valid;
        const indexed: number | undefined = counts.extra;
        const flag = { x: 1 } as const;
        declare const optional: { x?: 1 };
        const finite: api.Strings = flag;
        const absent: api.Strings = optional;
        const stored = { x: "text", y: "ok", toString: "own" };
        const open: api.Strings = stored;
        const label: api.Labelled = { label: "ok", y: 1 };
        const recursive: api.Recursive = [[valid]];
        const wide: api.Wide = { id: 1n, y: 1 };
        const wrong = { x: "text" };
        const other = { y: 1 } as const;
        const /*TS2322*/named/*end*/: api.Counts = wrong;
        const /*TS2322*/nested/*end*/: api.Recursive = wrong;
        const /*TS2322*/wrongKey/*end*/: api.Strings = other;
        const invalid = { label: "ok", y: false };
        const /*TS2322*/extra/*end*/: api.Labelled = invalid;
        ${calls}
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it("applies a fallback only to keys left by successful branches", async () => {
    const accepts = await validators("3.1.2", schemas);

    expect(accepts("Counts", { x: 2, y: 1 })).toBeTruthy();
    expect(accepts("Counts", { x: 1.5 })).toBeFalsy();
    expect(accepts("Strings", { x: 1 })).toBeTruthy();

    expect(accepts("Strings", { y: 1 })).toBeFalsy();
    expect(accepts("Strings", { x: 1, y: "ok" })).toBeFalsy();
  });
});
