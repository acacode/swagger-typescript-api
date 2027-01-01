import { describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const branch = (key: "then" | "else", arm: Raw) => ({ [key]: arm });
const required = ["flag"];
const flag = { type: "boolean" };

const base = {
  type: "object",
  properties: { known: { type: "integer" }, flag },
  required: ["known"],
};

const positive = {
  required: ["label"],
  properties: { label: { type: "string" } },
};

const active = { required, properties: { flag: { const: true } } };
const closed = { unevaluatedProperties: false };

const bounded = {
  ...base,
  additionalProperties: false,
  properties: {
    ...base.properties,
    ...positive.properties,
    reason: { type: "integer" },
  },
};

const directional = (field: Raw) => ({
  ...base,
  additionalProperties: false,
  if: active,
  ...branch("then", { required: ["extra"], properties: { extra: field } }),
});

const source = schemaDocument("3.1.2", {
  Extra: positive,
  Guarded: { ...base, ...closed, if: active, ...branch("then", ref("Extra")) },
  Limited: {
    ...base,
    propertyNames: { enum: ["known", "flag"] },
    if: active,
    ...branch("then", positive),
  },
  Closed: {
    ...base,
    additionalProperties: false,
    if: active,
    ...branch("then", { required: ["known"] }),
  },
  Forbidden: {
    ...base,
    additionalProperties: false,
    if: active,
    ...branch("then", {
      required: ["toString"],
      patternProperties: { "^toString$": { type: "string" } },
    }),
  },
  Read: directional({ type: "string", readOnly: true }),
  Write: directional({ type: "string", writeOnly: true }),
  Both: {
    ...bounded,
    if: active,
    ...branch("then", { required: ["label"] }),
    else: { required: ["reason"] },
  },
  Implicit: {
    ...bounded,
    if: { properties: { flag: { const: false } } },
    ...branch("then", positive),
  },
  Method: {
    ...bounded,
    properties: { ...base.properties, toString: { type: "string" } },
    if: active,
    ...branch("then", {
      required: ["toString"],
      patternProperties: { "^to": { type: "string" } },
    }),
  },
  Overlap: {
    ...bounded,
    properties: { ...base.properties, xid: { type: "string" } },
    if: active,
    ...branch("then", {
      required: ["xid"],
      patternProperties: { "^x": { type: "string" }, id$: { const: "ok" } },
    }),
  },
  PatternId: {
    ...bounded,
    properties: { ...base.properties, xid: true },
    if: active,
    ...branch("then", {
      required: ["xid"],
      patternProperties: {
        "^x": { type: "integer" },
        id$: { type: "integer", format: "int64" },
      },
    }),
  },
  Wide: {
    ...bounded,
    properties: {
      ...bounded.properties,
      flag: { type: "integer", format: "int64", enum: [0, 1] },
    },
    required: ["known", "flag"],
    if: { required, properties: { flag: { const: 1 } } },
    ...branch("then", { required: ["label"] }),
  },
  Optional: {
    ...closed,
    properties: { flag },
    if: { properties: { flag: { not: { const: true } } } },
    ...branch("then", positive),
    else: { required: ["other"], properties: { other: { type: "number" } } },
  },
  Negated: {
    ...base,
    ...closed,
    if: { not: active },
    ...branch("then", positive),
  },
  Test: {
    type: "object",
    allOf: [{ required }, { properties: { flag: { const: "on" } } }],
  },
  Split: {
    allOf: [
      {
        type: "object",
        required,
        properties: { flag: { enum: ["on", "off"] } },
      },
      { if: ref("Test"), ...branch("then", positive) },
    ],
  },
  Exact: {
    type: "object",
    properties: { flag: { type: "integer", format: "int64", enum: [0, 1] } },
    if: { required, properties: { flag: { const: 1 } } },
    ...branch("then", positive),
  },
});

describe("Conditional tags", () => {
  it.each([...fetchModes, "standalone"] as const)(
    "selects the branch for a present or absent tag in %s",
    async (mode) => {
      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        const active: api.Guarded = { known: 1, flag: true, label: "ok" };
        const inactive: api.Guarded = { known: 1, flag: false };
        const absent: api.Guarded = { known: 1 };
        const /*TS2322*/missing/*end*/: api.Guarded = { known: 1, flag: true };
        const /*TS2322*/disabled/*end*/: api.Guarded = { known: 1, flag: false, label: "no" };
        const /*TS2322*/extra/*end*/: api.Guarded = { known: 1, label: "no" };
        const quiet: api.Limited = { known: 1, flag: false };
        const invalid: api.Limited = { known: 1, /*TS2353*/label/*end*/: "no" };
        const constrained: api.Closed = { known: 1, flag: true };
        const typo: api.Closed = { known: 1, flag: true, /*TS2561*/unknown/*end*/: 0 };
        const absentTag: api.Forbidden = { known: 1 };
        const offTag: api.Forbidden = { known: 1, flag: false };
        const impossible: api.Forbidden = { known: 1, /*TS2322*/flag/*end*/: true };
        const input: api.ReadInput = { known: 1, flag: true };
        const output: api.Write = { known: 1, flag: true };
        const read: api.Read = { known: 1, /*TS2322*/flag/*end*/: true };
        const write: api.WriteInput = { known: 1, /*TS2322*/flag/*end*/: true };
        const both: api.Both = { known: 1, flag: true, label: "ok" };
        const neither: api.Both = { known: 1, reason: 2 };
        const /*TS2322*/noLabel/*end*/: api.Both = { known: 1, flag: true, reason: 2 };
        const /*TS2322*/noReason/*end*/: api.Both = { known: 1, label: "no" };
        const stray: api.Both = { known: 1, flag: true, label: "ok", /*TS2353*/typo/*end*/: 0 };
        const implicitLabel: api.Implicit = { known: 1, label: "ok" };
        const bypass: api.Implicit = { known: 1, flag: true };
        const /*TS2322*/absentLabel/*end*/: api.Implicit = { known: 1 };
        const /*TS2322*/falseTag/*end*/: api.Implicit = { known: 1, flag: false };
        const own: api.Method = { known: 1, flag: true, toString: "ok" };
        const inactiveMethod: api.Method = { known: 1 };
        const /*TS2322*/inherited/*end*/: api.Method = { known: 1, flag: true };
        const matched: api.Overlap = { known: 1, flag: true, xid: "ok" };
        const unmatched: api.Overlap = { known: 1, flag: false, xid: "other" };
        const /*TS2322*/partial/*end*/: api.Overlap = { known: 1, flag: true, xid: "other" };
        const exactId: api.PatternId = { known: 1, flag: true, xid: 1n };
        const plainId: api.PatternId = { known: 1, flag: false, xid: 1 };
        const /*TS2322*/wrongId/*end*/: api.PatternId = { known: 1, flag: true, xid: 1 };
        const wide: api.Wide = { known: 1, flag: 1n, label: "ok" };
        const other: api.Wide = { known: 1, flag: 0n };
        const /*TS2322*/missingWide/*end*/: api.Wide = { known: 1, flag: 1n };
        const positive: api.Optional = { flag: false, label: "yes" };
        const implicit: api.Optional = { label: "yes" };
        const negative: api.Optional = { flag: true, other: 1 };
        const scalar: api.Optional = null;
        const /*TS2322*/wrong/*end*/: api.Optional = { flag: true, label: "no" };
        const /*TS2322*/omitted/*end*/: api.Optional = { other: 1 };
        const present: api.Negated = { known: 1, flag: true };
        const implicitNegative: api.Negated = { known: 1, label: "ok" };
        const /*TS2322*/inverted/*end*/: api.Negated = { known: 1 };
        const on: api.Split = { flag: "on", label: "yes" };
        const off: api.Split = { flag: "off" };
        const /*TS2322*/incomplete/*end*/: api.Split = { flag: "on" };
        const one: api.Exact = { flag: 1n, label: "yes" };
        const zero: api.Exact = { flag: 0n };
        const /*TS2322*/unlabelled/*end*/: api.Exact = { flag: 1n };
        `
      );

      expect(issues).toStrictEqual([]);
    }
  );
});
