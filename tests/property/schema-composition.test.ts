import { assert, describe, expect, it } from "vitest";

import type { Source } from "../../src/index.ts";
import type { JsonValue } from "../../src/ir.ts";
import {
  compileExample,
  consumerDiagnostics,
  writeClient,
} from "../consumer.ts";
import { importSchemas, schemaDocument, validators } from "../schema.ts";
import { doc, generateForMode, pets, schemaVersions } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const required = { required: ["x"] };
const parent = { type: "object", ...required };

const fields = {
  properties: { x: { const: 1 }, id: { type: "integer", readOnly: true } },
};

const maybe = { type: ["object", "integer", "null", "array"], ...fields };

describe("Container constraints without an explicit type", () => {
  it.each(["2.0", "3.0.4"])(
    "applies %s container keywords only to values of the matching type",
    async (version) => {
      const models = {
        Named: { properties: { name: { type: "string" } } },
        List: { items: { type: "integer" } },
        Flags: { additionalProperties: { type: "boolean" } },
      };

      const source =
        version === "2.0"
          ? doc({ swagger: version, definitions: models, paths: {} })
          : schemaDocument(version, models);

      const directory = await writeClient(await pets({ source }));
      const generated = await importSchemas(directory);

      for (const [name, valid, invalid] of [
        ["Named", { name: "ok" }, { name: 1 }],
        ["List", [1], ["no"]],
        ["Flags", { enabled: true }, { enabled: "no" }],
      ] as const) {
        const schema = generated[`${name}Schema`];
        assert.isDefined(schema);

        for (const value of [null, "ok", 1, false, valid]) {
          expect(schema.safeParse(value).success).toBeTruthy();
        }

        expect(schema.safeParse(invalid).success).toBeFalsy();
      }

      await compileExample(
        directory,
        `
      const named: api.Named[] = ["ok", null, [], { name: "ok" }];
      const list: api.List[] = ["ok", null, {}, [1]];
      const flags: api.Flags[] = ["ok", null, [], { enabled: true }];
      type BadName = Assert<Equal<{ name: number } extends api.Named ? true : false, false>>;
      type BadItem = Assert<Equal<string[] extends api.List ? true : false, false>>;
      type BadFlag = Assert<Equal<{ enabled: string } extends api.Flags ? true : false, false>>;
    `
      );
    }
  );
});

const schemas = {
  Maybe: maybe,
  Fields: fields,
  AnyRow: { ...parent, anyOf: [fields] },
  OneRow: { ...parent, oneOf: [ref("Fields"), { type: "null" }] },
  Inline: { type: "object", allOf: [maybe, required] },
  Reversed: { type: "object", allOf: [required, ref("Maybe")] },
  Nested: {
    allOf: [{ allOf: [{ type: "object" }, ref("Maybe")] }, required],
  },
  Repeated: {
    type: "object",
    allOf: [
      { type: "object" },
      { properties: { x: { type: "integer" } } },
      { propertyNames: { maxLength: 2 } },
      ref("Maybe"),
      required,
    ],
  },
};

describe.each(schemaVersions)(
  "OpenAPI %s object constraints across schema branches",
  (openapi) => {
    it("preserves explicit object constraints on both projections without requiring an index signature", async () => {
      const source = schemaDocument(openapi, schemas);

      const issues = await consumerDiagnostics(
        await pets({ source }),
        `
        interface Data { x: 1 }
        declare const data: Data;
        const input: api.InlineInput = data;
        const output: api.Reversed = data;
        const nested: api.Nested = data;
        const repeated: api.RepeatedInput = data;
        type AnyRow = Assert<Equal<api.AnyRow["x"], 1>>;
        type OneRow = Assert<Equal<api.OneRowInput["x"], 1>>;
        const optional: api.Fields = {};
        // The containing object type rules out null.
        const /*TS2322*/wrong/*end*/: api.Inline = null;
        // An integer satisfies only the referenced branch.
        const /*TS2322*/number/*end*/: api.ReversedInput = 1;
        // The outer required list applies in the nested allOf.
        const /*TS2322*/missing/*end*/: api.Nested = {};
        const original: api.Maybe[] = [1, null, []];
      `
      );

      expect(issues).toStrictEqual([]);
    });

    it("retains the type even when all the properties belong to another branch", async () => {
      const accepts = await validators(openapi, schemas);

      const invalid = [null, 1, [], {}, { x: 2 }];

      for (const name of [
        "Inline",
        "Reversed",
        "Nested",
        "Repeated",
        "AnyRow",
        "OneRow",
      ]) {
        for (const projection of [name, `${name}Input`]) {
          expect(accepts(projection, { x: 1 })).toBeTruthy();

          expect(
            invalid.filter((value) => accepts(projection, value))
          ).toStrictEqual([]);
        }
      }

      expect(accepts("Maybe", null)).toBeTruthy();
      expect(accepts("Fields", {})).toBeTruthy();
    });
  }
);

