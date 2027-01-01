import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { doc, fetchModes, generateForMode } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const text = { type: "string" };
const count = { type: "integer" };
const label = { properties: { label: text } };
const fallback = { unevaluatedProperties: count };
const choice = { ...fallback, anyOf: [label, { required: ["amount"] }] };

const schemas = {
  Label: label,
  Inline: { ...fallback, allOf: [label] },
  Via: { ...fallback, allOf: [{ minimum: 1 }, ref("Label")] },
  Named: { ...fallback, type: "object", allOf: [ref("Label")] },
  Choice: choice,
  Row: { ...choice, type: "object" },
  Compound: {
    ...fallback,
    anyOf: [{}, { allOf: [ref("Label"), { properties: { x: { const: 1 } } }] }],
  },
  Closed: {
    type: "object",
    anyOf: [
      { properties: { label: count } },
      label,
      { properties: { amount: count }, required: ["amount"] },
    ],
    unevaluatedProperties: false,
  },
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

describe.each(fetchModes)("Typed unevaluated properties (%s)", (mode) => {
  it("keeps scalar declarations separate from fallback and presence-only names", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      const values = { label: "data", amount: 2 };
      const ok: api.Inline & api.Via & api.Named & api.Choice & api.Row & api.Closed = values;
      const list: api.Via = [true];
      const scalar: api.Inline = false;
      const alternative: api.Row = { label: 1, amount: 2 };
      const optional: { label?: string; value: number } = { value: 2 };
      const saved: api.Inline = optional;
      const branchOptional: api.Choice = optional;
      const rowOptional: api.Row = optional;
      declare const complete: { label?: string | number; amount: number };
      const both: api.Row = complete;
      const empty: api.Closed = {};
      const either: api.Closed = { label: 123 };
      const mixed: api.Compound = { label: "data", x: 1, value: 2 };
      interface Named { label?: string; amount: number }
      interface Other { amount: number }
      declare const named: Named, other: Other;
      const byName: api.Named = named;
      const byOther: api.Named = other;
      declare const alternativeLabel: { label?: string | number; x?: 1 };
      const typed: api.Compound = alternativeLabel;
      const textOnly = { unrelated: "bad" };
      const /*TS2322*/inlineText/*end*/: api.Inline = textOnly;
      const /*TS2322*/viaText/*end*/: api.Via = textOnly;
      const /*TS2322*/rowText/*end*/: api.Row = textOnly;
      const /*TS2322*/mixedText/*end*/: api.Compound = textOnly;
      const extras = { amount: false };
      const wrong = { amount: "bad" };
      const /*TS2322*/inline/*end*/: api.Inline = extras;
      const /*TS2322*/via/*end*/: api.Via = extras;
      const /*TS2322*/branch/*end*/: api.Choice = wrong;
      const /*TS2322*/row/*end*/: api.Row = wrong;
      const /*TS2322*/field/*end*/: api.Compound = { x: "bad" };
      const /*TS2322*/closed/*end*/: api.Closed = wrong;
      const extra = { other: 1 };
      const /*TS2559*/unrelated/*end*/: api.Closed = extra;
      declare const items: api.Client["items"];
      items.saveNamed({ body: named });
      declare const model: api.Named;
      const extended = { ...model, count: 1 };
      items.saveNamed({ body: extended });
      items.saveNamed({ body: { ...model, count: 1 } });
      items.saveNamed({ body: { ...model, constructor: 1 } });
      items.saveNamed({ /*TS2322*/body/*end*/: { ...model, toString: 1.5 } });
      items.saveNamed({ /*TS2322*/body/*end*/: { ...model, count: "bad" } });
      items.saveVia({ body: named });
      items.saveChoice({ body: named });
      items.saveChoice({ body: optional });
      items.saveRow({ body: optional });
      items.saveRow({ body: complete });
      items.saveRow({ body: { label: 2, amount: 1 } });
      items.saveVia({ /*TS2322*/body/*end*/: extras });
      items.saveChoice({ /*TS2322*/body/*end*/: wrong });
      items.saveRow({ /*TS2322*/body/*end*/: { amount: 1.5 } });
      function submit<T extends api.Named>(body: T) { return items.saveNamed({ body }); }
      function send<T extends api.SaveRowInput>(input: T) { return items.saveRow(input); }
      `
    );

    expect(issues).toStrictEqual([]);
  });
});
