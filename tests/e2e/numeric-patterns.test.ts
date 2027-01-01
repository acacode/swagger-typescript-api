import { describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics, writeClient } from "../consumer.ts";
import { doc, fetchModes, generateForMode } from "../support.ts";
import { runExample } from "./process.ts";

const integer = { type: "integer" };
const format = { format: "int64" };
const exact = { ...integer, ...format };
const formattedNumber = { type: "number", ...format };
const capped = { maximum: 0 };
const counts = { type: "object", patternProperties: { "^x": integer } };

const smallCounts = {
  type: "object",
  patternProperties: { "^x": { ...integer, minimum: -1, maximum: 1 } },
};

const ids = { type: "object", patternProperties: { "^y": exact } };
const splitGuard = { anyOf: [integer, format] };
const splitKey = { allOf: [splitGuard, format] };
const overlap = { type: "object", patternProperties: { "^xb": exact } };
const mixed = { allOf: [counts, ids] };

const conditional = (
  test: Raw,
  result: Raw = format,
  branch: "then" | "else" = "then"
) => ({
  if: test,
  [branch]: result,
});

const guardedChoice = (test: Raw, result: Raw) => ({
  anyOf: [integer, conditional(test, result)],
});

const literalSibling = (schema: Raw, constraint: Raw = counts) => ({
  allOf: [
    constraint,
    ids,
    { type: "object", patternProperties: { "^xb$": schema } },
  ],
});

const boundedFallback = conditional({
  ...integer,
  ...conditional(exact, integer),
  else: capped,
});

const signedPredicate = (test: Raw) =>
  conditional({ ...integer, ...conditional(test, integer), else: false });

const nested = (sub: typeof mixed | typeof overlap) => ({
  type: "object",
  required: ["sub"],
  properties: { sub },
});

function save(operationId: string, name: string) {
  const content = {
    "application/json": { schema: { $ref: `#/components/schemas/${name}` } },
  };

  return {
    post: {
      operationId,
      tags: ["items"],
      requestBody: { required: true, content },
      responses: { 200: { description: "Saved", content } },
    },
  };
}

