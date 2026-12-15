import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";
import type * as z from "zod/mini";

import { generateApi, writeFiles } from "../../src/index.ts";
import type { Success } from "../../src/index.ts";
import type { JsonValue, Raw } from "../../src/ir.ts";
import type { ClientOptions, HttpCase } from "../../src/runtime/types.ts";
import dialect31 from "../../vendor/openapi/3.1-dialect.json" with { type: "json" };
import dialect32 from "../../vendor/openapi/3.2-dialect.json" with { type: "json" };
import { consumerDiagnostics } from "../consumer.ts";
import { doc, pets, success } from "../support.ts";
import { temporaryClientDirectory, temporaryDirectory } from "../temporary.ts";

type Hint = z.ZodMiniType & {
  discriminator: (value: Raw) => string | undefined;
};

async function load<T>(result: Success) {
  const directory = await temporaryClientDirectory();
  await writeFiles(result, { directory });

  return await vi.importActual<T>(
    pathToFileURL(join(directory, "index.ts")).href
  );
}

const openapi = "3.2.1";
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const object = { type: "object" };
const propertyName = "kind";

const tagged = {
  ...object,
  required: ["kind"],
  properties: { kind: { type: "string" } },
};

const api = (schemas: Raw) => doc({ openapi, components: { schemas } });

