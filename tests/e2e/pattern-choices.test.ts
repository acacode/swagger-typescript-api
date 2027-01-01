import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { doc, fetchModes, generateForMode } from "../support.ts";

const integer = { type: "integer" };

const parent = {
  type: "object",
  properties: { x: integer, t: { type: "string" } },
  patternProperties: { "^a": integer, "^con": integer },
  additionalProperties: false,
};

const alternatives = [{ required: ["x"] }, { required: ["t"] }];

const source = doc({
  openapi: "3.1.2",
  info: { title: "Pattern choices", version: "1" },
  components: {
    schemas: {
      Either: { ...parent, oneOf: alternatives },
      Some: { ...parent, anyOf: alternatives },
      Unknown: {
        ...parent,
        oneOf: alternatives,
        patternProperties: { "^a": true },
      },
      Numbers: {
        ...parent,
        oneOf: alternatives,
        patternProperties: { "^x": { type: "number" } },
      },
      Dynamic: {
        ...parent,
        oneOf: [{ required: ["x"] }, { required: ["age"] }],
      },
    },
  },
  paths: Object.fromEntries(
    ["Either", "Numbers"].map((name) => [
      `/${name}`,
      {
        post: {
          operationId: `save${name}`,
          tags: ["items"],
          requestBody: {
            required: true,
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

describe.each(fetchModes)("Pattern choices (%s)", (mode) => {
  it("checks required alternatives together with pattern values and extras", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const items: api.Client["items"];
        interface Entry { x: number; age: number }
        declare const entry: Entry, saved: {body: Entry};
        const count: api.Either = {x: 1, age: 2};
        const own: api.Either = {x: 1, constructor: 1};
        const invalid: api.Either = {x: 1, /*TS2322*/constructor/*end*/: "a"};
        const text: api.Either = {t: "a", amount: 2};
        const both: api.Some = {x: 1, t: "a", age: 2};
        const dynamic: api.Dynamic = {age: 2};
        const unknown: api.Unknown = {x: 1, age: false};
        const inherited: api.Unknown = {x: 1, /*TS2322*/constructor/*end*/: 1};
        const /*TS2322*/ambiguous/*end*/: api.Either = {x: 1, t: "a"};
        const /*TS2322*/missing/*end*/: api.Some = {age: 2};
        const wrong: api.Either = {x: 1, /*TS2322*/age/*end*/: "a"};
        items.saveEither({body: entry});
        items.saveEither({body: own});
        items.saveEither(saved);
        items.saveEither({body: {constructor: 1, x: 1}});
        items.saveEither({/*TS2322*/body/*end*/: {constructor: 1.5, x: 1}});
        items.saveEither({/*TS2322*/body/*end*/: {x: 1, t: "a"}});
        items.saveEither({/*TS2322*/body/*end*/: {x: 1, other: 2}});
        items.saveEither({/*TS2322*/body/*end*/: {x: 1.5}});
        items.saveEither({/*TS2322*/body/*end*/: {t: "a", age: 1.5}});
        const extra = {body: {x: 1, other: 2}};
        items.saveEither(/*TS2345*/extra/*end*/);
        interface Whole { x: 1 }
        interface Fraction { x: 1.5 }
        declare const whole: Whole, fraction: Fraction;
        items.saveNumbers({body: whole});
        items.saveNumbers({/*TS2322*/body/*end*/: fraction});
      `
    );

    expect(issues).toStrictEqual([]);
  });
});
