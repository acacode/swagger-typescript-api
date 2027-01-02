import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { doc, fetchModes, generateForMode } from "../support.ts";

const text = { type: "string" };
const integer = { type: "integer" };
const mixed = { type: ["object", "array"], items: text };

const codes = {
  type: "object",
  additionalProperties: false,
  patternProperties: { "^a[0-9]": text },
};

const either = { oneOf: [{ required: ["a"] }, { required: ["b"] }] };

const schemas = {
  Codes: { allOf: [mixed, codes] },
  Optional: { allOf: [mixed, codes] },
  Methods: {
    allOf: [
      { oneOf: [{ required: ["toString"] }, { required: ["a1"] }] },
      { ...codes, properties: { toString: text } },
    ],
  },
  Impossible: { allOf: [either, codes] },
  Named: {
    allOf: [either, { ...codes, properties: { a: text, b: text } }],
  },
  Selected: {
    allOf: [{ oneOf: [{ required: ["a1"] }, { required: ["a2"] }] }, codes],
  },
  Counts: {
    allOf: [
      mixed,
      {
        ...codes,
        properties: { name: text, size: integer },
        patternProperties: { "^🚆[0-9]": integer },
      },
    ],
  },
};

const source = doc({
  openapi: "3.1.2",
  info: { title: "Digit prefixes", version: "1" },
  components: { schemas },
  paths: Object.fromEntries(
    Object.keys(schemas).map((name) => [
      `/${name}`,
      {
        post: {
          operationId: `save${name}`,
          tags: ["items"],
          requestBody: {
            required: name !== "Optional",
            content: {
              "application/json": {
                schema: { $ref: `#/components/schemas/${name}` },
              },
            },
          },
          responses: { 204: { description: "Done" } },
        },
      },
    ])
  ),
});

describe.each(fetchModes)("Digit prefixes in intersections (%s)", (mode) => {
  it("checks submitted names independently of array and required siblings", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const items: api.Client["items"], codes: api.Codes;
        const saved = {body: {a1: "x", a3: "y"}};
        const extra = {body: {a1: "x", toString: "y"}};
        const other = {body: {a: "x", toString: "y"}};
        items.saveCodes({body: codes});
        items.saveCodes(saved);
        items.saveMethods({body: {toString: "x", a3: "y"}});
        items.saveOptional();
        items.saveCodes({body: {a0: "x", "a1\\n": "y", a9x: "z"}});
        items.saveCodes({/*TS2322*/body/*end*/: []});
        items.saveCodes({body: {/*TS2322*/a1/*end*/: 1}});
        items.saveCodes({/*TS2322*/body/*end*/: {constructor: "x"}});
        items.saveCodes({/*TS2322*/body/*end*/: {toString: "x"}});
        items.saveCodes({/*TS2322*/body/*end*/: other.body});
        items.saveCodes(/*TS2345*/extra/*end*/);
        items.saveImpossible({/*TS2322*/body/*end*/: {a: "x", toString: "y"}});
        items.saveImpossible(/*TS2345*/other/*end*/);
        items.saveSelected(saved);
        items.saveSelected({body: {a2: "x"}});
        items.saveSelected({/*TS2322*/body/*end*/: {}});
        items.saveSelected({/*TS2322*/body/*end*/: {a1: "x", a2: "x"}});
        items.saveSelected(/*TS2345*/extra/*end*/);
        items.saveNamed({body: {a: "x", a9: "y"}});
        items.saveNamed({/*TS2322*/body/*end*/: {b: "x", wrong: "y"}});
        items.saveCounts({body: {name: "x", size: 2, "🚆9y": 1}});
        items.saveCounts({/*TS2322*/body/*end*/: {"🚆٩": 1}});
        items.saveCounts({/*TS2322*/body/*end*/: {"🚆9": 1.5}});
        items.saveCounts({/*TS2322*/body/*end*/: {size: 1.5}});
        const fraction = {body: {name: "x", "🚆1": 1.5}} as const;
        items.saveCounts(/*TS2345*/fraction/*end*/);
        function generic<T extends {a1: string}>(body: T) {
          items.saveCodes({body});
          items.saveOptional({body});
          items.saveSelected({body});
        }
        function relay<T extends {body: {a1: string}}>(input: T) {
          items.saveCodes(input);
          items.saveSelected(input);
          items.saveMethods(input);
        }
        function forward<T extends api.SaveCodesInput>(input: T) {
          items.saveCodes(input);
        }
        function pass<T extends api.SaveSelectedInput>(input: T) {
          items.saveSelected(input);
        }
        function selected<T extends api.Selected>(body: T) {
          items.saveSelected({body});
        }
      `
    );

    expect(issues).toStrictEqual([]);
  });
});