const source = doc({
  openapi: "3.1.2",
  info: { title: "Numeric keys", version: "1" },
  components: {
    schemas: {
      Mixed: mixed,
      Count: integer,
      Local: {
        type: "object",
        properties: { x: integer, id: exact },
        patternProperties: {
          "^x": { $ref: "#/components/schemas/Count" },
          "^y": exact,
        },
      },
      FormatOnly: {
        allOf: [
          { ...counts, additionalProperties: false },
          { type: "object", additionalProperties: { format: "int64" } },
        ],
      },
      Matching: { allOf: [nested(mixed), nested(overlap)] },
      Predicate: {
        allOf: [
          counts,
          {
            type: "object",
            patternProperties: {
              "^xb": conditional(integer),
            },
          },
        ],
      },
      ConditionalKey: literalSibling(conditional(integer)),
      RequiredResult: literalSibling(conditional({}, exact)),
      NumberResult: literalSibling(conditional(integer, formattedNumber)),
      LimitedNumber: literalSibling(
        conditional(integer, { ...formattedNumber, minimum: 0, maximum: 1 })
      ),
      SplitGuard: literalSibling(conditional(splitGuard)),
      TypedBranch: literalSibling(conditional(splitGuard, integer)),
      ExactArm: literalSibling(
        conditional({ anyOf: [integer, format, exact] })
      ),
      InheritedFormat: literalSibling({ ...format, ...conditional(integer) }),
      InheritedInteger: literalSibling({ ...integer, ...conditional(format) }),
      NestedChoice: literalSibling({
        anyOf: [{ anyOf: [integer, exact] }, integer],
      }),
      NestedGuard: literalSibling(
        conditional({ anyOf: [integer, integer] }, conditional(integer))
      ),
      BoundedGuard: literalSibling(
        conditional({ minimum: 1, ...conditional(exact, integer) }, exact)
      ),
      ExactPredicate: literalSibling(
        conditional({ ...integer, ...conditional(exact, integer) })
      ),
      SignedPredicate: literalSibling(signedPredicate(exact)),
      SmallPredicate: literalSibling(signedPredicate(exact), smallCounts),
      PartialPredicate: literalSibling(
        signedPredicate({ ...exact, enum: [0, 1] }),
        smallCounts
      ),
      BoundedFallback: literalSibling(boundedFallback),
      NegatedFallback: literalSibling(
        conditional({
          ...integer,
          ...conditional(exact, integer),
          else: { not: { minimum: 0 } },
        })
      ),
      CappedFallback: literalSibling(boundedFallback, {
        type: "object",
        patternProperties: { "^x": { ...integer, ...capped } },
      }),
      WideFallback: literalSibling(boundedFallback, {
        type: "object",
        patternProperties: { "^x": { ...integer, maximum: 1e30 } },
      }),
      SignedFallback: literalSibling(
        conditional({
          ...integer,
          ...conditional({ ...exact, minimum: 0 }, integer),
          else: exact,
        })
      ),
      SplitResult: literalSibling(
        conditional(conditional({ maximum: 1 }), splitGuard)
      ),
      GuardedResult: literalSibling(
        conditional(conditional({ maximum: 1 }), guardedChoice(exact, integer))
      ),
      UntypedResult: literalSibling(
        conditional(conditional({ maximum: 1 }), guardedChoice(exact, {}))
      ),
      NumericResult: literalSibling(
        conditional(
          conditional({ maximum: 1 }),
          guardedChoice(exact, { type: "number" })
        )
      ),
      TouchingResult: literalSibling(
        conditional(
          { minimum: 1 },
          guardedChoice({ ...exact, maximum: 1 }, integer)
        )
      ),
      DisjointResult: literalSibling(
        conditional(
          { minimum: 2 },
          guardedChoice({ ...exact, maximum: 1 }, integer)
        )
      ),
      SharedResult: literalSibling(conditional(conditional({}), splitGuard)),
      GuardedInteger: literalSibling(
        conditional(
          { ...integer, ...conditional({ maximum: 1 }) },
          { minimum: 1 }
        )
      ),
      DisjointInteger: literalSibling(
        conditional(
          { ...integer, ...conditional({ maximum: 1 }) },
          { minimum: 2 }
        )
      ),
      NestedArm: literalSibling({
        anyOf: [conditional(integer), integer, format],
      }),
      NestedFormat: literalSibling(
        conditional({ anyOf: [integer, conditional({ maximum: 1 })] }, integer)
      ),
      NestedInteger: literalSibling(
        conditional({ anyOf: [integer, conditional(format, integer)] }, integer)
      ),
      SiblingChoice: literalSibling({
        ...splitGuard,
        ...conditional(splitGuard),
      }),
      SiblingFormats: literalSibling({
        anyOf: [format, format],
        ...conditional(splitGuard),
      }),
      ExclusiveKey: literalSibling({
        oneOf: [conditional(integer), format],
        ...conditional({ maximum: 1 }, exact),
      }),
      RequiredKey: literalSibling({
        anyOf: [integer, false],
        ...conditional(format, { properties: { x: integer } }),
      }),
      UnrelatedProperty: literalSibling({
        properties: { x: integer },
        ...conditional({ anyOf: [{ type: "number" }, format] }),
      }),
      PlainChoice: literalSibling(splitGuard),
      SplitKey: literalSibling(splitKey),
      LocalSplit: {
        type: "object",
        patternProperties: { "^x": integer, "^xb$": splitKey },
      },
      ConditionalFallback: {
        allOf: [
          { type: "object", additionalProperties: integer },
          {
            type: "object",
            patternProperties: { "^xb$": conditional(integer) },
          },
          ids,
        ],
      },
      Variable: {
        type: "object",
        patternProperties: {
          "^x": integer,
          "^xb$": {
            allOf: [{ anyOf: [integer, { maximum: 1 }] }, { format: "int64" }],
          },
        },
      },
      Declared: { ...counts, properties: { xa: exact } },
      Exception: {
        allOf: [
          counts,
          {
            type: "object",
            properties: { x: integer },
            additionalProperties: exact,
          },
        ],
      },
    },
  },
  paths: {
    "/store": save("store", "Mixed"),
    "/extra": save("extra", "Exception"),
    "/guard": save("guard", "SplitGuard"),
    "/split": save("split", "SplitKey"),
    "/nested": save("nested", "NestedChoice"),
    "/range": save("range", "InheritedFormat"),
    "/convert": save("convert", "NestedGuard"),
    "/bounded": save("bounded", "BoundedGuard"),
    "/predicate": save("predicate", "ExactPredicate"),
    "/conditionalKey": save("conditionalKey", "ConditionalKey"),
    "/requiredResult": save("requiredResult", "RequiredResult"),
    "/numberResult": save("numberResult", "NumberResult"),
    "/boundedFallback": save("boundedFallback", "BoundedFallback"),
    "/signedPredicate": save("signedPredicate", "SignedPredicate"),
    "/smallPredicate": save("smallPredicate", "SmallPredicate"),
    "/partialPredicate": save("partialPredicate", "PartialPredicate"),
    "/signedFallback": save("signedFallback", "SignedFallback"),
    "/splitResult": save("splitResult", "SplitResult"),
    "/guardedResult": save("guardedResult", "GuardedResult"),
    "/untypedResult": save("untypedResult", "UntypedResult"),
    "/numericResult": save("numericResult", "NumericResult"),
    "/touchingResult": save("touchingResult", "TouchingResult"),
    "/disjointResult": save("disjointResult", "DisjointResult"),
    "/sharedResult": save("sharedResult", "SharedResult"),
    "/guardedInteger": save("guardedInteger", "GuardedInteger"),
    "/disjoint": save("disjoint", "DisjointInteger"),
    "/format": save("format", "NestedFormat"),
    "/integer": save("integer", "NestedInteger"),
    "/siblings": save("siblings", "SiblingChoice"),
    "/formats": save("formats", "SiblingFormats"),
    "/required": save("required", "RequiredKey"),
    "/exclusive": save("exclusive", "ExclusiveKey"),
  },
});

