import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const field = { properties: { x: { const: 1 } } };
const closed = { unevaluatedProperties: false };
const prefix = ref("Prefix");

const source = schemaDocument("3.1.2", {
  Prefix: { prefixItems: [ref("Any")] },
  Left: { ...prefix, ...field },
  Right: { allOf: [prefix, { not: { type: "string" } }] },
  Any: { ...closed, anyOf: [ref("Left"), ref("Right")] },
  All: { ...closed, allOf: [prefix, ref("Left")] },
  Parent: {
    ...closed,
    properties: { id: { type: "string" } },
    allOf: [prefix, field],
  },
  Common: {
    ...closed,
    properties: { x: { type: "string" } },
    oneOf: [field, { required: ["x"] }],
  },
  One: {
    ...closed,
    oneOf: [ref("Left"), { allOf: [prefix, { required: ["x"] }] }],
  },
  Guarded: {
    ...closed,
    anyOf: [
      ref("Left"),
      {
        allOf: [prefix, { if: { required: ["n"] }, else: { required: ["x"] } }],
      },
    ],
  },
  Winner: {
    ...closed,
    oneOf: [
      { ...ref("Node"), ...field },
      { allOf: [ref("Node"), { required: ["x"] }] },
    ],
  },
  Node: { properties: { n: ref("Winner") } },
  Limited: {
    prefixItems: [ref("Choice")],
    contains: ref("Limited"),
    minContains: 0,
    maxContains: 1,
  },
  Choice: {
    ...closed,
    anyOf: [ref("Limited"), { allOf: [ref("Limited"), field] }],
  },
  Tree: {
    ...closed,
    anyOf: [ref("Branch"), { allOf: [ref("Branch"), field] }],
  },
  Branch: { properties: { n: ref("Tree") } },
  Conditional: {
    ...closed,
    anyOf: [
      { ...ref("Branch"), ...field },
      {
        allOf: [
          ref("Branch"),
          { if: { required: ["n"] }, else: { required: ["x"] } },
        ],
      },
    ],
  },
});

describe("Finite annotations", () => {
  it.each([...fetchModes, "standalone"] as const)(
    "keeps only evaluated fields across untyped recursive branches in %s",
    async (mode) => {
      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
      interface Empty {}
      declare const blank: Empty;
      const emptyWinner: api.One = blank;
      interface Text { x: string }
      declare const text: Text;
      const common: api.Common = text;
      interface One { x: 1 }
      interface Zero { x: 0 }
      declare const one: One, zero: Zero, unrelated: { n: 0 }, unrelatedKey: { other: 0 };
      const valid: api.All & api.Any & api.Choice = one;
      const parent: api.Parent = one;
      const /*TS2322*/extraParent/*end*/: api.Parent = unrelated;
      const empty: api.All & api.Any & api.One & api.Choice = {};
      const guarded: api.Guarded = one;
      const winner: api.Winner = { n: { n: {} } };
      const scalar: api.Any = "ok";
      const nested: api.Any = [[one], false];
      const conditional: api.Conditional = { n: one };
      const /*TS2322*/unmatched/*end*/: api.Conditional = unrelatedKey;
      const tree: api.Tree = { n: { n: one }, x: 1 };
      const /*TS2322*/extraAll/*end*/: api.All = unrelated;
      const /*TS2322*/trigger/*end*/: api.Guarded = unrelated;
      const /*TS2322*/extraAny/*end*/: api.Any = unrelated;
      const /*TS2322*/extraChoice/*end*/: api.Choice = unrelated;
      const /*TS2322*/extraOne/*end*/: api.One = unrelated;
      const /*TS2322*/wrong/*end*/: api.Any = zero;
      const /*TS2322*/unevaluated/*end*/: api.One = zero;
      const /*TS2322*/overlap/*end*/: api.One = one;
      const /*TS2322*/badTree/*end*/: api.Tree = zero;
      const badChild: [Zero] = [zero];
      const /*TS2322*/invalid/*end*/: api.Any = badChild;
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );
});