type Samples = Record<
  string,
  {
    accept: JsonValue[];
    reject: JsonValue[];
    rejectAtRuntime?: JsonValue[];
  }
>;

async function checkModels(source: Source, samples: Samples) {
  const directory = await writeClient(await generateForMode(source, "zod"));
  const generated = await importSchemas(directory);
  const consumer: string[] = [];

  for (const [name, { accept, reject, rejectAtRuntime = [] }] of Object.entries(
    samples
  )) {
    const schema = generated[`${name}Schema`];
    assert.isDefined(schema);
    const values = [...accept, ...reject];

    const accepted = [...values, ...rejectAtRuntime].flatMap((value) => {
      const parsed = schema.safeParse(value);

      return parsed.success ? [parsed.data] : [];
    });

    expect({ name, accepted }).toStrictEqual({ name, accepted: accept });

    for (const [index, value] of values.entries()) {
      const literal = JSON.stringify(value);
      consumer.push(
        `type Case${consumer.length} = Assert<Equal<${literal} extends api.${name} ? true : false, ${index < accept.length}>>;`
      );
    }
  }

  const example = consumer.join("\n");
  await compileExample(directory, example);

  return await consumerDiagnostics(
    await generateForMode(source, "default"),
    example
  );
}

const kind = (name: string) => ({ type: "string", enum: [name] });
const select = (key: "then" | "else", value: JsonValue) => ({ [key]: value });

