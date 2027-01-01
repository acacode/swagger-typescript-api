import { describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics, writeClient } from "../consumer.ts";
import { doc, fetchModes, generateForMode } from "../support.ts";
import { runExample } from "./process.ts";

const integer = { type: "integer" };
const format = { format: "int64" };
const exact = { ...integer, ...format };
const counts = { type: "object", patternProperties: { "^x": integer } };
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

const literalSibling = (schema: Raw) => ({
  allOf: [
    counts,
    ids,
    { type: "object", patternProperties: { "^xb$": schema } },
  ],
});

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
        assert.equal((await items.split({body})).body.data.xb, ${mode === "zod" ? "2" : "2n"});
        assert.equal((await items.range({body})).body.data.xb, 2n);
        wire = '{"xb":9223372036854775808}';
        assert.equal((await items.range({body})).body.data.xb, 2 ** 63);
      `
    );

    expect(stderr).toBe("");
  });
});
