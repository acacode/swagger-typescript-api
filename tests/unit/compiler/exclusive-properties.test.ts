import { describe, expect, it } from "vitest";

import type { Raw } from "../../../src/ir.ts";
import { consumerDiagnostics } from "../../consumer.ts";
import { schemaDocument, validators } from "../../schema.ts";
import { fetchModes, generateForMode } from "../../support.ts";

const byId = { required: ["id"] };
const bySlug = { required: ["slug"] };
const oneOf = [byId, bySlug];
const conditional = (key: "then" | "else", schema: Raw) => ({ [key]: schema });

const keys = {
  properties: { id: { type: "integer" }, slug: { type: "string" } },
  additionalProperties: false,
};

const reference = { $ref: "#/components/schemas/BySlug" };

const schemas = {
  BySlug: bySlug,
  RecordKey: { type: "object", ...keys, oneOf },
  Selection: { ...keys, oneOf: [byId, reference] },
  Mixed: { ...keys, type: ["null", "object", "integer", "array"], oneOf },
  Alternative: { type: "object", ...keys, anyOf: oneOf },
  OneUntyped: { ...keys, oneOf: [byId, { type: "object", ...bySlug }] },
  Duplicate: { type: "object", ...keys, oneOf: [byId, byId, bySlug] },
  Shared: {
    type: "object",
    ...keys,
    oneOf: [byId, { required: ["id", "slug"] }],
  },
  Compound: {
    type: "object",
    properties: { ...keys.properties, code: { type: "integer" } },
    additionalProperties: false,
    oneOf: [{ required: ["id", "slug"] }, { required: ["code"] }],
  },
  Typed: {
    ...keys,
    oneOf: [
      { ...byId, properties: { id: { type: "integer" } } },
      { ...bySlug, properties: { slug: { type: "string" } } },
    ],
  },
  Explicit: { oneOf: [byId, { type: "object", ...bySlug }] },
  Indexed: {
    type: "object",
    properties: { slug: { type: "string" } },
    additionalProperties: { type: "integer" },
    anyOf: oneOf,
  },
  Open: {
    type: "object",
    properties: keys.properties,
    additionalProperties: true,
    oneOf,
  },
  Conditional: {
    type: "object",
    oneOf: [byId, { ...bySlug, properties: { slug: { type: "string" } } }],
  },
};