describe.each(fetchModes)("Numeric patterns (%s)", (mode) => {
  it("widens numeric indexes only for possible int64 keys", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        type X = Assert<Equal<api.Mixed["xa"], number>>;
        type Y = Assert<Equal<api.Mixed["ya"], bigint>>;
        type LocalX = Assert<Equal<api.Local["xb"], number>>;
        type ClosedX = Assert<Equal<api.FormatOnly["xa"], number>>;
        const mixed: api.Mixed = {xa: 1, ya: 2n};
        const wrong: api.Mixed = {/*TS2322*/xa/*end*/: 1n};
        const local: api.Local = {x: 1, xa: 2, y: 3n, id: 4n};
        const bad: api.Local = {/*TS2322*/xa/*end*/: 1n};
        const inner: api.Matching = {sub: {xa: 1, xb: 2n, y: 3n}};
        const promoted: api.Predicate = {xa: 1, xb: 2n};
        const conditional: api.ConditionalKey = {xb: 2n};
        type Split = Assert<Equal<api.SplitGuard["xb"], number | undefined>>;
        const guarded: api.SplitGuard = {xb: 2};
        const overpromoted: api.SplitGuard = {/*TS2322*/xb/*end*/: 2n};
        const selected: api.TypedBranch = {xb: 2n};
        const checked: api.TypedBranch = {xb: 2};
        const exact: api.ExactArm = {xb: 2n};
        const beyond: api.ExactArm = {xb: 2 ** 63};
        const inRange: api.InheritedFormat = {xb: 2n};
        const above: api.InheritedFormat = {xb: 2 ** 63};
        const below: api.InheritedInteger = {xb: -(2 ** 64)};
        const split: api.SplitKey = {xb: 2};
        const fallback: api.ConditionalFallback = {xb: 2n};
        const small: api.Variable = {xb: 1};
        const large: api.Variable = {xb: 2n};
        const malformed: api.ConditionalKey = {/*TS2322*/xb/*end*/: 2};
        const implicit: api.PlainChoice = {/*TS2322*/xb/*end*/: 2n};
        const decoded: api.SplitKey = {xb: 2n};
        const request: api.SplitKeyInput = {/*TS2322*/xb/*end*/: 2n};
        const isolated: api.LocalSplit = {/*TS2322*/xb/*end*/: 2n};
        const nestedWide: api.NestedChoice = {xb: 2n};
        const nestedNarrow: api.NestedChoice = {xb: 2};
        type Converted = Assert<Equal<api.NestedGuard["xb"], bigint | undefined>>;
        const belowMinimum: api.BoundedGuard = {xb: 0};
        const aboveMinimum: api.BoundedGuard = {xb: 2n};
        type Predicate = Assert<Equal<api.ExactPredicate["xb"], bigint | undefined>>;
        type SignedPredicate = Assert<Equal<api.SignedPredicate["xb"], number | bigint | undefined>>;
        type SmallPredicate = Assert<Equal<api.SmallPredicate["xb"], bigint | undefined>>;
        const unconverted: api.SmallPredicate = {/*TS2322*/xb/*end*/: -1};
        const partial: api.PartialPredicate = {xb: -1};
        type BoundedFallback = Assert<Equal<api.BoundedFallback["xb"], number | bigint | undefined>>;
        type NegatedFallback = Assert<Equal<api.NegatedFallback["xb"], number | bigint | undefined>>;
        type CappedFallback = Assert<Equal<api.CappedFallback["xb"], bigint | undefined>>;
        type WideFallback = Assert<Equal<api.WideFallback["xb"], number | bigint | undefined>>;
        type NumberResult = Assert<Equal<api.NumberResult["xb"], number | bigint | undefined>>;
        type LimitedNumber = Assert<Equal<api.LimitedNumber["xb"], bigint | undefined>>;
        const largeResult: api.NumberResult = {xb: 2 ** 63};
        const largeFallback: api.BoundedFallback = {xb: 2 ** 63};
        type SignedFallback = Assert<Equal<api.SignedFallback["xb"], number | bigint | undefined>>;
        type SplitResult = Assert<Equal<api.SplitResult["xb"], number | undefined>>;
        type GuardedResult = Assert<Equal<api.GuardedResult["xb"], number | bigint | undefined>>;
        const guardedResult: api.GuardedResult = {xb: 1n};
        type UntypedResult = Assert<Equal<api.UntypedResult["xb"], number | undefined>>;
        type NumericResult = Assert<Equal<api.NumericResult["xb"], number | bigint | undefined>>;
        type TouchingResult = Assert<Equal<api.TouchingResult["xb"], number | bigint | undefined>>;
        type DisjointResult = Assert<Equal<api.DisjointResult["xb"], number | undefined>>;
        const sharedResult: api.SharedResult = {xb: 1n};
        const selectedInteger: api.GuardedInteger = {xb: 1n};
        const rejectedInteger: api.DisjointInteger = {/*TS2322*/xb/*end*/: 1n};
        type Exclusive = Assert<Equal<api.ExclusiveKey["xb"], number | undefined>>;
        type Required = Assert<Equal<api.RequiredKey["xb"], bigint | undefined>>;
        type Ordinary = Assert<Equal<api.UnrelatedProperty["xb"], number | undefined>>;
        const arm: api.NestedArm = {xb: 0n};
        const wide: api.NestedFormat = {xb: 1n};
        const narrow: api.NestedFormat = {xb: 1};
        const precise: api.NestedInteger = {xb: 1n};
        const largeKey: api.SiblingChoice = {xb: 2 ** 63};
        const smallKey: api.SiblingFormats = {xb: 1n};
        const nonNumeric: api.Variable = {/*TS2322*/xb/*end*/: "2"};
        const declared: api.Declared = {xa: 1n, xb: 2};
        const exception: api.Exception = {x: 1, xa: 2n};
        declare const items: api.Client["items"];
        items.store({body: mixed});
        items.guard({body: guarded});
        items.guard({body: {/*TS2322*/xb/*end*/: 2n}});
        items.split({body: {xb: 2}});
        items.split({body: {/*TS2322*/xb/*end*/: 2n}});
        items.nested({body: {xb: 2}});
        items.nested({body: {/*TS2322*/xb/*end*/: 2n}});
        items.convert({body: {xb: 2}});
        items.convert({body: {xb: 2n}});
        items.bounded({body: {xb: 0}});
        items.bounded({body: {xb: 2n}});
        items.predicate({body: {xb: 2}});
        items.predicate({body: {xb: 2n}});
        items.predicate({body: {/*TS2322*/xb/*end*/: "2"}});
        items.conditionalKey({body: {xb: 2}});
        items.conditionalKey({body: {xb: 2n}});
        items.conditionalKey({body: {/*TS2322*/xb/*end*/: "2"}});
        items.smallPredicate({body: {xb: -1}});
        items.smallPredicate({body: {xb: -1n}});
        items.requiredResult({body: {xb: 2n}});
        items.requiredResult({body: {/*TS2322*/xb/*end*/: 2}});
        items.numberResult({body: {xb: 2 ** 63}});
        items.numberResult({body: {xb: 2n}});
        items.numberResult({body: {/*TS2322*/xb/*end*/: "2"}});
        items.splitResult({body: {xb: 1}});
        items.splitResult({body: {/*TS2322*/xb/*end*/: 1n}});
        items.guardedResult({body: {xb: 1}});
        items.guardedResult({body: {/*TS2322*/xb/*end*/: 1n}});
        items.numericResult({body: {/*TS2322*/xb/*end*/: 1n}});
        items.touchingResult({body: {/*TS2322*/xb/*end*/: 1n}});
        items.guardedInteger({body: {xb: 1n}});
        items.disjoint({body: {/*TS2322*/xb/*end*/: 1n}});
        items.format({body: {xb: 1}});
        items.format({body: {/*TS2322*/xb/*end*/: 1n}});
        items.integer({body: {xb: 1n}});
        items.siblings({body: {xb: 2 ** 63}});
        items.formats({body: {xb: 1n}});
        items.required({body: {xb: 2n}});
        items.exclusive({body: {xb: 2 ** 63}});
        items.exclusive({body: {/*TS2322*/xb/*end*/: 1n}});
        items.extra({body: exception});
        items.extra({body: {x: 1, xa: 2n}});
        items.extra({body: {x: 1, /*TS2322*/xa/*end*/: 2}});
        declare const saved: api.ExtraInput;
        items.extra(saved);
        items.store({body: {/*TS2322*/xa/*end*/: 1n}});
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("keeps the decoder's choices distinct from accepted requests", async () => {
    const directory = await writeClient(await generateForMode(source, mode));

    const { stderr } = await runExample(
      directory,
      `
        import assert from "node:assert/strict";
        import { createClient } from "./index.ts";

        let wire = '{"xb":2}';
        const { items } = createClient({
          baseUrl: "https://example.test",
          fetch: async () => new Response(wire, {
            headers: { "content-type": "application/json" }
          }),
        });

        const body = { xb: 2 };
        assert.equal((await items.guard({body})).body.data.xb, 2);
        assert.equal((await items.disjointResult({body})).body.data.xb, 2);
        assert.equal((await items.touchingResult({body})).body.data.xb, 2);
        assert.equal((await items.split({body})).body.data.xb, ${mode === "zod" ? "2" : "2n"});
        assert.equal((await items.range({body})).body.data.xb, 2n);
        assert.equal((await items.convert({body})).body.data.xb, 2n);
        assert.equal((await items.required({body: {xb: 2n}})).body.data.xb, 2n);
        assert.equal((await items.integer({body: {xb: 1n}})).body.data.xb, 2n);
        assert.equal((await items.formats({body: {xb: 2n}})).body.data.xb, ${mode === "zod" ? "2n" : "2"});
        assert.equal((await items.format({body})).body.data.xb, ${mode === "zod" ? "2" : "2n"});
        if (${mode === "zod"}) {
          await assert.rejects(items.format({body: {xb: 1n}}));
        }
        assert.equal((await items.bounded({body})).body.data.xb, 2n);
        assert.equal((await items.predicate({body})).body.data.xb, 2n);
        assert.equal((await items.conditionalKey({body})).body.data.xb, 2n);
        assert.equal((await items.conditionalKey({body: {xb: 2n}})).body.data.xb, 2n);
        assert.equal((await items.signedPredicate({body})).body.data.xb, 2n);
        assert.equal((await items.numberResult({body})).body.data.xb, 2n);
        assert.equal((await items.boundedFallback({body})).body.data.xb, 2n);
        assert.equal((await items.signedFallback({body})).body.data.xb, 2n);
        assert.equal((await items.predicate({body: {xb: 2n}})).body.data.xb, 2n);
        wire = '{"xb":-1}';
        assert.equal((await items.smallPredicate({body: {xb: -1}})).body.data.xb, -1n);
        assert.equal((await items.partialPredicate({body: {xb: -1}})).body.data.xb, -1);
        wire = '{"xb":0}';
        assert.equal((await items.bounded({body})).body.data.xb, 0);
        wire = '{"xb":1}';
        assert.equal((await items.splitResult({body})).body.data.xb, 1);
        assert.equal((await items.guardedResult({body})).body.data.xb, ${mode === "zod" ? "1" : "1n"});
        assert.equal((await items.untypedResult({body})).body.data.xb, 1);
        assert.equal((await items.numericResult({body})).body.data.xb, ${mode === "zod" ? "1" : "1n"});
        assert.equal((await items.touchingResult({body})).body.data.xb, ${mode === "zod" ? "1" : "1n"});
        assert.equal((await items.disjointResult({body})).body.data.xb, 1);
        assert.equal((await items.sharedResult({body})).body.data.xb, ${mode === "zod" ? "1" : "1n"});
        assert.equal((await items.guardedInteger({body: {xb: 1n}})).body.data.xb, ${mode === "zod" ? "1n" : "1"});
        if (${mode === "zod"}) {
          await assert.rejects(items.disjoint({body: {xb: 1n}}));
          await assert.rejects(items.splitResult({body: {xb: 1n}}));
          await assert.rejects(items.guardedResult({body: {xb: 1n}}));
          await assert.rejects(items.numericResult({body: {xb: 1n}}));
          await assert.rejects(items.touchingResult({body: {xb: 1n}}));
        }
        wire = '{"xb":9223372036854775808}';
        assert.equal((await items.range({body})).body.data.xb, 2 ** 63);
        assert.equal((await items.signedPredicate({body})).body.data.xb, 2 ** 63);
        assert.equal((await items.signedFallback({body})).body.data.xb, 2 ** 63);
        const large = {xb: 2 ** 63};
        assert.equal((await items.numberResult({body: large})).body.data.xb, 2 ** 63);
        assert.equal((await items.boundedFallback({body: large})).body.data.xb, 2 ** 63);
        assert.equal((await items.siblings({body: large})).body.data.xb, 2 ** 63);
        assert.equal((await items.exclusive({body: large})).body.data.xb, 2 ** 63);
      `
    );

    expect(stderr).toBe("");
  });
});
