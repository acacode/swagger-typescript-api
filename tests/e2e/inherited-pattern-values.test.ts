import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const entry = ref("Entry");
const row = ref("Row");
const element = ref("Element");

const withField = {
  allOf: [{ properties: { x: { type: "string" } } }],
  unevaluatedProperties: { type: "integer" },
};

const schemas = {
  Row: {
    allOf: [entry, { allOf: [entry, {}] }],
    unevaluatedProperties: false,
  },
  Entry: {
    properties: { n: row },
    patternProperties: { "^n": entry, e$: row },
  },
  WithField: withField,
  ObjectWithField: { type: "object", ...withField },
  Conditional: {
    type: "object",
    ...withField,
    if: { required: ["flag"] },
    else: { required: ["constructor"] },
  },
  WithAlias: {
    allOf: [ref("Counts")],
    unevaluatedProperties: { type: "integer", format: "int64" },
  },
  WithPattern: {
    allOf: [{ patternProperties: { "^(?:to|val)": { type: "string" } } }],
    unevaluatedProperties: { type: "integer" },
  },
  WithAdditional: {
    allOf: [
      {
        patternProperties: { "^to": { type: "string" } },
        additionalProperties: { type: "boolean" },
      },
    ],
    unevaluatedProperties: { type: "integer" },
  },
  Bundle: {
    allOf: [element, { allOf: [element, {}] }],
    unevaluatedProperties: false,
  },
  Element: {
    prefixItems: [ref("Bundle")],
    patternProperties: { "^n": element, e$: element },
  },
  Counts: {
    patternProperties: { "^to": { type: "integer" } },
  },
  Identifiers: {
    patternProperties: { g$: { type: "integer", format: "int64" } },
  },
  Joint: { allOf: [ref("Counts"), ref("Identifiers")] },
  Inline: {
    type: "object",
    patternProperties: {
      "^to": { type: "integer" },
      g$: { type: "integer", format: "int64" },
    },
  },
  Allowed: {
    allOf: [
      { patternProperties: { "^to": { enum: [1, 2] } } },
      ref("Identifiers"),
    ],
  },
  Single: {
    patternProperties: {
      "^to": { const: 1 },
      g$: { type: "integer", format: "int64" },
    },
  },
  NoInfer: { type: "string" },
  Details: {
    allOf: [
      { patternProperties: { "^to": ref("NoInfer") } },
      { prefixItems: [row] },
    ],
  },
};

describe("Property patterns matching inherited methods", () => {
  it.each([...fetchModes, "standalone"] as const)(
    "accepts own keys matching recursive patterns on untyped objects (%s)",
    async (mode) => {
      const source = schemaDocument("3.1.2", schemas);

      source.value.paths = {
        "/save": {
          post: {
            operationId: "save",
            tags: ["items"],
            requestBody: {
              required: true,
              content: {
                "application/json": { schema: ref("Bundle") },
              },
            },
            responses: { 204: { description: "Done" } },
          },
        },
      };

      const calls =
        mode === "standalone"
          ? ""
          : `
            declare const items: api.Client["items"];
            declare const tuple: [0];
            items.save({ body: tuple });
            items.save({ body: [0] });
          `;

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
          ${calls}
          const owned: api.Row = { propertyIsEnumerable: false };
          const deep: api.Row = { n: { propertyIsEnumerable: 1 } };
          const empty: api.Row = {};
          const field: api.WithField = { constructor: 1 };
          const own: api.ObjectWithField = { constructor: 1 };
          interface Named { x: string }
          declare const named: Named;
          const inherited: api.ObjectWithField = named;
          const badField: api.ObjectWithField = { /*TS2322*/x/*end*/: 1 };
          const present: api.Conditional = { constructor: 1 };
          const /*TS2322*/absentKey/*end*/: api.Conditional = {};
          const badKey: api.Conditional = { /*TS2322*/constructor/*end*/: "x" };
          const alias: api.WithAlias = { toString: 1, valueOf: 1n };
          const /*TS2322*/small/*end*/: api.WithAlias = { valueOf: 1 };
          const pattern: api.WithPattern = { toString: "ok", constructor: 1 };
          const /*TS2322*/badPattern/*end*/: api.WithPattern = { toString: 1 };
          const additional: api.WithAdditional = { toString: "ok", constructor: true };
          const /*TS2322*/badExtra/*end*/: api.WithAdditional = { constructor: 1 };
          const inline: api.Inline = { toString: 1n };
          const joint: api.Joint = { toString: 1n };
          const member: api.Allowed = { toString: 2n };
          const /*TS2322*/missing/*end*/: api.Allowed = { toString: 3n };
          const single: api.Single = { toString: 1n };
          const /*TS2322*/multiple/*end*/: api.Single = { toString: 2n };
          const count: api.Counts = { toString: 1 };
          const /*TS2322*/wrongCount/*end*/: api.Counts = { toString: "1" };
          const notAnId: api.Inline = { /*TS2322*/toString/*end*/: 1 };
          const text: api.Row = "ok";
          const list: api.Row = [1];
          const label: api.Details = { toString: "label" };
          const absent: api.Details = {};
          const /*TS2322*/wrong/*end*/: api.Details = { toString: 1 };
        `
      );

      expect(issues).toStrictEqual([]);
    }
  );
});