describe("Exclusive object requirements", () => {
  it.each([...fetchModes, "standalone"] as const)(
    "requires exactly one field when either field alone satisfies an alternative (%s)",
    async (mode) => {
      const result = await generateForMode(
        schemaDocument("3.1.2", schemas),
        mode
      );

      const issues = await consumerDiagnostics(
        result,
        `
        interface ById { id: number }
        declare const selection: ById;
        const byId: api.RecordKey & api.Selection & api.Mixed = selection;
        const bySlug: api.RecordKey & api.Selection & api.Mixed = { slug: "s" };
        const both = { id: 1, slug: "s" };
        const any: api.Alternative = both;
        const scalar: api.OneUntyped = 42;
        const conditional: api.Conditional = { id: 1, slug: 2 };
        const duplicate: api.Duplicate = {slug:"s"};
        const chosen: api.Shared = {id: 2};
        const allowed: api.Compound = {code:3, slug:"s"};
        const combined: api.Compound = both;
        const open: api.Open = { id:1, toString: 4 };
        const scalarSingle: api.Explicit = 1;
        type Repeated = Assert<{id: number} extends api.Duplicate ? false : true>;
        type Three = Assert<{id: number,slug:string,code:number} extends api.Compound ? false : true>;
        type Indexed = Assert<{id:string} extends api.Indexed ? false : true>;
        type Keys = api.RecordKey | api.Selection | api.Mixed | api.Typed | api.Shared | api.Explicit;
        type Overlap = Assert<typeof both extends Keys ? false : true>;
        type Missing = Assert<{} extends Keys ? false : true>;
        type Exclusive = api.RecordKey | api.Selection | api.Mixed | api.Typed;
        type Scalars = Assert<Equal<Extract<null | false | 42 | "s" | [], Exclusive>, never>>;
        `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it.each(fetchModes)(
    "counts object-only checks as matches for every non-object (%s)",
    async (mode) => {
      const limited = { ...bySlug, maxProperties: 1 };
      const pick = (other: Raw) => ({ oneOf: [byId, other] });

      const flag = { required: ["flag"] };
      const noText = { not: { type: "string" } };

      const source = schemaDocument("3.1.2", {
        BySlug: limited,
        Direct: pick(limited),
        Alias: pick(reference),
        Layered: pick({ allOf: [bySlug, { minProperties: 2 }] }),
        Named: pick({ ...bySlug, propertyNames: { enum: ["slug"] } }),
        Dependent: pick({ ...bySlug, dependentRequired: { slug: ["extra"] } }),
        Dependency: pick({ ...bySlug, dependentSchemas: { slug: flag } }),
        Guarded: pick({
          ...bySlug,
          if: flag,
          ...conditional("then", { required: ["extra"] }),
        }),
        Inclusive: { anyOf: [byId, reference] },
        ExceptInt: { ...limited, not: { type: "integer" } },
        Negated: pick({ $ref: "#/components/schemas/ExceptInt" }),
        Short: pick({ ...limited, minLength: 2 }),
        Repeated: pick({ ...limited, uniqueItems: true }),
        Nonempty: pick({ allOf: [reference, { minItems: 1 }] }),
        Then: pick({ ...bySlug, if: flag, ...conditional("then", noText) }),
        Else: pick({
          ...bySlug,
          if: { type: "number" },
          ...conditional("else", noText),
        }),
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        type Exclusive = api.Direct | api.Alias | api.Layered | api.Named | api.Dependent | api.Dependency | api.Guarded;
        type NonObject = null | false | 42 | "s" | [];
        type Excluded = Assert<Equal<Extract<NonObject, Exclusive>, never>>;
        declare const value: NonObject;
        const accepted: api.Inclusive & api.BySlug = value;
        const overlap: api.Direct & api.Alias = { id: 1, slug: "x" };
        const guarded: api.Guarded = { slug: "x", flag: true, extra: 1 };
        type Missing = Assert<{ slug: "x", flag: true } extends api.Guarded ? false : true>;
        const number: api.Negated = 42;
        const short: api.Short & api.Then & api.Else = "s";
        const repeated: api.Repeated = [1, 1];
        const list: api.Nonempty = [];
        `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it("keeps the original match count when validating inputs", async () => {
    const matches = await validators("3.1.2", schemas);

    for (const name of ["RecordKey", "Selection", "Mixed", "Typed"]) {
      expect(matches(name, { id: 1 })).toBeTruthy();
      expect(matches(name, { slug: "s" })).toBeTruthy();
      expect(matches(name, { id: 1, slug: "s" })).toBeFalsy();
      expect(matches(name, 42)).toBeFalsy();
      expect(matches(name, [])).toBeFalsy();
    }
  });

  it("keeps overlapping, repeated and conditional branches distinct", async () => {
    const matches = await validators("3.1.2", schemas);
    expect(matches("Compound", { id: 1, slug: "s", code: 3 })).toBeFalsy();
    expect(matches("Compound", { slug: "s", code: 3 })).toBeTruthy();
    expect(matches("Duplicate", { id: 1 })).toBeFalsy();
    expect(matches("Shared", { id: 1, slug: "s" })).toBeFalsy();
    expect(matches("Indexed", { id: "a" })).toBeFalsy();
  });

  it("does not exclude values accepted by only one conditional branch", async () => {
    const matches = await validators("3.1.2", schemas);
    expect(matches("OneUntyped", 42)).toBeTruthy();
    expect(matches("Conditional", { id: 1, slug: 2 })).toBeTruthy();
  });

  it.each([...fetchModes, "standalone"] as const)(
    "checks named values against a closed sibling when anyOf is redundant (%s)",
    async (mode) => {
      const text = { type: "string" };
      const slug = { type: "object", properties: { slug: text } };
      const other = { type: "object", properties: { other: text } };
      const parent = { ...keys, type: "object" };
      const typedId = { type: "object", properties: { id: text } };

      const source = schemaDocument("3.1.2", {
        BySlug: slug,
        Literal: {
          allOf: [
            { anyOf: [reference, other] },
            {
              type: "object",
              patternProperties: { "^name$": text },
              additionalProperties: false,
            },
          ],
        },
        Known: { ...parent, anyOf: [typedId, slug] },
        Mandatory: { ...parent, ...byId, anyOf: [other, slug] },
        Restricted: { ...parent, anyOf: [typedId, { ...other, ...bySlug }] },
        Indexed: {
          ...parent,
          anyOf: [typedId, { type: "object", additionalProperties: text }],
        },
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        interface Extra { extra: string }
        declare const unrelated: Extra;
        const /*TS2559*/literal/*end*/: api.Literal = unrelated;
        const /*TS2559*/known/*end*/: api.Known = unrelated;
        const name: api.Literal = { name: "n" };
        const empty: api.Known = {};
        const id: api.Known = { id: 1 };
        const slug: api.Restricted = { slug: "s", id: 1 };
        type RequiredId = Assert<{} extends api.Mandatory ? false : true>;
        type Restricted = Assert<{id: 1} extends api.Restricted | api.Indexed ? false : true>;
        `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it.each([...fetchModes, "standalone"] as const)(
    "requires an optional property that distinguishes object alternatives (%s)",
    async (mode) => {
      const text = { type: "string" };
      const id = { type: "object", properties: { id: text } };
      const slug = { type: "object", properties: { slug: text } };
      const parent = { ...keys, type: "object" };

      const source = schemaDocument("3.1.2", {
        Extra: { type: "object", properties: { other: text } },
        Covered: {
          ...parent,
          oneOf: [reference, { $ref: "#/components/schemas/Extra" }],
        },
        BySlug: slug,
        Distinct: { ...parent, oneOf: [id, slug] },
        Several: {
          ...parent,
          oneOf: [
            slug,
            id,
            { type: "object", properties: { slug: { type: "number" } } },
          ],
        },
        Pattern: {
          allOf: [
            { oneOf: [id, { type: "object" }] },
            {
              type: "object",
              patternProperties: { "^id$": { type: "number" } },
              additionalProperties: false,
            },
          ],
        },
        Mixed: { ...parent, oneOf: [slug, byId] },
        Directional: {
          ...parent,
          properties: {
            ...keys.properties,
            id: { type: "integer", readOnly: true },
          },
          oneOf: [id, slug],
        },
        Duplicate: {
          type: "object",
          properties: { id: {} },
          additionalProperties: false,
          oneOf: [id, id],
        },
        Untyped: {
          ...parent,
          properties: { id: {} },
          oneOf: [
            id,
            { type: "object", properties: { id: { type: "number" } } },
          ],
        },
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        type Impossible = Assert<Equal<api.Covered | api.Duplicate | api.DirectionalInput, never>>;
        const id: api.Distinct = { id: 1, slug: "s" };
        const both: api.Several = { id: 1, slug: "s" };
        const output: api.Directional = { id: 1 };
        const pattern: api.Pattern = { id: 1 };
        const slug: api.Mixed = { slug: "s" };
        const stringId: api.Untyped = { id: "x" };
        const numericId: api.Untyped = { id: 1 };
        type Empty = Assert<{} extends api.Distinct | api.Pattern | api.Untyped ? false : true>;
        type WrongKey = Assert<{slug: "s"} extends api.Distinct ? false : true>;
        type MissingKey = Assert<{id: 1} extends api.Several ? false : true>;
        type Overlap = Assert<{id: 1} extends api.Mixed ? false : true>;
        type WrongValue = Assert<{id: false} extends api.Untyped ? false : true>;
        `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it("keeps predicates that can distinguish otherwise identical optional arms", async () => {
    const text = { type: "string" };
    const slug = { type: "object", properties: { slug: text } };
    const parent = { ...keys, type: "object" };

    const source = schemaDocument("3.1.2", {
      Restricted: { ...slug, not: byId },
      Alias: { $ref: "#/components/schemas/Restricted" },
      Repeated: { type: "object", oneOf: [slug, slug] },
      Mixed: { oneOf: [slug, { properties: slug.properties }] },
      Numeric: {
        oneOf: [
          { type: "object", properties: { n: { type: "integer" } } },
          { type: "object", properties: { n: { type: "number" } } },
        ],
      },
      Negated: {
        ...parent,
        oneOf: [slug, { $ref: "#/components/schemas/Alias" }],
      },
      Checked: {
        ...parent,
        oneOf: [
          slug,
          { ...slug, properties: { slug: { ...text, pattern: "^x" } } },
        ],
      },
      Empty: {
        type: "object",
        additionalProperties: false,
        oneOf: [slug, byId],
      },
      Single: {
        ...parent,
        oneOf: [
          { type: "object", properties: { id: text } },
          { required: ["outside"] },
        ],
      },
      Nullable: {
        ...parent,
        type: ["object", "null"],
        oneOf: [slug, { properties: { slug: text } }],
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
      type NoUniqueMatch = Assert<Equal<api.Repeated, never>>;
      const scalar: api.Mixed = 1;
      const decimal: api.Numeric = { n: 1.5 };
      const id: api.Negated = { id: 1 };
      const slug: api.Checked = { slug: "other" };
      const empty: api.Empty = {};
      const single: api.Single = {};
      const nullable: api.Nullable = null;
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it.each([...fetchModes, "standalone"] as const)(
    "keeps negative constraints on referenced choices (%s)",
    async (mode) => {
      const exceptId = { ...bySlug, not: byId };
      const ref = { $ref: "#/components/schemas/ExceptId" };

      const field = {
        type: "object",
        properties: keys.properties,
        additionalProperties: true,
      };

      const source = schemaDocument("3.1.2", {
        ExceptId: exceptId,
        Alias: ref,
        Inline: { ...field, oneOf: [byId, exceptId] },
        ThroughRef: { ...field, oneOf: [byId, ref] },
        ThroughAlias: {
          ...field,
          oneOf: [byId, { $ref: "#/components/schemas/Alias" }],
        },
        Normal: { ...field, oneOf: [byId, reference] },
        BySlug: bySlug,
      });

      const result = await generateForMode(source, mode);

      const issues = await consumerDiagnostics(
        result,
        `
      const both = { id: 1, slug: "s" };
      const direct: api.Inline = both;
      const saved: api.ThroughRef = both;
      const aliased: api.ThroughAlias = both;
      const /*TS2322*/duplicate/*end*/: api.Normal = both;
      const /*TS2322*/empty/*end*/: api.ThroughRef = {};
    `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it.each(["oneOf", "anyOf"])(
    "shares a child used in many levels of %s",
    async (choice) => {
      let child: Raw = { type: "string" };

      for (let i = 0; i < 13; i += 1) {
        child = {
          type: "object",
          properties: { payload: child },
          additionalProperties: true,
          [choice]: oneOf,
        };
      }

      const source = schemaDocument("3.1.2", { Nested: child });
      const result = await generateForMode(source, "standalone");

      const issues = await consumerDiagnostics(
        result,
        `
      const row: api.Nested = { id: 1, payload: { slug: "a", payload: { id: 2 } } };
      const bad = { id: 1, payload: { slug: "a", payload: {} } };
      const /*TS2322*/invalid/*end*/: api.Nested = bad;
    `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it("checks hundreds of alternatives without copying every field into every arm", async () => {
    const required = Array.from({ length: 255 }, (_, index) => ({
      required: [`p${index}`],
    }));

    const base = { type: "object", additionalProperties: true };

    const source = schemaDocument("3.1.2", {
      Choice: { ...base, oneOf: required },
      Inclusive: { ...base, anyOf: required },
      Raw: { oneOf: required },
    });

    const result = await generateForMode(source, "standalone");

    const issues = await consumerDiagnostics(
      result,
      `
    const begin: api.Choice = { p0: 0 };
    const end: api.Choice = { p254: "last", free: true };
    const key: api.Raw = { p63: 2, toString: 1 };
    const both = { p0: 1, p254: 1 };
    const either: api.Inclusive = both;
    const /*TS2322*/ambiguous/*end*/: api.Choice = both;
    const /*TS2322*/blank/*end*/: api.Inclusive = {};
  `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks wide choices against the fields declared by the parent", async () => {
    const names = Array.from({ length: 512 }, (_, index) => `p${index}`);
    const required = names.map((name) => ({ required: [name] }));

    const base = {
      type: "object",
      properties: {
        ...Object.fromEntries(names.map((name) => [name, { type: "string" }])),
        p0: { type: "integer", format: "int64" },
      },
      additionalProperties: false,
    };

    const source = schemaDocument("3.1.2", {
      Choice: { ...base, oneOf: required },
      Inclusive: { ...base, anyOf: required },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
      const first: api.Choice = { p0: 1n };
      const last: api.Choice = { p511: "last" };
      const both = { p0: 1n, p511: "last" };
      const allowed: api.Inclusive = both;
      const /*TS2322*/ambiguous/*end*/: api.Choice = both;
      const /*TS2322*/blank/*end*/: api.Inclusive = {};
      const wrong = { p0: 1 };
      const /*TS2322*/invalid/*end*/: api.Inclusive = wrong;
    `
    );

    expect(issues).toStrictEqual([]);
  });
});
