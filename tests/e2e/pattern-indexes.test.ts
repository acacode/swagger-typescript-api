import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const text = { type: "string" };
const flag = { type: "boolean" };
const count = { type: "integer" };

const left = { type: "object", patternProperties: { "^to": text } };
const right = { type: "object", patternProperties: { "^val": text } };
const typed = { ...left, additionalProperties: flag };
const labels = { type: "object", patternProperties: { "^label-": text } };
const flags = { type: "object", patternProperties: { "-ready$": flag } };

const pair = {
  type: "object",
  required: ["left", "right"],
  additionalProperties: count,
};

const source = schemaDocument("3.1.2", {
  Open: { ...pair, properties: { left, right } },
  Either: { allOf: [{ anyOf: [left, right] }, { type: "object" }] },
  Typed: {
    ...pair,
    properties: {
      left: typed,
      right: { ...right, additionalProperties: flag },
    },
  },
  Direct: typed,
  Shared: {
    allOf: [
      { ...labels, additionalProperties: count },
      {
        ...right,
        patternProperties: { "^val": { ...count, format: "int64" } },
      },
    ],
  },
  Entries: { ...pair, properties: { left: labels, right: flags } },
  Checked: {
    ...pair,
    properties: {
      left: {
        type: "object",
        patternProperties: { "^label-": { ...text, minLength: 1 } },
      },
      right: labels,
    },
  },
  Choices: { anyOf: [labels, flags] },
  Mixed: { type: "object", anyOf: [labels, left] },
  Numeric: {
    type: "object",
    anyOf: [
      { type: "object", patternProperties: { x$: count } },
      { type: "object", patternProperties: { g$: count } },
    ],
  },
  Alias: { anyOf: [labels, flags] },
  Intersected: {
    type: "object",
    additionalProperties: count,
    allOf: [{ $ref: "#/components/schemas/Alias" }],
  },
  Bare: {
    allOf: [{ patternProperties: labels.patternProperties }],
    unevaluatedProperties: count,
  },
});

describe("Pattern dictionaries in index signatures", () => {
  it.each([...fetchModes, "standalone"] as const)(
    "keeps each field's constraints on its own keys in %s",
    async (mode) => {
      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        const open: api.Open = {left: {valueOf: 1}, right: {toString: 2}};
        const to: api.Either = {toString: 1};
        const value: api.Either = {valueOf: 1};
        const both: api.Either = {/*TS2322*/toString/*end*/: 1, /*TS2322*/valueOf/*end*/: 1};
        const extra: api.Typed = {left: {valueOf: true}, right: {toString: false}};
        const matched: api.Typed = {left: {toString: "a"}, right: {valueOf: "b"}};
        const direct: api.Direct = {toString: "ok", valueOf: true};
        const spread: api.Direct = {...direct, other: false};
        const pattern: api.Typed["left"] = {/*TS2322*/toString/*end*/: true};
        const fallback: api.Typed["left"] = {/*TS2322*/valueOf/*end*/: "bad"};
        const shared: api.Shared = {valueOf: 1n};
        const entries: api.Entries = {left: {"a-ready": 1}, right: {"label-a": 2}};
        const own: api.Entries = {left: {toString: 1}, right: {valueOf: true}};
        const label: string | undefined = entries.left["label-key"];
        const ready: boolean | undefined = entries.right["a-ready"];
        const invalid: api.Entries = {left: {/*TS2322*/"label-a"/*end*/: 1}, right: {}};
        const checked: api.Checked = {left: {"label-a": "ok"}, right: {}};
        const wrongLabel: api.Checked = {left: {/*TS2322*/"label-a"/*end*/: 1}, right: {}};
        const choice: api.Choices = {"label-a": true, "a-ready": true, constructor: 1};
        const intersected: api.Intersected = {constructor: 1, toString: 2};
        const mixed: api.Mixed = {"label-a": "ok", toString: 1};
        const mismatch: api.Mixed = {"label-a": 1, /*TS2322*/toString/*end*/: 1};
        const numeric: api.Numeric = {ax: 1, toString: "ok"};
        const invalidNumber: api.Numeric = {ax: "s", /*TS2322*/toString/*end*/: "s"};
        const /*TS2322*/neither/*end*/: api.Choices = {"label-a": true, "a-ready": "bad"};
        const bare: api.Bare = {"label-a": "ok", toString: 1};
        const /*TS2322*/wrong/*end*/: api.Bare = {"label-a": false};
        `
      );

      expect(issues).toStrictEqual([]);
    }
  );
});
