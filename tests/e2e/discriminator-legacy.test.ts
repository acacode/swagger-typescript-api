import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";
import type * as z from "zod/mini";

import * as Sta from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import { compileConsumer, writeClient } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { doc, pets } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const propertyName = "kind";
const kind = { type: "string" };

const branch = (sound: string) => ({
  type: "object",
  required: [sound],
  properties: { kind, [sound]: { type: "boolean" } },
});

type Hint = z.ZodMiniType & {
  discriminator: (value: Raw) => string | undefined;
};

async function petSchema(result: Sta.Success) {
  const directory = await writeClient(result);

  const { PetSchema } = await vi.importActual<{ PetSchema: Hint }>(
    pathToFileURL(join(directory, "index.ts")).href
  );

  return PetSchema;
}

describe.each(["3.0.4", "3.1.2"])(
  "OpenAPI %s discriminator hints",
  (openapi) => {
    it.each(["oneOf", "anyOf"])(
      "resolves explicit and implicit %s tags without choosing a validator",
      async (keyword) => {
        const source = schemaDocument(openapi, {
          Pet: {
            [keyword]: [ref("Cat"), ref("Dog")],
            discriminator: {
              propertyName,
              mapping: { kitten: "Cat", puppy: ref("Dog").$ref },
              defaultMapping: "Missing",
            },
          },
          Cat: branch("meow"),
          Dog: branch("bark"),
        });

        const result = await pets({
          source,
          plugins: [
            {
              name: "rename",
              proposeName: (symbol) =>
                symbol.suggested === "Cat" ? "Kitty" : undefined,
            },
          ],
        });

        const schema = await petSchema(result);
        expect(result.diagnostics.map((issue) => issue.code)).toStrictEqual(
          keyword === "oneOf" ? ["SCHEMA_APPROXIMATION"] : []
        );
        expect(
          ["Cat", "kitten", "Dog", "puppy", "missing"].map((tag) =>
            schema.discriminator({ kind: tag })
          )
        ).toStrictEqual(["Kitty", "Kitty", "Dog", "Dog", undefined]);

        expect(schema.discriminator({})).toBeUndefined();
        expect([
          schema.safeParse({ kind: "puppy", meow: true }).success,
          schema.safeParse({ kind: "kitten" }).success,
          schema.safeParse({ meow: true, bark: true }).success,
        ]).toStrictEqual([true, false, keyword === "anyOf"]);

        await compileConsumer(
          result,
          `
        type Models = Assert<Equal<ReturnType<typeof api.PetSchema.discriminator>, "Kitty" | "Dog" | undefined>>;
        const pet: api.Pet = { kind: "puppy", meow: true };
      `
        );
      }
    );

    it("finds direct and transitive allOf descendants and their aliases", async () => {
      const source = schemaDocument(openapi, {
        Pet: {
          type: "object",
          properties: { kind },
          discriminator: {
            propertyName,
            mapping: { house: ref("Kitten").$ref },
          },
        },
        Cat: {
          allOf: [
            ref("Pet"),
            { type: "object", required: ["meow"], properties: { meow: kind } },
          ],
        },
        Kitten: { allOf: [ref("Cat")] },
        Alias: ref("Kitten"),
        Other: { type: "object" },
      });

      const result = await pets({ source });
      const schema = await petSchema(result);
      expect(
        ["Cat", "Kitten", "Alias", "house", "Other"].map((tag) =>
          schema.discriminator({ kind: tag })
        )
      ).toStrictEqual(["Cat", "Kitten", "Alias", "Kitten", undefined]);
      expect(schema.safeParse({ kind: "house" }).success).toBeTruthy();

      await compileConsumer(
        result,
        `
      type Models = Assert<Equal<ReturnType<typeof api.PetSchema.discriminator>, "Cat" | "Kitten" | "Alias" | undefined>>;
    `
      );
    });

    it("rejects malformed mappings at the offending source", async () => {
      const cases = [
        { mapping: [], suffix: "" },
        { mapping: { "a/b": 1 }, suffix: "/a~1b" },
      ];

      for (const { mapping, suffix } of cases) {
        const source = schemaDocument(openapi, {
          Pet: { discriminator: { propertyName, mapping } },
        });

        await expect(Sta.generate({ source })).resolves.toMatchObject({
          ok: false,
          diagnostics: [
            {
              code: "INPUT_DISCRIMINATOR",
              severity: "error",
              source: {
                pointer: `/components/schemas/Pet/discriminator/mapping${suffix}`,
              },
            },
          ],
        });
      }
    });

    it("reports a cyclic discriminator target without following aliases forever", async () => {
      const source = schemaDocument(openapi, {
        Pet: { discriminator: { propertyName, mapping: { cat: "Cat" } } },
        Cat: ref("Alias"),
        Alias: ref("Cat"),
      });

      await expect(Sta.generate({ source })).resolves.toMatchObject({
        ok: false,
        diagnostics: [{ code: "REF_CYCLE" }],
      });
    });
  }
);

describe("Swagger 2.0 discriminator mappings", () => {
  it("declares targets reached only by a mapping without emitting an OpenAPI hint", async () => {
    const source = doc({
      swagger: "2.0",
      info: { title: "Pets", version: "1" },
      paths: {},
      definitions: {
        Pet: {
          type: "object",
          discriminator: {
            propertyName,
            mapping: {
              kitten: "#/definitions/Container/properties/cat",
              inline: { type: "string" },
            },
          },
        },
        Container: { type: "object", properties: { cat: branch("meow") } },
        Animal: {
          type: "object",
          discriminator: "kind",
          required: ["kind"],
          properties: { kind },
        },
      },
    });

    const result = await pets({ source });
    await expect(petSchema(result)).resolves.not.toHaveProperty(
      "discriminator"
    );
    await compileConsumer(
      result,
      `
      const cat: api.Cat = {meow: true};
      const animal: api.Animal = {kind: "Cat"};
    `
    );
  });
});

describe("Discriminator inheritance index", () => {
  it("shares inherited targets along a long chain of annotated aliases", async () => {
    const schemas: Raw = {
      Base: {
        type: "object",
        properties: { kind },
        discriminator: { propertyName },
      },
      Child: { allOf: [ref("Base")] },
    };

    let target = "Child";

    for (let i = 0; i < 1500; i += 1) {
      const name = `Alias${i}`;
      schemas[name] = { ...ref(target), description: "Alias" };
      target = name;
    }

    const source = schemaDocument("3.1.2", schemas);
    await expect(
      Sta.generate({ source, client: false })
    ).resolves.toMatchObject({
      ok: true,
      diagnostics: [],
    });
  });

  it("resolves independent allOf families within the schema work limit", async () => {
    const schemas: Raw = {};

    for (let i = 0; i < 750; i += 1) {
      schemas[`Base${i}`] = {
        type: "object",
        properties: { kind },
        discriminator: { propertyName },
      };
      schemas[`Child${i}`] = { allOf: [ref(`Base${i}`)] };
    }

    const source = schemaDocument("3.1.2", schemas);
    await expect(
      Sta.generate({ source, client: false })
    ).resolves.toMatchObject({
      ok: true,
      diagnostics: [],
    });
  });
});