describe("OpenAPI 3.2 discriminator hints", () => {
  it("uses the schema resource vocabulary independently of the document version", async () => {
    const schemas = {
      Pet: {
        anyOf: [ref("Cat"), ref("OtherPet")],
        discriminator: { propertyName, defaultMapping: "OtherPet" },
      },
      Legacy: {
        $schema: dialect31.$id,
        ...object,
        discriminator: { propertyName },
      },
      Cat: tagged,
      OtherPet: object,
    };

    const source = doc({
      openapi: "3.1.2",
      jsonSchemaDialect: dialect32.$id,
      components: { schemas },
    });

    const result = await pets({ source });

    const { PetSchema, LegacySchema } = await load<{
      PetSchema: Hint;
      LegacySchema: z.ZodMiniType;
    }>(result);

    expect(PetSchema.discriminator({})).toBe("OtherPet");
    expect(LegacySchema).not.toHaveProperty("discriminator");
    await expect(
      consumerDiagnostics(
        result,
        `
      const hint: "Cat" | "OtherPet" = api.PetSchema.discriminator({});
      // @ts-expect-error The 3.1 schema has no defaultMapping hint.
      api.LegacySchema.discriminator({});
    `
      )
    ).resolves.toStrictEqual([]);
  });

  it("binds defaults to input and output names without choosing a validator", async () => {
    const other = {
      ...object,
      required: ["secret", "id"],
      properties: {
        secret: { type: "string", writeOnly: true },
        id: { type: "integer", readOnly: true },
      },
    };

    const schemas = {
      Pet: {
        oneOf: [ref("Cat"), ref("OtherPet")],
        discriminator: {
          propertyName,
          mapping: { kitten: "Cat" },
          defaultMapping: "OtherPet",
        },
      },
      Cat: {
        ...object,
        required: ["meow"],
        properties: { meow: { type: "boolean" } },
      },
      OtherPet: other,
    };

    const content = { "application/json": { schema: ref("Pet") } };

    const post = {
      operationId: "save",
      requestBody: { required: true, content },
      responses: { 200: { description: "OK", content } },
    };

    const source = doc({
      openapi,
      components: { schemas },
      paths: { "/pets": { post } },
    });

    const result = await pets({ source });

    const { PetSchema, PetInputSchema, createClient } = await load<{
      PetSchema: Hint;
      PetInputSchema: Hint;
      createClient: (config: ClientOptions) => {
        pets: {
          save: (input: {
            body: JsonValue;
          }) => Promise<HttpCase<string, number, unknown>>;
        };
      };
    }>(result);

    expect([
      PetInputSchema.discriminator({}),
      PetSchema.discriminator({ kind: "unlisted" }),
      PetSchema.discriminator({ kind: "kitten" }),
    ]).toStrictEqual(["OtherPetInput", "OtherPet", "Cat"]);
    await expect(
      consumerDiagnostics(
        result,
        `
      const input: "Cat" | "OtherPetInput" = api.PetInputSchema.discriminator({});
      const output: "Cat" | "OtherPet" = api.PetSchema.discriminator({});
      const cat: api.Pet = { meow: true };
      const other: api.PetInput = { secret: "ok" };
      // @ts-expect-error An implicit hint is not a proof of Cat.
      const wrong: "Cat" = api.PetSchema.discriminator({kind: "Cat"});
    `
      )
    ).resolves.toStrictEqual([]);

    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json({ id: 1, kind: "Cat" }));

    const { save } = createClient({
      baseUrl: "https://api.example",
      fetch,
    }).pets;

    await expect(
      save({ body: { meow: true, secret: "overlap" } })
    ).rejects.toMatchObject({
      message: "Invalid request body",
      cause: { issues: [{ code: "invalid_union", errors: [] }] },
    });
    expect(fetch).not.toHaveBeenCalled();
    await expect(save({ body: { meow: true } })).resolves.toMatchObject({
      body: { kind: "decoded", data: { id: 1, kind: "Cat" } },
    });
  });

  it("resolves implicit names only from components and explicit overrides from aliases and inline URI references", async () => {
    const schemas = {
      Model: {
        anyOf: [
          ref("Cat"),
          ref("Dog"),
          ref("Other_Pet"),
          { ...object, title: "Inline" },
        ],
        discriminator: {
          propertyName: "__proto__",
          mapping: {
            Cat: "Dog",
            ["__proto__"]: ref("Cat").$ref,
            inlined: "#/components/schemas/Model/anyOf/3",
          },
          defaultMapping: "Alias",
        },
      },
      Cat: object,
      Dog: object,
      OtherPet: object,
      Other_Pet: object,
      Alias: ref("Other_Pet"),
    };

    const result = await pets({ source: api(schemas) });
    const { ModelSchema } = await load<{ ModelSchema: Hint }>(result);
    const { discriminator } = ModelSchema;

    expect(
      [
        "Cat",
        "Dog",
        "__proto__",
        "Other_Pet",
        "OtherPet",
        "constructor",
        "Inline",
        "inlined",
      ].map((value) => discriminator({ ["__proto__"]: value }))
    ).toStrictEqual([
      "Dog",
      "Dog",
      "Cat",
      "OtherPet1",
      "Alias",
      "Alias",
      "Alias",
      "Type3",
    ]);
    const prototype = { ["__proto__"]: "Dog" };
    expect(discriminator({ __proto__: prototype })).toBe("Alias");
    await expect(
      consumerDiagnostics(
        result,
        `
      type Names = Assert<Equal<ReturnType<typeof api.ModelSchema.discriminator>, "Dog" | "Cat" | "OtherPet1" | "Alias" | "Type3">>;
    `
      )
    ).resolves.toStrictEqual([]);
  });

  it("exports an external allOf fallback without requiring child fields on the parent", async () => {
    const dir = await temporaryDirectory();
    const path = join(dir, "api.yaml");
    await writeFile(
      path,
      `openapi: 3.2.1
components:
  schemas:
    Pet:
      type: object
      properties: {kind: {type: string}}
      discriminator: {propertyName: kind, defaultMapping: './models.yaml#/Unknown'}
    Cat:
      allOf: [{$ref: '#/components/schemas/Pet'}, {required: [meow]}]
`
    );
    await writeFile(
      join(dir, "models.yaml"),
      `Unknown:
  allOf:
    - $ref: './api.yaml#/components/schemas/Pet'
    - required: [age]
      properties: {age: {type: integer}}
`
    );
    const result = await pets({ source: { kind: "file", path } });

    const { PetSchema, UnknownSchema } = await load<{
      PetSchema: Hint;
      UnknownSchema: z.ZodMiniType;
    }>(result);

    expect([
      PetSchema.discriminator({ kind: "Cat" }),
      PetSchema.discriminator({}),
    ]).toStrictEqual(["Cat", "Unknown"]);
    expect(PetSchema.safeParse({}).success).toBeTruthy();
    expect(UnknownSchema.safeParse({}).success).toBeFalsy();
    await expect(
      consumerDiagnostics(
        result,
        `
      const pet: api.Pet = {};
      const fallback: api.Unknown = { age: 1 };
      // @ts-expect-error The child still needs its own fields.
      const incomplete: api.Unknown = pet;
    `
      )
    ).resolves.toStrictEqual([]);
  });

  it("recognises required tags through refs, allOf and every listed alternative", async () => {
    const schemas = {
      Tag: tagged,
      Left: { allOf: [ref("Tag")] },
      Right: ref("Tag"),
      Pet: {
        anyOf: [ref("Left"), ref("Right")],
        discriminator: { propertyName },
      },
      Both: {
        allOf: [ref("Tag")],
        anyOf: [object, ref("Right")],
        discriminator: { propertyName },
      },
    };

    const result = await pets({ source: api(schemas) });
    const { PetSchema } = await load<{ PetSchema: Hint }>(result);
    expect(result.diagnostics).toStrictEqual([]);
    expect(PetSchema.discriminator({ kind: "Left" })).toBe("Left");
    expect(PetSchema.discriminator({ kind: "Absent" })).toBeUndefined();
    await expect(
      consumerDiagnostics(
        result,
        `
      type Names = Assert<Equal<ReturnType<typeof api.PetSchema.discriminator>, "Left" | "Right" | undefined>>;
    `
      )
    ).resolves.toStrictEqual([]);
  });

  it("rejects invalid discriminator declarations at the responsible source", async () => {
    const primary = { anyOf: [ref("Cat")] };
    const invalid = { propertyName, defaultMapping: "Outside" };

    const cases: [Raw, JsonValue, string][] = [
      [primary, false, ""],
      [primary, {}, "/propertyName"],
      [primary, { propertyName, mapping: [] }, "/mapping"],
      [primary, { propertyName, mapping: { "a/b": 1 } }, "/mapping/a~1b"],
      [primary, { propertyName, defaultMapping: false }, "/defaultMapping"],
      [primary, { propertyName }, "/defaultMapping"],
      [primary, invalid, "/defaultMapping"],
      [
        primary,
        { propertyName, mapping: { tag: "Outside" }, defaultMapping: "Cat" },
        "/mapping/tag",
      ],
      [object, invalid, "/defaultMapping"],
    ];

    for (const [schema, discriminator, suffix] of cases) {
      const source = api({
        Cat: object,
        Outside: object,
        Pet: { ...schema, discriminator },
      });

      await expect(generateApi({ source })).resolves.toMatchObject({
        ok: false,
        diagnostics: [
          {
            code: "INPUT_DISCRIMINATOR",
            severity: "error",
            source: {
              pointer: `/components/schemas/Pet/discriminator${suffix}`,
            },
          },
        ],
      });
    }
  });

  it("requires an inheriting mapping to be listed beside oneOf or anyOf", async () => {
    const source = api({
      Cat: object,
      Dog: { allOf: [ref("Pet")] },
      Pet: {
        anyOf: [ref("Cat")],
        discriminator: { propertyName, defaultMapping: "Dog" },
      },
    });

    await expect(generateApi({ source })).resolves.toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: "INPUT_DISCRIMINATOR",
          message:
            "The mapped schema must be a listed oneOf or anyOf alternative.",
        },
      ],
    });
  });

  it("distinguishes an alias from two alternatives refining the same reference", async () => {
    const source = api({
      Base: object,
      Cat: { ...ref("Base"), required: ["meow"] },
      Dog: { ...ref("Base"), required: ["bark"] },
      Pet: {
        anyOf: [ref("Cat")],
        discriminator: { propertyName, defaultMapping: "Dog" },
      },
    });

    await expect(generateApi({ source })).resolves.toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: "INPUT_DISCRIMINATOR",
          source: {
            pointer: "/components/schemas/Pet/discriminator/defaultMapping",
          },
        },
      ],
    });
  });

  it("keeps a recursive allOf child behind an alias bound to the base", async () => {
    const source = api({
      Base: {
        ...object,
        anyOf: [ref("Alias")],
        discriminator: { propertyName, defaultMapping: "Child" },
      },
      Alias: ref("Child"),
      Child: {
        allOf: [
          ref("Base"),
          { required: ["id"], properties: { id: { type: "integer" } } },
        ],
      },
    });

    const result = await pets({ source });
    const { BaseSchema } = await load<{ BaseSchema: Hint }>(result);

    expect(BaseSchema.discriminator({})).toBe("Child");
    expect(BaseSchema.safeParse({}).success).toBeFalsy();
    expect(BaseSchema.safeParse({ id: 42 }).success).toBeTruthy();
  });

  it("warns once for undecided tag presence and keeps earlier dialects unchanged", async () => {
    const schemas = {
      Cat: { ...object, minProperties: 1 },
      Pet: { anyOf: [ref("Cat")], discriminator: { propertyName } },
    };

    const result = await pets({ source: api(schemas) });
    expect(result.diagnostics).toMatchObject([
      { code: "SCHEMA_APPROXIMATION" },
      {
        code: "INPUT_DISCRIMINATOR",
        severity: "warning",
        source: {
          pointer: "/components/schemas/Pet/discriminator/defaultMapping",
        },
      },
    ]);

    const older = await pets({
      source: doc({ openapi: "3.1.2", components: { schemas } }),
    });

    const { PetSchema } = await load<{ PetSchema: z.ZodMiniType }>(older);
    expect(older.diagnostics).toMatchObject([{ code: "SCHEMA_APPROXIMATION" }]);
    expect(PetSchema).not.toHaveProperty("discriminator");

    const contracts = success(
      await generateApi({ source: api(schemas), client: false })
    );

    await expect(
      consumerDiagnostics(
        contracts,
        `
      const pet: api.Pet = {};
      // @ts-expect-error Contracts only expose the type.
      api.PetSchema.discriminator(pet);
    `
      )
    ).resolves.toStrictEqual([]);
  });
});
