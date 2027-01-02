import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { doc, fetchModes, generateForMode } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const integer = { type: "integer" };
const closed = { type: "object", unevaluatedProperties: false };
const present = { properties: { x: integer }, required: ["x"] };
const choice = { oneOf: [{ minimum: 1 }, present] };

const composed = {
  allOf: [ref("Shared"), { properties: { x: { const: 1 } } }],
};

const schemas = {
  Shared: { properties: { n: { type: "string" } } },
  Present: { ...closed, ...choice },
  Composed: { ...closed, oneOf: [{ minimum: 1 }, composed] },
  Mixed: { ...closed, anyOf: [{ prefixItems: [integer] }, composed] },
  Named: { ...closed, ...choice, properties: { label: { type: "string" } } },
  Builtins: {
    ...closed,
    ...choice,
    properties: { length: integer, toString: true },
  },
  Open: { type: "object", ...choice },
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

describe.each(fetchModes)("Closed object choices (%s)", (mode) => {
  it("rejects stored arrays while accepting named object arguments", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      declare const items: api.Client["items"];
      interface Label { label: string }
      declare const label: Label;
      const empty: api.Present = {};
      const named: api.Named = label;
      const methods: api.Builtins = { length: 1, toString: null };
      const open: api.Open = { other: true };
      const closed: api.Named = { label: "ok", /*TS2353*/other/*end*/: true };
      items.saveNamed({ body: label });
      items.savePresent({ body: {} });
      const iterable = { label: "x", *[Symbol.iterator]() { yield 1; } };
      const too: api.Named = iterable;
      items.saveNamed({ body: iterable });
      const stored = [1];
      const saved = { body: stored };
      const /*TS2322*/array/*end*/: api.Present = stored;
      const /*TS2322*/nested/*end*/: api.Composed = stored;
      const /*TS2322*/mixed/*end*/: api.Mixed = stored;
      const /*TS2322*/inherited/*end*/: api.Builtins = stored;
      items.savePresent({ /*TS2322*/body/*end*/: stored });
      items.saveComposed(/*TS2345*/saved/*end*/);
      items.saveBuiltins(/*TS2345*/saved/*end*/);
      `
    );

    expect(issues).toStrictEqual([]);
  });
});
