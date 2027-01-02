import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";
import * as z from "zod";
import type * as mini from "zod/mini";

import * as Sta from "../../../src/index.ts";
import { jsonDocument } from "../../../src/input/values.ts";
import type { Raw } from "../../../src/ir.ts";
import dialect31 from "../../../vendor/openapi/3.1-dialect.json" with { type: "json" };
import dialect32 from "../../../vendor/openapi/3.2-dialect.json" with { type: "json" };
import { consumerDiagnostics } from "../../consumer.ts";
import { listen } from "../../http.ts";
import { schemaVersions, success } from "../../support.ts";
import { temporaryClientDirectory } from "../../temporary.ts";
import { document, read } from "./helpers.ts";

const draft = "https://json-schema.org/draft/2020-12/schema";
const legacy = "http://json-schema.org/draft-07/schema#";
const base = "https://spec.openapis.org/oas/3.1/dialect/base";
const openapi = "3.2.1";
const text = { type: "string" };
const ignored = { mapping: { unknown: "unexpected.json" } };

const media = (schema: Raw) => ({
  content: { "application/json": { schema } },
});

const external = async (server: URL, $ref: string) =>
  await Sta.generate({
    source: {
      kind: "document",
      baseUri: server.href,
      value: {
        openapi,
        jsonSchemaDialect: draft,
        components: { schemas: { Alias: { $ref } } },
      },
    },
  });

const failure = (pointer: string, uri = "memory:/openapi") => ({
  ok: false,
  diagnostics: [
    { code: "SCHEMA_DIALECT", severity: "error", source: { uri, pointer } },
  ],
});

