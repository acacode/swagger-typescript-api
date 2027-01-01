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

const prefix = {
  type: "object",
  patternProperties: { "^a": { type: "string" } },
  additionalProperties: false,
};

const optional = (name: string, type: string) => ({
  type: "object",
  properties: { [name]: { type } },
});

const numeric = [optional("a", "integer"), optional("a", "number")];

const alternatives = [{ required: ["x"] }, { required: ["t"] }];

const keyed = {
  type: "object",
  patternProperties: { "^x$": integer },
  unevaluatedProperties: false,
};

const labelled = { properties: { t: { type: "string" } } };

const source = doc({
  openapi: "3.1.2",
  info: { title: "Pattern choices", version: "1" },
  components: {
    schemas: {
      Label: { type: "object", ...labelled },
      PresenceOnly: { ...keyed, allOf: [{ required: ["other"] }] },
      Annotated: {
        ...keyed,
        anyOf: [labelled, { properties: { n: integer } }],
      },
      Referred: {
        ...keyed,
        allOf: [{ $ref: "#/components/schemas/Label" }],
      },
      Wrapped: {
        type: "object",
        allOf: [
          { type: "object", patternProperties: keyed.patternProperties },
          labelled,
        ],
        unevaluatedProperties: false,
      },
      Present: {
        ...keyed,
        allOf: [{ properties: { value: true }, required: ["value"] }],
      },
      Evaluated: {
        ...keyed,
        allOf: [
          { properties: { ...labelled.properties, n: integer, value: true } },
        ],
      },
      Exclusive: { ...keyed, ...labelled, oneOf: alternatives },
      Inclusive: { ...keyed, ...labelled, anyOf: alternatives },
      Mixed: {
        ...keyed,
        patternProperties: { "^x$": { anyOf: [integer, { type: "string" }] } },
        allOf: [labelled],
      },
      Dependent: { ...keyed, dependentSchemas: { x: labelled } },
      Broad: {
        ...keyed,
        patternProperties: { "^x": integer },
        allOf: [labelled],
      },
      Joined: {
        allOf: [{ type: "object", additionalProperties: true }, prefix],
      },
      Selected: {
        allOf: [
          prefix,
          { oneOf: [optional("a", "string"), optional("a", "number")] },
        ],
      },
      Ambiguous: {
        allOf: [
          { oneOf: [optional("b", "string"), optional("c", "number")] },
          prefix,
        ],
      },
      Overlapping: {
        allOf: [
          { oneOf: [optional("a", "string"), optional("ab", "number")] },
          { ...prefix, patternProperties: { "^a": true } },
        ],
      },
      Count: {
        allOf: [
          {
            ...prefix,
            properties: { a: integer },
            patternProperties: { "^a": { type: "number" } },
          },
          { type: "object", additionalProperties: true },
        ],
      },
      Paired: {
        allOf: [
          {
            oneOf: [
              { ...optional("a", "string"), required: ["a"] },
              optional("b", "integer"),
            ],
          },
          { ...prefix, patternProperties: { "^": { type: "string" } } },
        ],
      },
      Inherited: {
        allOf: [
          {
            oneOf: [
              optional("constructor", "integer"),
              optional("a", "string"),
            ],
          },
          {
            ...prefix,
            patternProperties: {
              "^a": integer,
              "^con": { type: "number" },
              "^to": { type: "string" },
            },
          },
        ],
      },
      Integral: {
        allOf: [
          { oneOf: numeric },
          {
            ...prefix,
            patternProperties: { "^a": integer, "^con": { type: "number" } },
          },
        ],
      },
      Decimal: {
        allOf: [
          { ...prefix, patternProperties: { "^a": { type: "number" } } },
          { oneOf: numeric },
        ],
      },
      Restricted: {
        allOf: [
          { ...prefix, patternProperties: { "^a": integer } },
          {
            oneOf: [
              optional("a", "integer"),
              {
                type: "object",
                properties: { a: { type: "number", minimum: 2 } },
              },
            ],
          },
        ],
      },
      Codes: {
        allOf: [
          {
            oneOf: [1, 2].map((value) => ({
              type: "object",
              properties: { a: { const: value } },
            })),
          },
          {
            ...prefix,
            patternProperties: { "^a": integer, "^con": { type: "boolean" } },
          },
        ],
      },
      Digits: {
        allOf: [
          { anyOf: [optional("b", "string"), optional("c", "integer")] },
          { ...prefix, patternProperties: { "^a[0-9]": { type: "string" } } },
        ],
      },
      Refined: {
        allOf: [
          { anyOf: [optional("a", "integer"), optional("a", "boolean")] },
          { ...prefix, patternProperties: { "^a": { type: "number" } } },
        ],
      },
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
    [
      "PresenceOnly",
      "Annotated",
      "Referred",
      "Wrapped",
      "Present",
      "Evaluated",
      "Exclusive",
      "Inclusive",
      "Mixed",
      "Dependent",
      "Broad",
      "Either",
      "Numbers",
      "Joined",
      "Selected",
      "Overlapping",
      "Paired",
      "Inherited",
      "Integral",
      "Decimal",
      "Restricted",
      "Codes",
      "Digits",
      "Refined",
      "Count",
    ].map((name) => [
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
  it("checks exact patterns through allOf wrappers and required fields", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        interface Row { t: string; x: number }
        interface Extra extends Row { other: number }
        declare const items: api.Client["items"], row: Row, extra: Extra;
        declare const saved: {body: Extra}, valid: {body: Row};
        items.saveAnnotated({body: {t: "ok", n: 1, x: 1}});
        items.savePresenceOnly({/*TS2322*/body/*end*/: {other: 1}});
        items.saveReferred({body: row});
        items.saveReferred(valid);
        items.saveReferred(/*TS2345*/saved/*end*/);
        items.saveReferred({/*TS2322*/body/*end*/: {x: 1.5}});
        items.saveWrapped({body: row});
        items.saveWrapped(valid);
        items.saveWrapped({/*TS2322*/body/*end*/: extra});
        items.saveWrapped({/*TS2322*/body/*end*/: {t: "ok", other: 1}});
        interface Value { value: string; x: number }
        declare const value: Value, stored: {body: Value};
        items.savePresent({body: value});
        items.savePresent(stored);
        items.savePresent({body: {value: 1.5, x: 1}});
        items.savePresent({body: {/*TS2322*/value/*end*/: undefined}});
        items.savePresent({/*TS2322*/body/*end*/: {value: 1, x: 1.5}});
        items.savePresent({/*TS2322*/body/*end*/: {value: 1, other: 1}});
        function generic<T extends { value: string; x?: 1 }>(body: T) {
          return items.savePresent({body});
        }
        function genericRef<T extends { x: 1 }>(body: T) {
          return items.saveReferred({body});
        }
        function forward<T extends api.Wrapped>(body: T) {
          return items.saveWrapped({body});
        }
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks unevaluated keys beside exact patterns and required alternatives", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        interface Row { t: string; x?: number; n: number; value: boolean }
        interface Extra { t: string; other: number }
        declare const items: api.Client["items"], row: Row, extra: Extra;
        declare const saved: {body: Extra};
        declare const valid: {body: Row}, fraction: {body: {n: 1.5}};
        items.saveEvaluated({body: row});
        items.saveEvaluated(valid);
        items.saveEvaluated({body: {value: 1.5, n: 1}});
        items.saveEvaluated(/*TS2345*/fraction/*end*/);
        items.saveEvaluated({body: {t: "ok", x: 1}});
        items.saveEvaluated({/*TS2322*/body/*end*/: extra});
        items.saveEvaluated(/*TS2345*/saved/*end*/);
        items.saveEvaluated({/*TS2322*/body/*end*/: {t: "ok", other: 2}});
        items.saveEvaluated({/*TS2322*/body/*end*/: {x: 1.5}});
        items.saveExclusive({body: {x: 1}});
        items.saveExclusive({/*TS2322*/body/*end*/: {t: "ok", x: 1}});
        items.saveExclusive(/*TS2345*/saved/*end*/);
        items.saveInclusive({body: {t: "ok", x: 1}});
        items.saveInclusive({/*TS2322*/body/*end*/: extra});
        items.saveMixed({body: {x: "ok"}});
        items.saveMixed({/*TS2322*/body/*end*/: {x: 1.5}});
        items.saveDependent({body: {t: "ok", x: 1}});
        items.saveBroad({body: {t: "ok", x1: 1}});
        function forward<T extends api.Evaluated>(body: T) {
          return items.saveEvaluated({body});
        }
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("retains closed patterns and counts optional alternatives in allOf", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const items: api.Client["items"];
        interface Entry { a: string }
        declare const entry: Entry, saved: {body: Entry};
        items.saveJoined({body: entry});
        items.saveJoined(saved);
        items.saveJoined({body: {apple: "ok"}});
        items.saveJoined({/*TS2322*/body/*end*/: {b: "no"}});
        items.saveJoined({/*TS2322*/body/*end*/: {a: 1}});
        const extra = {body: {a: "ok", b: "no"}};
        items.saveJoined(/*TS2345*/extra/*end*/);
        items.saveSelected({body: entry});
        items.saveSelected({/*TS2322*/body/*end*/: {apple: "no"}});
        items.saveSelected({/*TS2322*/body/*end*/: {a: "ok", b: "no"}});
        const valid: api.Selected = {a: "ok", apple: "ok"};
        const /*TS2322*/missing/*end*/: api.Selected = {};
        type Neither = Assert<Equal<api.Ambiguous, never>>;
        items.saveOverlapping({body: {a: 1}});
        items.saveOverlapping({/*TS2322*/body/*end*/: entry});
        interface Fraction { a: 1.5 }
        declare const fraction: Fraction;
        items.saveCount({body: {a: 1, ab: 1.5}});
        items.saveCount({/*TS2322*/body/*end*/: fraction});
        type Overlap = Assert<Equal<api.Integral, never>>;
        items.saveIntegral({/*TS2322*/body/*end*/: {constructor: 1, a: 1}});
        items.saveIntegral({/*TS2322*/body/*end*/: {}});
        items.saveDecimal({body: {a: 1.5}});
        items.saveRestricted({body: {a: 1}});
        function forward<T extends api.Decimal>(body: T) {
          return items.saveDecimal({body});
        }
        items.saveRefined({body: {a: 1}});
        items.saveRefined({/*TS2322*/body/*end*/: fraction});
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("requires distinguishing keys when pattern choices overlap", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const items: api.Client["items"];
        type A = Assert<Equal<api.Paired["a"], string | undefined>>;
        type B = Assert<Equal<api.Paired["b"], string | undefined>>;
        type Own = Assert<Equal<
          api.Inherited["constructor"], number | Object["constructor"] | undefined
        >>;
        const pair: api.Paired = {a: "s", b: "s"};
        const /*TS2322*/missing/*end*/: api.Paired = {a: "s"};
        const /*TS2322*/empty/*end*/: api.Inherited = {};
        items.savePaired({body: pair});
        items.savePaired({body: {toString: "s"}});
        items.savePaired({body: {a: "s", b: "s"}});
        items.savePaired({/*TS2322*/body/*end*/: {a: "s"}});
        items.savePaired({body: {a: "s", /*TS2322*/toString/*end*/: "s"}});
        items.saveInherited({body: {constructor: 1.5}});
        items.saveInherited({body: {a: 1}});
        items.saveInherited({/*TS2322*/body/*end*/: {}});
        items.saveInherited({body: {/*TS2322*/toString/*end*/: "s"}});
        items.saveInherited({/*TS2322*/body/*end*/: {a: 1.5}});
        declare const saved: api.SaveInheritedInput;
        items.saveInherited(saved);
        function send<T extends api.Paired>(body: T) {
          return items.savePaired({body});
        }
        function forward<T extends api.Inherited>(body: T) {
          return items.saveInherited({body});
        }
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks submitted keys against a closed pattern beside a choice", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const items: api.Client["items"];
        items.saveCodes({body: {a: 1, apple: 2}});
        items.saveCodes({body: {a: 2, constructor: true}});
        items.saveCodes({/*TS2322*/body/*end*/: {a: 1, constructor: 2}});
        items.saveCodes({/*TS2322*/body/*end*/: {a: 1, toString: 1}});
        items.saveCodes({/*TS2322*/body/*end*/: {a: 1, apple: 1.5}});
        items.saveCodes({body: {/*TS2322*/a/*end*/: 3}});
        items.saveCodes({body: {a: 1, /*TS2322*/apple/*end*/: "bad"}});
        const extra = {body: {a: 1, other: 1}} as const;
        items.saveCodes(/*TS2345*/extra/*end*/);
        items.saveDigits({body: {a0: "s", a9x: "s", "a3\\n": "s"}});
        const digits = {body: {a3: "s"}};
        items.saveDigits(digits);
        items.saveDigits({/*TS2322*/body/*end*/: {constructor: "s"}});
        items.saveDigits({/*TS2322*/body/*end*/: {toString: "s"}});
        items.saveDigits({/*TS2322*/body/*end*/: {a: "s"}});
        items.saveDigits({/*TS2322*/body/*end*/: {"a\\n3": "s"}});
        const other = {body: {a3: "s", other: "s"}};
        items.saveDigits(/*TS2345*/other/*end*/);
        function forwardDigits<T extends {a3: string}>(body: T) {
          return items.saveDigits({body});
        }
        items.saveRefined({body: {a: 1, apple: 1.5}});
        items.saveRefined({/*TS2322*/body/*end*/: {constructor: 1}});
        function forward<T extends {a: 1}>(body: T) {
          return items.saveCodes({body});
        }
        function send<T extends api.Codes>(body: T) {
          return items.saveCodes({body});
        }
      `
    );

    expect(issues).toStrictEqual([]);
  });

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
