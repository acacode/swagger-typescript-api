import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { assert, describe, expect, it, vi } from "vitest";
import * as z from "zod/mini";

import * as Sta from "../../src/index.ts";
import type { JsonValue, Raw } from "../../src/ir.ts";
import type { ClientOptions, HttpCase } from "../../src/runtime/types.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { modelSchemas } from "../schema.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const string = { type: "string" };
const cat = { kind: "Cat", meow: 1 };

const conditional = (keyword: "then" | "else", schema: Raw) => ({
  [keyword]: schema,
});

const patterned = {
  properties: { foo: { type: "array", maxItems: 3 }, bar: { type: "array" } },
  patternProperties: { "f.o": { minItems: 2 } },
  additionalProperties: { type: "integer" },
};

const branch = (key: string) => ({
  type: "object",
  required: ["kind", key],
  properties: { kind: string, [key]: { type: "integer" } },
});

interface ConstraintCase {
  name: string;
  schema: Raw;
  valid: JsonValue;
  invalid: JsonValue;
  version?: string;
  models?: Raw;
}

const cases: ConstraintCase[] = [
  {
    name: "a contains minimum larger than any JavaScript array",
    schema: { contains: true, minContains: 1e20 },
    valid: true,
    invalid: [1],
  },
  {
    name: "legacy array uniqueness before stripping undeclared properties",
    version: "3.0.4",
    schema: {
      type: "array",
      items: { type: "object" },
      uniqueItems: true,
    },
    valid: [{ x: false }, { x: 0 }],
    invalid: [
      { x: [0, false], y: 1 },
      { y: 1, x: [-0, false] },
    ],
  },
  {
    name: "a dependency on a prototype property in a nested object",
    schema: {
      type: "array",
      items: { dependentRequired: { id: ["constructor"] } },
    },
    valid: [{ id: null, constructor: null }, {}],
    invalid: [{ id: false }],
  },
  {
    name: "a recursive contains and remaining items through a reference",
    schema: {
      anyOf: [
        string,
        {
          type: "array",
          contains: ref("Model"),
          maxContains: 2,
          unevaluatedItems: { type: "boolean" },
        },
      ],
    },
    valid: [["ok", true, "also"], false],
    invalid: [["a", "b", "c"], false],
  },
  {
    name: "every matching pattern on a declared property",
    schema: patterned,
    valid: { foo: [1, 2] },
    invalid: { foo: [] },
  },
  {
    name: "additional properties only outside declared names and patterns",
    schema: patterned,
    valid: { fxo: [1, 2] },
    invalid: { other: [1, 2] },
  },
  {
    name: "a required patterned key even when its validator accepts other JSON types",
    schema: {
      allOf: [
        {
          required: ["x"],
          patternProperties: { "^x": { anyOf: [string, { minimum: 1 }] } },
        },
      ],
      unevaluatedProperties: false,
    },
    valid: { x: null },
    invalid: {},
  },
  {
    name: "a missing required key in a referenced exclusive union",
    models: { Value: { oneOf: [string, { minimum: 1 }] } },
    schema: {
      properties: { x: ref("Value") },
      required: ["x"],
    },
    valid: { x: 2 },
    invalid: {},
  },
  {
    name: "an array with an untyped property guard and an object-only then branch",
    schema: {
      oneOf: [
        {
          type: "array",
          if: { properties: { x: true } },
          ...conditional("then", { type: "object" }),
        },
        { type: "array", minItems: 1 },
      ],
    },
    valid: [1],
    invalid: [],
  },
  {
    name: "a required conditional property",
    schema: {
      properties: {
        x: { if: { type: "number" }, ...conditional("then", { minimum: 1 }) },
      },
      required: ["x"],
    },
    valid: { x: false },
    invalid: {},
  },
  {
    name: "multiples close to zero under a property pattern",
    schema: { patternProperties: { "^count": { multipleOf: 1 } } },
    valid: { count: 0 },
    invalid: { count: 1e-20 },
  },
  {
    name: "decimal multiples when the quotient overflows",
    schema: { unevaluatedProperties: { type: "number", multipleOf: 1e-8 } },
    valid: { value: 1e308 },
    invalid: { value: 1.5e-8 },
  },
  {
    name: "a referenced schema before its sibling properties",
    models: { Closed: { unevaluatedProperties: false } },
    schema: { ...ref("Closed"), properties: { prop1: string } },
    valid: {},
    invalid: { prop1: "match" },
  },
  {
    name: "a condition on an enum inside a pattern",
    schema: {
      type: "object",
      patternProperties: {
        "^id": {
          enum: [1, 6, "x"],
          if: { type: "integer" },
          ...conditional("then", { maximum: 5 }),
          else: false,
        },
      },
    },
    valid: { id: 1 },
    invalid: { id: 6 },
  },
  {
    name: "only successful anyOf branches when checking remaining properties",
    schema: {
      anyOf: [{ patternProperties: { "^x": { type: "integer" } } }, {}],
      unevaluatedProperties: { type: "boolean" },
    },
    valid: { x: 1, xx: 2, other: true },
    invalid: { x: 1, xx: false },
  },
  {
    name: "required names and propertyNames without evaluating the values",
    schema: {
      allOf: [{ required: ["a"] }, { propertyNames: { enum: ["a"] } }],
      unevaluatedProperties: string,
    },
    valid: { a: "a" },
    invalid: { a: 1 },
  },
  {
    name: "annotations from every successful branch at the same object",
    schema: {
      anyOf: [
        { properties: { a: { properties: { c: true } } } },
        { properties: { b: true } },
      ],
      unevaluatedProperties: false,
    },
    valid: { a: { c: true }, b: true },
    invalid: { a: { c: true }, b: true, c: true },
  },
  {
    name: "an explicit additionalProperties in a nested schema",
    schema: {
      properties: { a: string },
      allOf: [{ additionalProperties: true }],
      unevaluatedProperties: false,
    },
    valid: { a: "ok", b: 1 },
    invalid: { a: false, b: 1 },
  },
  {
    name: "a successful condition and only the selected branch",
    schema: {
      if: { properties: { mode: { const: "on" } }, required: ["mode"] },
      ...conditional("then", { properties: { a: string } }),
      ...conditional("else", { properties: { b: string } }),
      unevaluatedProperties: false,
    },
    valid: { mode: "on", a: "ok" },
    invalid: { mode: "off", b: "ok" },
  },
  {
    name: "a dependent schema only when the trigger is present",
    schema: {
      properties: { trigger: true },
      dependentSchemas: {
        trigger: { minProperties: 2, properties: { value: string } },
      },
      unevaluatedProperties: false,
    },
    valid: { trigger: false, value: "ok" },
    invalid: { value: "ok" },
  },
  {
    name: "only the successful oneOf alternative",
    schema: {
      oneOf: [
        { properties: { x: string }, required: ["x"] },
        { properties: { y: string }, required: ["y"] },
      ],
      unevaluatedProperties: false,
    },
    valid: { x: "ok" },
    invalid: { x: "ok", y: 1 },
  },
  {
    name: "a negated schema without collecting its annotations",
    schema: {
      not: { not: { properties: { name: string } } },
      unevaluatedProperties: false,
    },
    valid: {},
    invalid: { name: "extra" },
  },
  {
    name: "properties only when the value is an object",
    schema: { properties: { name: string } },
    valid: 7,
    invalid: { name: 7 },
  },
  {
    name: "items only when the value is an array",
    schema: { items: string },
    valid: { id: 1 },
    invalid: [1],
  },
  {
    name: "both sets of container constraints without a declared type",
    schema: { required: ["id"], items: false },
    valid: [],
    invalid: {},
  },
  {
    name: "an explicit object type alongside an untyped closed shape",
    schema: {
      type: "object",
      allOf: [
        {
          properties: { name: string },
          required: ["name"],
          additionalProperties: false,
        },
      ],
    },
    valid: { name: "cat" },
    invalid: false,
  },
  {
    name: "an anyOf fallback shared through oneOf and constrained references",
    models: {
      Exclusive: { oneOf: [ref("Cat"), ref("Cat")] },
      Restricted: { ...ref("Cat"), required: ["missing"] },
    },
    schema: { anyOf: [ref("Exclusive"), ref("Restricted"), ref("Cat")] },
    valid: cat,
    invalid: { kind: "Cat" },
  },
  {
    name: "an untyped property constraint inside oneOf",
    schema: { oneOf: [{ properties: { name: string } }, { type: "integer" }] },
    valid: "x",
    invalid: 1,
  },
  {
    name: "an untyped array constraint inside not",
    schema: { not: { prefixItems: [string] } },
    valid: [1],
    invalid: true,
  },
  {
    name: "scalar constraints alongside untyped object and array keywords",
    schema: { properties: { id: string }, items: string, minLength: 2 },
    valid: "ok",
    invalid: "x",
  },
  {
    name: "additionalProperties restricted to one allOf branch",
    schema: {
      allOf: [
        { properties: { name: string }, additionalProperties: false },
        { properties: { extra: string } },
      ],
    },
    valid: { name: "Joe" },
    invalid: { name: "Joe", extra: "no" },
  },
  {
    name: "JSON Schema produced by Zod Mini",
    schema: z.record(z.string(), z.json()).parse(
      z.toJSONSchema(
        z.object({
          tags: z.array(z.string().check(z.maxLength(3))),
          rating: z.int().check(z.gte(2)),
        })
      )
    ),
    valid: { tags: ["abc"], rating: 2 },
    invalid: { tags: ["abcd"], rating: 2 },
  },
  {
    name: "nullable enums across a reference and an intersection",
    version: "3.0.3",
    models: { State: { ...string, enum: ["x", "y"], nullable: true } },
    schema: { allOf: [ref("State"), { not: { enum: ["x"] } }] },
    valid: null,
    invalid: "x",
  },
  ...["allOf", "anyOf", "oneOf"].map((key) => ({
    name: `OpenAPI 3.0 ${key} constraints on a nullable string`,
    version: "3.0.4",
    schema: { ...string, nullable: true, [key]: [{ enum: ["a"] }] },
    valid: "a",
    invalid: null,
  })),
  {
    name: "OpenAPI 3.0 nullable without a local type",
    version: "3.0.4",
    schema: { nullable: true, allOf: [string] },
    valid: "a",
    invalid: null,
  },
  {
    name: "OpenAPI 3.0 nullable objects with untyped property constraints",
    version: "3.0.4",
    schema: {
      type: "object",
      nullable: true,
      allOf: [{ properties: { name: string } }],
    },
    valid: null,
    invalid: { name: 1 },
  },
  {
    name: "OpenAPI 3.0 nullable arrays with untyped item constraints",
    version: "3.0.4",
    schema: {
      type: "array",
      nullable: true,
      allOf: [{ items: string }],
    },
    valid: null,
    invalid: [1],
  },
  {
    name: "OpenAPI 3.0 nullable object enums",
    version: "3.0.4",
    schema: { nullable: true, enum: [{ id: 1 }] },
    valid: null,
    invalid: { id: 2 },
  },
  {
    name: "OpenAPI 3.0 oneOf with a nullable branch",
    version: "3.0.4",
    schema: {
      ...string,
      nullable: true,
      oneOf: [{ ...string, nullable: true }, { type: "integer" }],
    },
    valid: null,
    invalid: 1,
  },
  {
    name: "an object enum narrowed by const regardless of key order",
    schema: {
      enum: [{ id: 1 }, { id: 2, data: [0, false, null] }],
      const: { data: [-0, false, null], id: 2 },
    },
    valid: { id: 2, data: [0, false, null] },
    invalid: { id: 1 },
  },
  {
    name: "array order when const narrows an enum",
    schema: {
      enum: [
        [1, 2],
        [2, 1],
      ],
      const: [2, 1],
    },
    valid: [2, 1],
    invalid: [1, 2],
  },
  {
    name: "structural restrictions on object enum values",
    schema: {
      enum: [{ x: 1 }, { x: 2 }],
      not: { type: "object", properties: { x: { const: 1 } } },
    },
    valid: { x: 2 },
    invalid: { x: 1 },
  },
  {
    name: "a malformed excluded pattern with no enum",
    schema: { ...string, maxLength: 1, not: { pattern: "[" } },
    valid: "x",
    invalid: "xx",
  },
  {
    name: "a malformed excluded pattern reached through alternatives and a reference",
    schema: {
      ...string,
      maxLength: 1,
      not: { anyOf: [{ allOf: [ref("Shared/$defs/Broken")] }] },
    },
    models: { Shared: { $defs: { Broken: { pattern: "[" } } } },
    valid: "x",
    invalid: "xx",
  },
  {
    name: "a recursive exclusion with invalid patterns in examples and unused definitions",
    schema: {
      ...string,
      not: { anyOf: [{ pattern: "^z" }, ref("Node")] },
    },
    models: {
      Node: {
        type: "object",
        properties: { next: ref("Node") },
        examples: [{ pattern: "[" }],
        $defs: { Unused: { pattern: "[" } },
      },
    },
    valid: "abc",
    invalid: "zap",
  },
  {
    name: "valid constraints alongside an invalid pattern",
    schema: { ...string, enum: ["x", "xx"], pattern: "[", maxLength: 1 },
    valid: "x",
    invalid: "xx",
  },
  {
    name: "overlapping derived schemas even when allOf references the base discriminator",
    schema: {
      type: "object",
      required: ["kind"],
      properties: { kind: string },
      oneOf: [ref("Cat"), ref("Dog")],
      discriminator: { propertyName: "kind" },
    },
    models: {
      Cat: { allOf: [ref("Model"), branch("meow")] },
      Dog: { allOf: [ref("Model"), branch("bark")] },
    },
    valid: cat,
    invalid: { ...cat, bark: 2 },
  },
  {
    name: "a discriminator hint without restricting open string values",
    schema: {
      oneOf: [ref("Cat"), ref("Dog")],
      discriminator: { propertyName: "kind" },
    },
    valid: { kind: "tabby", meow: 1 },
    invalid: { ...cat, bark: 2 },
  },
  {
    name: "negative constraints without a usable pattern",
    schema: {
      ...string,
      enum: ["blue", "red"],
      not: { type: "string", pattern: "[" },
    },
    valid: "blue",
    invalid: "green",
  },

  {
    name: "an enum with constraints in sibling branches",
    schema: { enum: [1, 2], allOf: [{ minimum: 2 }] },
    valid: 2,
    invalid: 1,
  },
  {
    name: "an enum with negated choices",
    schema: {
      enum: ["red", "blue", "yellow"],
      not: { anyOf: [{ pattern: "^r" }, { pattern: "^y" }] },
    },
    valid: "blue",
    invalid: "red",
  },
  {
    name: "a reference restricting enum values",
    schema: { ...ref("Name"), enum: [1, "yes"] },
    valid: "yes",
    invalid: 1,
  },
  {
    name: "an enum with overlapping oneOf ranges",
    schema: { enum: [2, 5, 10], oneOf: [{ minimum: 5 }, { maximum: 5 }] },
    valid: 2,
    invalid: 5,
  },
  {
    name: "mixed values with constraints that apply only to numbers",
    schema: { anyOf: [string, { type: "number" }], minimum: 2 },
    valid: "1",
    invalid: 1,
  },

  {
    name: "pattern in a negated enum constraint",
    schema: {
      ...string,
      enum: ["blue", "red"],
      not: { ...string, pattern: "^r" },
    },
    valid: "blue",
    invalid: "red",
  },
  {
    name: "numeric exclusions through allOf",
    schema: {
      allOf: [
        { type: "integer", enum: [1, 2] },
        { not: { type: "integer", minimum: 2 } },
      ],
    },
    valid: 1,
    invalid: 2,
  },
  {
    name: "nullable with a finite exclusion",
    version: "3.0.3",
    schema: { ...string, nullable: true, not: { enum: ["x"] } },
    valid: null,
    invalid: "x",
  },
  {
    name: "a reference with a length constraint",
    schema: { ...ref("Name"), maxLength: 1 },
    valid: "a",
    invalid: "abc",
  },
  {
    name: "a length constraint in a separate allOf branch",
    schema: { allOf: [string, { maxLength: 1 }] },
    valid: "a",
    invalid: "abc",
  },
  {
    name: "a numeric constraint in a separate allOf branch",
    schema: { allOf: [{ type: "number" }, { minimum: 2 }] },
    valid: 2,
    invalid: 1,
  },
  {
    name: "bounds on an integer enum",
    schema: { type: "integer", enum: [0, 1, 2], minimum: 1 },
    valid: 1,
    invalid: 0,
  },
  {
    name: "a maximum of one Unicode code point on string enum members",
    schema: { ...string, enum: ["😀", "e\u0301"], maxLength: 1 },
    valid: "😀",
    invalid: "e\u0301",
  },
  {
    name: "a minimum of two Unicode code points on string enum members",
    schema: { ...string, enum: ["😀", "e\u0301"], minLength: 2 },
    valid: "e\u0301",
    invalid: "😀",
  },
  {
    name: "overlapping discriminated oneOf branches",
    schema: {
      oneOf: [ref("Cat"), ref("Dog")],
      discriminator: { propertyName: "kind" },
    },
    valid: cat,
    invalid: { ...cat, bark: 2 },
  },
  {
    name: "a negation on unrestricted strings",
    schema: { ...string, not: { pattern: "^z" } },
    valid: "abc",
    invalid: "zap",
  },
];