describe("Schema dialects", () => {
  it.each(schemaVersions)(
    "checks the effective default of each %s schema before following references",
    async (version) => {
      const requests: string[] = [];

      const server = await listen(({ pathname }) => {
        requests.push(pathname);

        return Response.json(text);
      });

      const custom = new URL("meta", server).href;

      const input = async (jsonSchemaDialect: string, schema: string) =>
        await Sta.generate({
          source: {
            kind: "document",
            baseUri: server.href,
            value: {
              openapi: version,
              jsonSchemaDialect,
              components: {
                schemas: {
                  Override: { $schema: schema, $ref: "unexpected.json" },
                  Inherited: true,
                },
              },
            },
          },
        });

      await expect(input(custom, draft)).resolves.toMatchObject(
        failure("/jsonSchemaDialect", server.href)
      );
      await expect(input(draft, custom)).resolves.toMatchObject(
        failure("/components/schemas/Override/$schema", server.href)
      );
      expect(requests).toStrictEqual([]);
    }
  );

  it.each([base, dialect31.$id, dialect32.$id, draft])(
    "honours an explicit %s over an unused document default",
    async ($schema) => {
      const schemas = { Value: { ...text, $schema } };

      const result = await Sta.generate(
        document({
          openapi,
          jsonSchemaDialect: legacy,
          components: { schemas },
        })
      );

      expect(result.ok).toBeTruthy();
    }
  );

  it.each([
    "http://json-schema.org/draft-04/schema#",
    legacy,
    "https://spec.openapis.org/oas/3.2/dialect/2099-12-30",
    "https://spec.openapis.org/oas/3.2/dialect/base",
    "relative",
    7,
    null,
  ])(
    "rejects unsupported or malformed $schema %s at the nested resource",
    async ($schema) => {
      const child = { $id: "other", $schema };
      const schemas = { Model: { $defs: { Child: child } } };
      await expect(
        Sta.generate(document({ openapi, components: { schemas } }))
      ).resolves.toMatchObject(
        failure("/components/schemas/Model/$defs/Child/$schema")
      );
    }
  );

  it("requires a resource boundary even for a supported nested declaration", async () => {
    const schemas = { Model: { properties: { field: { $schema: draft } } } };
    await expect(
      Sta.generate(document({ openapi, components: { schemas } }))
    ).resolves.toMatchObject(
      failure("/components/schemas/Model/properties/field/$schema")
    );
  });

  it("inherits the enclosing dialect across $id, preserving literal properties and user data", async () => {
    const data = { $schema: legacy, jsonSchemaDialect: legacy };

    const model = {
      $schema: draft,
      type: "object",
      discriminator: ignored,
      properties: {
        discriminator: { $id: "child", ...text, discriminator: ignored },
        annotation: { const: data, default: data, examples: [data] },
      },
      required: ["discriminator", "annotation"],
    };

    const schemas = {
      Model: model,
      Label: { $ref: "#/components/schemas/Model/properties/discriminator" },
    };

    const components = { schemas, examples: { Sample: { value: data } } };
    const requests: string[] = [];

    const server = await listen(({ pathname }) => {
      requests.push(pathname);

      return Response.json(text);
    });

    const result = await Sta.generate({
      validation: "zod",
      source: {
        kind: "document",
        baseUri: server.href,
        value: { openapi, components, "x-data": data },
      },
    });

    expect(requests).toStrictEqual([]);
    expect(model.discriminator).toBe(ignored);
    const output = success(result);
    await expect(
      consumerDiagnostics(
        output,
        `
        type Label = Assert<Equal<api.Label, string>>;
        type Property = Assert<Equal<api.Model["discriminator"], string>>;
    `
      )
    ).resolves.toStrictEqual([]);

    const directory = await temporaryClientDirectory();
    await Sta.write(output, { directory });

    const { ModelSchema } = await vi.importActual<{
      ModelSchema: mini.ZodMiniType;
    }>(pathToFileURL(join(directory, "index.ts")).href);

    const valid = { discriminator: "name", annotation: data };

    const values = [
      valid,
      { ...valid, discriminator: 1 },
      { ...valid, annotation: {} },
    ];

    expect(
      values.map((value) => ModelSchema.safeParse(value).success)
    ).toStrictEqual([true, false, false]);
  });

  it.each([base, dialect31.$id])(
    "does not follow defaultMapping under %s in a 3.2 document",
    async ($schema) => {
      const requests: string[] = [];

      const origin = await listen(({ pathname }) => {
        requests.push(pathname);

        return Response.json(text);
      });

      const discriminator = {
        propertyName: "kind",
        defaultMapping: "unexpected.json",
      };

      const components = {
        schemas: {
          Inherited: { type: "object", discriminator },
          Explicit: {
            $schema,
            properties: { child: { $id: "child", discriminator } },
          },
        },
      };

      const value = { openapi, jsonSchemaDialect: $schema, components };

      const result = await Sta.generate({
        source: { kind: "document", baseUri: origin.href, value },
      });

      expect(requests).toStrictEqual([]);
      expect(result).toMatchObject({ ok: true, diagnostics: [] });
    }
  );

  it("follows an embedded 3.2 defaultMapping even inside a 3.1 document", async () => {
    const field = {
      $id: "child",
      $schema: dialect32.$id,
      discriminator: { propertyName: "kind", defaultMapping: "Missing" },
    };

    const schemas = { Root: { properties: { child: field } } };

    const value = {
      openapi: "3.1.2",
      jsonSchemaDialect: draft,
      components: { schemas },
    };

    await expect(Sta.generate(document(value))).resolves.toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: "REF_NOT_FOUND",
          source: {
            pointer:
              "/components/schemas/Root/properties/child/discriminator/defaultMapping",
          },
        },
      ],
    });
  });

  it.each([
    ["3.1.2", dialect32.$id, ["get"]],
    ["3.2.1", dialect31.$id, ["get", "query"]],
  ] as const)(
    "keeps operation selection with the %s document",
    async (version, jsonSchemaDialect, expected) => {
      const paths = { "/": { get: {}, query: {} } };
      const components = { schemas: { Name: text } };
      const value = { openapi: version, jsonSchemaDialect, components, paths };
      const { operations } = await read(document(value));
      expect(operations.map(({ method }) => method)).toStrictEqual(expected);
    }
  );

  it("applies an embedded resource override without changing its siblings", async () => {
    const field = { type: "object", discriminator: {} };

    const properties = {
      first: field,
      other: { ...field, $id: "other", $schema: dialect32.$id },
    };

    const schemas = { Model: { type: "object", properties } };

    await expect(
      Sta.generate(
        document({
          openapi,
          jsonSchemaDialect: draft,
          components: { schemas },
        })
      )
    ).resolves.toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: "INPUT_DISCRIMINATOR",
          source: {
            pointer:
              "/components/schemas/Model/properties/other/discriminator/propertyName",
          },
        },
      ],
    });
  });

  it("applies defaults at inline request and response schemas", async () => {
    const post = {
      requestBody: media({ ...text, $schema: draft }),
      responses: { "200": { description: "Done", ...media(text) } },
    };

    await expect(
      Sta.generate(
        document({
          openapi,
          jsonSchemaDialect: legacy,
          paths: { "/jobs": { post } },
        })
      )
    ).resolves.toMatchObject(failure("/jsonSchemaDialect"));
  });

  it("uses the referenced document's default and locates external declarations", async () => {
    const requests: string[] = [];

    const server = await listen(({ pathname, origin }) => {
      requests.push(pathname);
      const custom = new URL("meta", origin).href;

      if (pathname === "/api") {
        return Response.json({
          openapi,
          jsonSchemaDialect: custom,
          components: { schemas: { A: text } },
        });
      }

      return Response.json({ $schema: custom, $ref: "unexpected.json" });
    });

    await expect(
      external(server, "api#/components/schemas/A")
    ).resolves.toMatchObject(
      failure("/jsonSchemaDialect", new URL("api", server).href)
    );
    await expect(external(server, "schema")).resolves.toMatchObject(
      failure("/$schema", new URL("schema", server).href)
    );
    expect(requests).toStrictEqual(["/api", "/schema"]);
  });

  it("defaults standalone schemas to OpenAPI independently of the caller", async () => {
    const server = await listen(() =>
      Response.json({ type: "object", discriminator: {} })
    );

    await expect(external(server, "schema")).resolves.toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: "INPUT_DISCRIMINATOR",
          source: {
            uri: new URL("schema", server).href,
            pointer: "/discriminator/propertyName",
          },
        },
      ],
    });
  });

  it("does not apply modern schema declarations to Swagger or OpenAPI 3.0", async () => {
    const schemas = { Model: { ...text, $schema: legacy } };
    const jsonSchemaDialect = legacy;

    for (const value of [
      { swagger: "2.0", jsonSchemaDialect, definitions: schemas },
      { openapi: "3.0.4", jsonSchemaDialect, components: { schemas } },
    ]) {
      const result = await Sta.generate(document(value));
      expect(result.ok).toBeTruthy();
    }
  });
});

describe("Custom vocabularies", async () => {
  const path = "vendor/json-schema-test-suite/validation/tests/vocabulary.json";

  const group = z.object({
    compatibility: z.string(),
    description: z.string(),
    schema: jsonDocument,
  });

  const suite = z.object({ tests: z.array(group) });
  const { tests } = suite.parse(JSON.parse(await readFile(path, "utf-8")));
  const groups = tests.filter(({ compatibility }) => compatibility === "=2020");

  if (groups.length !== 3) {
    throw new Error("Expected three Draft 2020-12 vocabulary groups.");
  }

  it.each(groups)("declines $description", async ({ schema }) => {
    const components = { schemas: { Model: schema } };
    await expect(
      Sta.generate(document({ openapi, components }))
    ).resolves.toMatchObject(failure("/components/schemas/Model/$schema"));
  });
});
