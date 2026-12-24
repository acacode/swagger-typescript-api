import { assert, describe, expect, it } from "vitest";

import { consumerDiagnostics, writeClient } from "../consumer.ts";
import { importSchemas } from "../schema.ts";
import { contents, doc, pets, schemaVersions } from "../support.ts";

function document(version: string) {
  const swagger = version === "2.0";
  const prefix = swagger ? "#/definitions/" : "#/components/schemas/";
  const ref = (name: string) => ({ $ref: prefix + name });

  const schemas = {
    Id: { type: "integer", description: "Target identifier", default: 2 },
    Alias: { ...ref("Id"), description: "Alias description", default: 13 },
    Created: { type: "integer", readOnly: true },
    Password: { type: "string", writeOnly: true },
    Row: {
      type: "object",
      required: ["id", "code", "created", "password"],
      properties: {
        id: {
          ...ref("Id"),
          readOnly: true,
          description: "Local identifier",
          example: 1,
        },
        code: { ...ref("Alias"), writeOnly: true },
        created: ref("Created"),
        password: ref("Password"),
      },
    },
  };

  return doc(
    swagger
      ? { swagger: version, definitions: schemas }
      : { openapi: version, components: { schemas } }
  );
}

describe("schema reference siblings", () => {
  it("ignores a discriminator mapping beside a 3.0 reference", async () => {
    const result = await pets({
      source: doc({
        openapi: "3.0.4",
        components: {
          schemas: {
            Target: { type: "string" },
            Link: { $ref: "#/x-shared/Alias" },
          },
        },
        "x-shared": {
          Alias: {
            $ref: "#/components/schemas/Target",
            discriminator: {
              propertyName: "kind",
              mapping: { bad: "#/components/schemas/Missing" },
            },
          },
        },
      }),
    });

    expect(contents(result, "contracts.ts")).toContain("type Alias = Target");
  });

  it.each(["2.0", "3.0.4", ...schemaVersions])(
    "uses the %s rules for directional fields and JSDoc",
    async (version) => {
      const legacy = version === "2.0" || version === "3.0.4";
      const result = await pets({ source: document(version) });
      const contracts = contents(result, "contracts.ts");
      expect(contracts).toContain("Target identifier");
      expect(contracts).toContain("@default 2");

      for (const text of [
        "Alias description",
        "@default 13",
        "Local identifier",
        "@example 1",
      ]) {
        expect.soft(contracts.includes(text), text).toBe(!legacy);
      }

      const input = { code: 1, password: "secret" };
      const output = { id: 1, created: 2 };

      const { RowInputSchema, RowSchema } = await importSchemas(
        await writeClient(result)
      );

      assert.isDefined(RowInputSchema);
      assert.isDefined(RowSchema);
      expect.soft(RowInputSchema.safeParse(input).success).toBe(!legacy);

      expect
        .soft(RowInputSchema.safeParse({ ...input, id: 1 }).success)
        .toBe(legacy);

      expect.soft(RowSchema.safeParse(output).success).toBe(!legacy);

      expect
        .soft(RowSchema.safeParse({ ...output, code: 1 }).success)
        .toBe(legacy);

      await expect(
        consumerDiagnostics(
          result,
          `
            type Input = Assert<Equal<api.RowInput, {
              id${legacy ? ": number" : "?: never"};
              code: number; password: string; created?: never;
            }>>;
            type Output = Assert<Equal<api.Row, {
              code${legacy ? ": number" : "?: never"};
              id: number; created: number; password?: never;
            }>>;
          `
        )
      ).resolves.toStrictEqual([]);
    }
  );
});
