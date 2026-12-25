import { assert, describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import {
  compileExample,
  consumerDiagnostics,
  writeClient,
} from "../consumer.ts";
import { importSchemas } from "../schema.ts";
import { contents, doc, pets, schemaVersions } from "../support.ts";
import { runExample } from "./process.ts";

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

function swaggerRef(name: string) {
  return { $ref: `#/definitions/${name}` };
}

const post = (schema: Raw) => ({
  post: {
    parameters: [{ in: "body", name: "id", required: true, schema }],
    responses: { 204: { description: "Saved" } },
  },
});

describe("schema reference siblings", () => {
  it("keeps Swagger x-nullable local to a reference in fields and body schemas", async () => {
    const nullable = (name: string) => ({
      ...swaggerRef(name),
      "x-nullable": true,
    });

    const schema = nullable("Row");
    const id = { type: "integer", format: "int64", enum: [1, 2] };

    const source = doc({
      swagger: "2.0",
      definitions: {
        Id: id,
        MaybeId: nullable("Id"),
        Composed: { allOf: [nullable("Id")] },
        RequiredId: { allOf: [nullable("Id"), swaggerRef("Id")] },
        Created: { type: "string", readOnly: true },
        Row: {
          type: "object",
          required: ["id", "parent", "created"],
          properties: {
            id: swaggerRef("Id"),
            parent: { ...swaggerRef("MaybeId"), readOnly: true },
            created: nullable("Created"),
          },
        },
      },
      paths: {
        "/rows": {
          post: {
            operationId: "save",
            parameters: [{ in: "body", name: "row", required: true, schema }],
            responses: { 200: { description: "Saved", schema } },
          },
        },
      },
    });

    const directory = await writeClient(await pets({ source }));
    await compileExample(
      directory,
      `
        type Maybe = Assert<Equal<api.MaybeId, api.Id | null>>;
        type Composed = Assert<Equal<api.Composed, api.Id | null>>;
        type RequiredId = Assert<Equal<api.RequiredId, api.Id>>;
        type Field = Assert<Equal<api.RowInput["parent"], api.Id | null>>;
        type Created = Assert<Equal<api.Row["created"], string | null>>;
        type Body = Assert<Equal<api.SaveInput["body"], api.RowInput | null>>;
        const input: api.RowInput = { id: 1n, parent: null };
      `
    );

    const { stdout } = await runExample(
      directory,
      `
        import assert from "node:assert/strict";
        import { createClient, ComposedSchema, IdSchema, RequiredIdSchema, RowInputSchema, RowSchema } from "./index.ts";
        const input = { id: 1n, parent: null };
        assert.equal(IdSchema.safeParse(null).success, false);
        assert.equal(ComposedSchema.parse(null), null);
        assert.equal(ComposedSchema.parse(1), 1n);
        assert.equal(RequiredIdSchema.safeParse(null).success, false);
        assert.equal(RowInputSchema.safeParse({ id: 1n }).success, false);
        assert.equal(RowInputSchema.safeParse({ ...input, created: null }).success, false);
        assert.deepEqual(RowSchema.parse({ ...input, created: null }), { ...input, created: null });
        const bodies = [];
        const { rows } = createClient({
          baseUrl: "https://example.test",
          fetch: async request => {
            bodies.push(await request.json());
            return Response.json(null);
          },
        });
        for (const body of [null, input]) {
          const reply = await rows.save({ body });
          assert.equal(reply.body.kind, "decoded");
          assert.equal(reply.body.data, null);
        }
        assert.deepEqual(bodies, [null, { id: 1, parent: null }]);
      `
    );

    expect(stdout).toBe("");
  });

  it("warns only where a Swagger text body can be null", async () => {
    const id = swaggerRef("Id");
    const maybe = { ...id, "x-nullable": true };

    const source = doc({
      swagger: "2.0",
      consumes: ["text/plain"],
      definitions: { Id: { type: "string" }, Maybe: maybe },
      paths: {
        "/plain": post(id),
        "/nullable": post(swaggerRef("Maybe")),
        "/composed": post({ allOf: [maybe] }),
        "/required": post({ allOf: [maybe, id] }),
        "/optional": post({ allOf: [id], "x-nullable": true }),
        "/free": post({}),
      },
    });

    const result = await pets({ source });
    const warnings = result.diagnostics.filter((d) => d.code === "INPUT_TEXT");
    expect(warnings.map((d) => d.source?.pointer)).toStrictEqual([
      "/paths/~1composed/post/parameters/0/schema",
      "/paths/~1nullable/post/parameters/0/schema",
      "/paths/~1optional/post/parameters/0/schema",
    ]);
  });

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
    "keeps target annotations and applies the %s rules to reference siblings",
    async (version) => {
      const ignoresSiblings = version === "2.0" || version === "3.0.4";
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
        expect.soft(contracts.includes(text), text).toBe(!ignoresSiblings);
      }

      const input = { code: 1, password: "secret" };
      const output = { id: 1, created: 2 };
      const withId = { ...input, id: 1 };
      const withCode = { ...output, code: 1 };
      const request = ignoresSiblings ? withId : input;
      const response = ignoresSiblings ? withCode : output;

      const { RowInputSchema, RowSchema } = await importSchemas(
        await writeClient(result)
      );

      assert.isDefined(RowInputSchema);
      assert.isDefined(RowSchema);
      expect(RowInputSchema.parse(request)).toStrictEqual(request);
      expect(RowSchema.parse(response)).toStrictEqual(response);

      expect
        .soft(RowInputSchema.safeParse({ ...request, created: 2 }).success)
        .toBe(false);

      expect
        .soft(RowSchema.safeParse({ ...response, password: "secret" }).success)
        .toBe(false);

      expect
        .soft(
          RowInputSchema.safeParse(ignoresSiblings ? input : withId).success
        )
        .toBe(false);

      expect
        .soft(RowSchema.safeParse(ignoresSiblings ? output : withCode).success)
        .toBe(false);

      await expect(
        consumerDiagnostics(
          result,
          `
            type Input = Assert<Equal<api.RowInput, {
              id${ignoresSiblings ? ": number" : "?: never"};
              code: number; password: string; created?: never;
            }>>;
            type Output = Assert<Equal<api.Row, {
              code${ignoresSiblings ? ": number" : "?: never"};
              id: number; created: number; password?: never;
            }>>;
          `
        )
      ).resolves.toStrictEqual([]);
    }
  );
});