describe("Shared requirements in composed models", () => {
  it.each(["3.0.4", ...schemaVersions])(
    "keeps visible fields required in each %s alternative and direction",
    async (openapi) => {
      const identity = { type: "integer", readOnly: true };
      const password = { type: "string", writeOnly: true };
      const base = { type: "object", required: ["kind", "id", "secret"] };

      const arm = (name: string) => ({
        properties: { kind: kind(name), id: ref("Id"), secret: password },
      });

      const publicArm = {
        properties: { kind: kind("b"), id: { type: "integer" } },
      };

      const source = schemaDocument(openapi, {
        Id: identity,
        First: arm("a"),
        Same: { ...base, oneOf: [arm("a"), arm("b")] },
        Mixed: { allOf: [base, { anyOf: [ref("First"), publicArm] }] },
      });

      const input = { kind: "a", secret: "s" };
      const output = { kind: "a", id: 1 };
      const both = { ...input, ...output };
      const visible = { kind: "b", id: 1, secret: "s" };
      const missing = { kind: "a" };
      const reject = [missing, both, { id: 1, secret: "s" }];

      await expect(
        checkModels(source, {
          SameInput: { accept: [input], reject: [...reject, output, visible] },
          Same: { accept: [output], reject: [...reject, input, visible] },
          MixedInput: {
            accept: [input, visible],
            reject: [...reject, { kind: "b", secret: "s" }],
          },
          Mixed: {
            accept: [output, visible],
            reject: [...reject, { kind: "b", id: 1 }],
          },
        })
      ).resolves.toStrictEqual([]);
    }
  );

  it("enforces directional fields only when a condition or dependency applies", async () => {
    const base = { type: "object", required: ["kind", "id"] };
    const choice = { properties: { id: { type: "integer", readOnly: true } } };

    const source = schemaDocument("3.1.2", {
      Guard: {
        ...base,
        if: { properties: { kind: { const: "a" } } },
        ...select("then", choice),
      },
      NoThen: {
        ...base,
        if: {
          properties: {
            kind: { const: "a" },
            id: { type: "integer", format: "int64" },
          },
        },
        else: { properties: { id: { type: "integer", writeOnly: true } } },
      },
      Depends: { ...base, dependentSchemas: { kind: choice } },
      Split: {
        type: "object",
        required: ["kind"],
        allOf: [
          { dependentSchemas: { kind: { ...choice, required: ["id"] } } },
        ],
      },
      Optional: {
        type: "object",
        required: ["id"],
        dependentSchemas: { kind: choice },
      },
    });

    const input = { kind: "a" };
    const output = { ...input, id: 1 };

    await expect(
      checkModels(source, {
        GuardInput: {
          accept: [input, { kind: "b", id: 1 }],
          reject: [{}],
          rejectAtRuntime: [{ kind: "b" }, output],
        },
        NoThen: {
          accept: [output, { kind: "b" }],
          reject: [{}],
          rejectAtRuntime: [input],
        },
        DependsInput: { accept: [input], reject: [{}, output] },
        SplitInput: { accept: [input], reject: [{}, output] },
        Split: { accept: [output], reject: [input] },
        OptionalInput: {
          accept: [input, { id: 1 }],
          reject: [{}],
          rejectAtRuntime: [output],
        },
        Optional: { accept: [output, { id: 1 }], reject: [input, {}] },
        Guard: { accept: [output], reject: [input] },
        Depends: { accept: [output], reject: [input] },
      })
    ).resolves.toStrictEqual([]);
  });

  it("keeps the parent direction when distributing integer representations", async () => {
    const source = schemaDocument("3.1.2", {
      Dependency: {
        type: ["object", "integer"],
        format: "int64",
        required: ["id"],
        dependentSchemas: {
          kind: { properties: { id: { type: "integer", readOnly: true } } },
        },
      },
      Choice: {
        type: ["object", "integer"],
        required: ["id"],
        oneOf: [
          {
            type: "object",
            properties: { id: { type: "integer", readOnly: true } },
          },
          { type: "integer", format: "int64" },
        ],
      },
    });

    const directory = await writeClient(await pets({ source }));

    const { ChoiceInputSchema, DependencyInputSchema } =
      await importSchemas(directory);

    assert.isDefined(ChoiceInputSchema);
    assert.isDefined(DependencyInputSchema);
    expect(DependencyInputSchema.parse(1)).toBe(1n);
    expect(ChoiceInputSchema.safeParse({}).success).toBeTruthy();
    expect(ChoiceInputSchema.parse(1)).toBe(1n);

    await compileExample(
      directory,
      `
      const dependency: api.DependencyInput[] = [{kind: "a"}, {id: 1}, 1n];
      const inputs: api.ChoiceInput[] = [{}, 1n];
      const outputs: api.Choice[] = [{id: 1}, 1n];
      type NoId = Assert<Equal<{id: 1} extends api.ChoiceInput ? true : false, false>>;
      type RequiredId = Assert<Equal<{} extends api.Choice ? true : false, false>>;
    `
    );
  });

  it("preserves scalars alongside object and array assertions", async () => {
    const object = { type: "object" };
    const array = { type: "array" };
    const text = { type: "string" };

    const source = schemaDocument("3.1.2", {
      Maybe: {
        type: ["object", "null"],
        allOf: [
          { oneOf: [object, { type: "null" }] },
          { properties: { name: text } },
        ],
      },
      Listed: {
        enum: ["x", {}],
        anyOf: [object, text],
        additionalProperties: false,
      },
      Flag: {
        type: ["array", "boolean"],
        allOf: [{ if: array, ...select("then", true) }, { items: text }],
      },
    });

    await expect(
      checkModels(source, {
        Maybe: { accept: [null, { name: "a" }], reject: [true, { name: 1 }] },
        Listed: { accept: ["x", {}], reject: ["y", { extra: 1 }] },
        Flag: { accept: [false, ["a"]], reject: [null, [1]] },
      })
    ).resolves.toStrictEqual([]);
  });

  it("preserves Swagger nullability at the reference or enclosing allOf only", async () => {
    const target = { $ref: "#/definitions/Bare" };
    const nullable = { ...target, "x-nullable": true };

    const source = doc({
      swagger: "2.0",
      definitions: {
        Bare: { type: "object" },
        Maybe: { allOf: [nullable, required] },
        Strict: { allOf: [nullable, required, target] },
        Items: {
          allOf: [{ "x-nullable": true, allOf: [{ type: "array" }] }],
          items: { type: "string" },
        },
      },
    });

    await expect(
      checkModels(source, {
        Bare: { accept: [{}], reject: [null] },
        Maybe: { accept: [null, { x: 1 }], reject: [{}, false] },
        Strict: { accept: [{ x: 1 }], reject: [{}, null] },
        Items: { accept: [null, ["a"]], reject: [true, [1]] },
      })
    ).resolves.toStrictEqual([]);
  });
});