function sharedTree(leaf: Raw, reverse: boolean) {
  let value = leaf;

  for (let level = 0; level < 24; level += 1) {
    const pair = [value, value];
    value = reverse ? { z: pair, a: value } : { a: value, z: pair };
  }

  return value;
}

describe("generated request and response constraints", () => {
  it("compares shared subtrees by value without expanding every path", async () => {
    const { UniqueSchema } = await modelSchemas("3.2.1", {
      Unique: { type: "array", uniqueItems: true },
    });

    assert.isDefined(UniqueSchema);

    const leaf = { key: "x" };
    const first = sharedTree(leaf, false);
    const second = sharedTree({ key: "x" }, true);

    for (const other of [first, second]) {
      const result = UniqueSchema.safeParse([first, other]);
      const issues = result.error?.issues;
      assert.deepStrictEqual(
        issues,
        [{ code: "custom", path: [1], message: "Duplicate array item" }],
        issues?.[0]?.message
      );
    }

    leaf.key = "y";
    const distinct = UniqueSchema.safeParse([first, second]);
    assert.isTrue(distinct.success);
    expect(
      UniqueSchema.safeParse([
        [1, 2],
        [2, 1],
      ]).success
    ).toBeTruthy();
    expect(UniqueSchema.safeParse([{}, []]).success).toBeTruthy();
  });

  it("reports a cycle at the item that cannot be compared", async () => {
    const { UniqueSchema } = await modelSchemas("3.1.2", {
      Unique: { uniqueItems: true },
    });

    assert.isDefined(UniqueSchema);
    const cycle: object[] = [];
    cycle.push(cycle);
    const result = UniqueSchema.safeParse([{}, { cycle }]);
    expect(result.error?.issues).toStrictEqual([
      {
        code: "custom",
        path: [1],
        message: "Cannot compare cyclic items for uniqueness",
      },
    ]);
  });

  it("distinguishes an unsupported binary comparison from a JSON duplicate", async () => {
    const schemas = { Model: { uniqueItems: true } };
    const source = doc({ openapi: "3.1.1", components: { schemas } });
    const directory = await temporaryClientDirectory();
    await Sta.write(await pets({ source }), { directory });

    const { ModelSchema } = await vi.importActual<{
      ModelSchema: z.ZodMiniType;
    }>(pathToFileURL(join(directory, "index.ts")).href);

    const files = [new Blob(["a"]), new Blob(["b"])];
    expect(ModelSchema.safeParse(files).error?.issues).toMatchObject([
      {
        code: "custom",
        path: [1],
        message: "Cannot compare binary items for uniqueness",
      },
    ]);
    expect(ModelSchema.safeParse([{}, files[0]]).success).toBeTruthy();
    expect(
      ModelSchema.safeParse([{ data: {} }, { data: files[0] }]).success
    ).toBeTruthy();
    expect(
      ModelSchema.safeParse(files.map((data) => ({ data }))).error?.issues
    ).toMatchObject([
      {
        code: "custom",
        path: [1],
        message: "Cannot compare binary items for uniqueness",
      },
    ]);
  });

  it.each(cases)(
    "checks $name",
    { timeout: 10_000 },
    async ({ schema, version, valid, invalid, models }) => {
      const content = { "application/json": { schema: ref("Model") } };

      const source = doc({
        openapi: version ?? "3.1.0",
        components: {
          schemas: {
            Name: string,
            Cat: branch("meow"),
            Dog: branch("bark"),
            ...models,
            Model: schema,
          },
        },
        paths: {
          "/data": {
            post: {
              operationId: "save",
              requestBody: { required: true, content },
              responses: { "200": { description: "OK", content } },
            },
          },
        },
      });

      const directory = await temporaryClientDirectory();
      await Sta.write(await pets({ source }), { directory });

      const { createClient } = await vi.importActual<{
        createClient: (config: ClientOptions) => {
          data: {
            save: (input: {
              body: JsonValue;
            }) => Promise<HttpCase<string, number, unknown>>;
          };
        };
      }>(pathToFileURL(join(directory, "index.ts")).href);

      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(Response.json(valid))
        .mockResolvedValueOnce(Response.json(invalid));

      const { save } = createClient({
        baseUrl: "https://api.example",
        fetch,
      }).data;

      await expect(save({ body: valid })).resolves.toMatchObject({
        body: { kind: "decoded", data: valid },
      });
      await expect(save({ body: invalid })).rejects.toThrow(TypeError);
      expect(fetch).toHaveBeenCalledOnce();
      await expect(save({ body: valid })).resolves.toMatchObject({
        body: { kind: "invalid" },
      });
    }
  );

  it("keeps directional item references, integer conversions and issue paths", async () => {
    const int64 = { type: "integer", format: "int64" };

    const schemas = {
      Entry: {
        type: "object",
        required: ["id", "secret"],
        properties: {
          id: { ...int64, readOnly: true },
          secret: { ...string, writeOnly: true },
        },
      },
      Model: {
        type: "array",
        prefixItems: [int64],
        contains: ref("Entry"),
        uniqueItems: true,
        unevaluatedItems: {
          type: "object",
          dependentRequired: { tag: ["value"] },
          properties: { value: int64 },
        },
      },
    };

    const source = doc({ openapi: "3.1.1", components: { schemas } });
    const result = await pets({ source });
    const directory = await temporaryClientDirectory();
    await Sta.write(result, { directory });

    const { ModelSchema, ModelInputSchema } = await vi.importActual<{
      ModelSchema: z.ZodMiniType;
      ModelInputSchema: z.ZodMiniType;
    }>(pathToFileURL(join(directory, "index.ts")).href);

    const extra = { tag: "x", value: 2 };
    const input = [1, { secret: "s" }, extra];
    const output = [1, { id: 3 }, extra, { id: 4 }];
    expect(ModelInputSchema.parse(input)).toStrictEqual([
      1n,
      { secret: "s" },
      { tag: "x", value: 2n },
    ]);
    expect(ModelSchema.parse(output)).toStrictEqual([
      1n,
      { id: 3n },
      { tag: "x", value: 2n },
      { id: 4n },
    ]);
    expect([
      ModelInputSchema.safeParse(output).success,
      ModelSchema.safeParse(input).success,
    ]).toStrictEqual([false, false]);
    expect([
      ModelSchema.safeParse([...output, { id: 3n }]).error?.issues,
      ModelSchema.safeParse([...output, { tag: null }]).error?.issues,
    ]).toMatchObject([
      [{ code: "custom", path: [4] }],
      [{ code: "custom", path: [4, "value"] }],
    ]);
    await expect(
      consumerDiagnostics(result, "const data: api.Model = [1n, {id: 2n}];")
    ).resolves.toStrictEqual([]);
  });

  it("keeps pattern references recursive and directional when a sibling pattern is invalid", async () => {
    const schemas = {
      Model: {
        type: "object",
        patternProperties: {
          "^\\p{Letter}+$": ref("Entry"),
          "[": false,
        },
        unevaluatedProperties: false,
      },
      Entry: {
        type: "object",
        required: ["id", "password"],
        properties: {
          id: { type: "integer", readOnly: true },
          password: { ...string, writeOnly: true },
          nested: ref("Model"),
        },
        unevaluatedProperties: false,
      },
    };

    const source = doc({ openapi: "3.1.1", components: { schemas } });
    const directory = await temporaryClientDirectory();
    const result = await pets({ source });
    expect(result.diagnostics.map(({ message }) => message)).toContainEqual(
      expect.stringContaining("not a valid Unicode regular expression")
    );
    await Sta.write(result, { directory });

    const { ModelSchema, ModelInputSchema } = await vi.importActual<{
      ModelSchema: z.ZodMiniType;
      ModelInputSchema: z.ZodMiniType;
    }>(pathToFileURL(join(directory, "index.ts")).href);

    const input = { π: { password: "a", nested: { x: { password: "b" } } } };
    const output = { π: { id: 1, nested: { x: { id: 2 } } } };
    expect(ModelInputSchema.parse(input)).toStrictEqual(input);
    expect(ModelSchema.parse(output)).toStrictEqual(output);
    expect(ModelInputSchema.safeParse(output).success).toBeFalsy();
    expect(ModelSchema.safeParse(input).success).toBeFalsy();
  });

  it("discards annotations from failed anyOf branches on each parse", async () => {
    const schemas = {
      Model: {
        anyOf: [{ patternProperties: { "^x": { type: "integer" } } }, {}],
        unevaluatedProperties: { type: "boolean" },
      },
    };

    const source = doc({ openapi: "3.1.1", components: { schemas } });
    const directory = await temporaryClientDirectory();
    await Sta.write(await pets({ source }), { directory });

    const { ModelSchema } = await vi.importActual<{
      ModelSchema: z.ZodMiniType;
    }>(pathToFileURL(join(directory, "index.ts")).href);

    const input: Raw = { x: 1 };
    expect(ModelSchema.parse(input)).toStrictEqual({ x: 1 });
    input["x"] = "a";
    expect(ModelSchema.safeParse(input).success).toBeFalsy();
    input["x"] = false;
    expect(ModelSchema.parse(input)).toStrictEqual({ x: false });
  });

  it("allows omitted tuple suffixes but rejects undefined prefix entries", async () => {
    const prefixItems = [string, { type: ["boolean", "null"] }];

    const schemas = {
      Closed: { type: "array", prefixItems, items: false },
      Open: { prefixItems },
      Rest: {
        type: "array",
        prefixItems,
        minItems: 1,
        items: { type: "integer" },
      },
    };

    const source = doc({
      openapi: "3.1.1",
      paths: {},
      components: { schemas },
    });

    const directory = await temporaryClientDirectory();
    await Sta.write(await pets({ source }), { directory });

    const { ClosedSchema, OpenSchema, RestSchema } = await vi.importActual<{
      ClosedSchema: z.ZodMiniType;
      OpenSchema: z.ZodMiniType;
      RestSchema: z.ZodMiniType;
    }>(pathToFileURL(join(directory, "index.ts")).href);

    const sparse: boolean[] = [];
    sparse[1] = true;

    for (const schema of [ClosedSchema, OpenSchema, RestSchema]) {
      expect(schema.safeParse(["x"]).success).toBeTruthy();
      expect(schema.safeParse(["x", null]).success).toBeTruthy();
      expect(schema.safeParse([undefined, true]).success).toBeFalsy();
      expect(schema.safeParse(sparse).success).toBeFalsy();
      expect(schema.safeParse(["x", undefined]).success).toBeFalsy();
    }

    expect(ClosedSchema.safeParse([]).success).toBeTruthy();
    expect(ClosedSchema.safeParse(["x", true, 1]).success).toBeFalsy();
    expect(RestSchema.safeParse([]).success).toBeFalsy();
    expect(RestSchema.safeParse(["x", true, 1]).success).toBeTruthy();
    expect(RestSchema.safeParse(["x", undefined, 1]).success).toBeFalsy();
  });

  it("shares overlapping anyOf references without losing unique branches or oneOf matches", async () => {
    const integer = { type: "integer", format: "int64" };

    const extra = (name: string) => ({
      type: "object",
      properties: { id: integer, [name]: integer },
    });

    const schemas: Raw = {
      Base: { type: "object", properties: { id: integer } },
      Other: { type: "object", properties: { count: integer } },
      Exclusive: { oneOf: [ref("Base"), ref("Base")] },
    };

    for (let index = 1; index <= 10; index += 1) {
      const previous = ref(index === 1 ? "Base" : `Layer${index - 1}`);

      schemas[`Layer${index}`] = {
        anyOf: [previous, { ...previous, description: "Same value" }],
      };

      const left = ref(index === 1 ? "Base" : `Left${index - 1}`);
      const right = ref(index === 1 ? "Other" : `Right${index - 1}`);
      schemas[`Left${index}`] = { anyOf: [left, right] };
      schemas[`Right${index}`] = { anyOf: [right, left] };

      const a = ref(index === 1 ? "Base" : `A${index - 1}`);
      const b = ref(index === 1 ? "Other" : `B${index - 1}`);
      schemas[`A${index}`] = { anyOf: [a, b, extra(`a${index}`)] };
      schemas[`B${index}`] = { anyOf: [b, a, extra(`b${index}`)] };
    }

    const directory = await temporaryClientDirectory();

    const source = doc({
      openapi: "3.1.1",
      paths: {},
      components: { schemas },
    });

    await Sta.write(await pets({ source }), { directory });

    const models = await vi.importActual<{
      BaseSchema: z.ZodMiniType;
      Layer10Schema: z.ZodMiniType;
      Left1Schema: z.ZodMiniType;
      Left10Schema: z.ZodMiniType;
      A5Schema: z.ZodMiniType;
      A10Schema: z.ZodMiniType;
      ExclusiveSchema: z.ZodMiniType;
    }>(pathToFileURL(join(directory, "index.ts")).href);

    const read = vi.fn<() => number>(() => 42);

    const input = {
      get id() {
        return read();
      },
      count: 7,
    };

    function reads(schema: z.ZodMiniType, count: number | bigint) {
      read.mockClear();
      expect(schema.parse(input)).toStrictEqual({ id: 42n, count });

      return read.mock.calls.length;
    }

    expect(reads(models.Layer10Schema, 7)).toBe(reads(models.BaseSchema, 7));
    expect(reads(models.Left10Schema, 7n)).toBe(reads(models.Left1Schema, 7n));
    expect(models.ExclusiveSchema.safeParse(input).success).toBeFalsy();
    expect(
      models.A10Schema.parse({ a1: 1, b9: 9, a10: 10, b10: 10 })
    ).toStrictEqual({
      a1: 1n,
      b9: 9n,
      a10: 10n,
      b10: 10,
    });
    expect(reads(models.A10Schema, 7n)).toBeLessThanOrEqual(
      2 * reads(models.A5Schema, 7n)
    );
  });

  it("omits plugin types used only by validation", async () => {
    const result = await pets({
      client: false,
      source: doc({
        openapi: "3.1.0",
        paths: {},
        components: {
          schemas: {
            Name: { type: "string", not: { type: "string", format: "card" } },
            Cards: {
              properties: { meta: true },
              additionalProperties: { type: "string", format: "card" },
            },
          },
        },
      }),
      plugins: [
        {
          name: "plugin",
          mapScalar: ({ format }) =>
            format === "card" ? { name: "Card", from: "./card.ts" } : undefined,
        },
      ],
    });

    await expect(
      consumerDiagnostics(result, "type Name = Assert<Equal<api.Name,string>>;")
    ).resolves.toStrictEqual([]);
  });

  it("intersects composite enums with const in generated types", async () => {
    const schemas = {
      Selected: { enum: [{ id: 1 }, { id: 2 }], const: { id: 2 } },
      Missing: { enum: [{ id: 1 }], const: { id: 1, ["__proto__"]: null } },
    };

    const result = await pets({
      client: false,
      source: doc({ openapi: "3.1.1", paths: {}, components: { schemas } }),
    });

    const issues = await consumerDiagnostics(
      result,
      `
      type Selected = Assert<Equal<api.Selected, { id: 2 }>>;
      type Missing = Assert<Equal<api.Missing, never>>;
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("narrows literal sets in TypeScript without removing nullable strings", async () => {
    const schemas = {
      Colour: {
        ...string,
        enum: ["blue", "red"],
        not: { ...string, pattern: "^r" },
      },
      Score: { type: "integer", enum: [0, 1, 2], minimum: 1 },
      Price: {
        type: "number",
        enum: [0.3, 0.30000000000000004],
        multipleOf: 0.1,
      },
      Name: { ...string, nullable: true, not: { enum: ["x"] } },
      Choice: { ...string, nullable: true, oneOf: [{ enum: ["a"] }] },
    };

    const result = await pets({
      client: false,
      source: doc({ openapi: "3.0.3", paths: {}, components: { schemas } }),
    });

    const issues = await consumerDiagnostics(
      result,
      `
      type Colour = Assert<Equal<api.Colour,"blue">>;
      type Score = Assert<Equal<api.Score,1 | 2>>;
      type Price = Assert<Equal<api.Price,0.3>>;
      type Name = Assert<Equal<api.Name,string | null>>;
      type Choice = Assert<Equal<api.Choice,"a">>;
      type DefinedName = Assert<undefined extends api.Name ? false : true>;
      type NonNullColour = Assert<null extends api.Colour ? false : true>;
    `
    );

    expect(issues).toStrictEqual([]);
  });
});
