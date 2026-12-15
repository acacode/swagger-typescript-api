import { assert, describe, expect, it } from "vitest";

import { generateApi } from "../../../src/index.ts";
import type { JsonValue } from "../../../src/ir.ts";
import openapi31 from "../../../vendor/openapi/3.1.json" with { type: "json" };
import openapi32 from "../../../vendor/openapi/3.2.json" with { type: "json" };
import { consumerDiagnostics } from "../../consumer.ts";
import { listen } from "../../http.ts";
import { success } from "../../support.ts";
import { document, read } from "./helpers.ts";

const openapi = "3.2.1";
const missing = { $ref: "#/missing" };
const media = "#/components/mediaTypes/Name";

const events = (content: JsonValue) =>
  document({
    openapi,
    components: { responses: { Events: { content } } },
  });

describe("OpenAPI 3.2 document positions", () => {
  it.each([
    ["3.1.2", openapi31],
    ["3.2.1", openapi32],
  ] as const)(
    "matches the published operation and media rules for %s",
    async (version, schema) => {
      const { $defs: defs } = schema;
      const { graph } = await read(document({ openapi: version }));
      const { dialect } = graph;
      const path = defs["path-item"].properties;

      const methods = Object.entries(path).flatMap(([name, rule]) =>
        "$ref" in rule && rule.$ref === "#/$defs/operation" ? [name] : []
      );

      expect(dialect).toMatchObject({
        methods,
        parameterLocations: defs.parameter.properties.in.enum,
        sections: Object.keys(defs.components.properties).filter(
          (key) => key !== "examples"
        ),
      });
      expect(dialect.additionalOperations?.reserved).toStrictEqual(
        "additionalOperations" in path
          ? path.additionalOperations.propertyNames.not.enum
          : undefined
      );
      expect(Object.keys(defs.responses.patternProperties)).toStrictEqual([
        dialect.statusPattern,
      ]);
      expect(Object.keys(dialect.encoding.properties)).toStrictEqual(
        Object.keys(defs.encoding.properties)
      );
    }
  );

  it("uses one profile for all patch releases of a minor version", async () => {
    const current = await read(document({ openapi }));
    const previous = await read(document({ openapi: "3.2.0" }));
    const { dialect } = current.graph;
    const serialised = JSON.stringify(dialect);
    expect(previous.graph.dialect).toBe(dialect);
    expect(Object.isFrozen(dialect)).toBeTruthy();
    expect(Object.isFrozen(dialect.encoding.properties)).toBeTruthy();
    expect(JSON.parse(serialised)).toStrictEqual(dialect);
    expect(dialect.parameterStyles["cookie"]).toStrictEqual(["form", "cookie"]);
  });

  it("uses chained Media Type references in parameters, requests and responses", async () => {
    const content = {
      "application/json": { $ref: "#/components/mediaTypes/Alias" },
    };

    const post = {
      operationId: "save",
      parameters: [{ in: "query", name: "name", content, required: true }],
      requestBody: { required: true, content },
      responses: { 200: { description: "OK", content } },
    };

    const components = {
      mediaTypes: {
        Name: {
          schema: { type: "string" },
          example: missing,
          examples: { x: { value: missing } },
        },
        Alias: { $ref: media },
      },
    };

    const result = success(
      await generateApi(
        document({ openapi, components, paths: { "/save": { post } } })
      )
    );

    await expect(
      consumerDiagnostics(
        result,
        `
      type Body = Assert<Equal<api.SaveInput["body"], string>>;
      type Query = Assert<Equal<api.SaveInput["query"]["name"], string>>;
      declare const result: api.SaveResult;
      if (result.match === "200" && result.body.kind === "decoded") {
        type Reply = Assert<Equal<typeof result.body.data, string>>;
      }
    `
      )
    ).resolves.toStrictEqual([]);
  });

  it("leaves example data, extensions and media reference siblings inert", async () => {
    const requests: string[] = [];

    const origin = await listen((url) => {
      requests.push(url.pathname);

      return Response.json({ type: "number" });
    });

    const trap = {
      schema: { $ref: "./schema" },
      itemSchema: null,
      encoding: {},
      prefixEncoding: [],
    };

    const mediaTypes = {
      Name: {
        schema: { default: trap, example: trap },
        examples: {
          value: { dataValue: trap },
          text: { serializedValue: JSON.stringify(trap) },
          remote: { externalValue: new URL("/example", origin).href },
        },
        "x-test": trap,
      },
      Other: { example: trap },
    };

    const content = { "application/json": { $ref: media, ...trap } };

    const post = {
      requestBody: { content },
      responses: { 204: { description: "Done" } },
    };

    const value = {
      openapi,
      components: { mediaTypes },
      paths: { "/save": { post } },
    };

    const result = await generateApi({
      source: { kind: "document", value, baseUri: origin.href },
    });

    expect(result).toMatchObject({ ok: true, diagnostics: [] });
    expect(requests).toStrictEqual([]);
  });

  it("checks content maps and schema positions before reading references", async () => {
    const pointer = "/components/responses/Events/content";
    await expect(read(events([]))).rejects.toMatchObject({
      code: "INPUT_SHAPE",
      source: { pointer },
    });
    await expect(
      read(
        events({
          "application/jsonl": { itemSchema: { items: [missing] } },
        })
      )
    ).rejects.toMatchObject({
      code: "SCHEMA_INVALID",
      source: { pointer: `${pointer}/application~1jsonl/itemSchema/items` },
    });
  });

  it("rejects Media Type cycles but leaves pre-3.2 content references alone", async () => {
    const mediaTypes = { Name: { $ref: media } };
    const content = { "application/json": { $ref: media } };
    const requestBodies = { Create: { content } };
    const components = { mediaTypes, requestBodies };

    await expect(read(document({ openapi, components }))).rejects.toMatchObject(
      {
        code: "REF_CYCLE",
        source: { pointer: "/components/mediaTypes/Name" },
      }
    );
    await expect(
      read(document({ openapi: "3.1.2", components }))
    ).resolves.toMatchObject({ diagnostics: [] });
  });

  it("follows references in new operation and discriminator positions only in 3.2", async () => {
    const op = { parameters: [missing] };

    const schemas = {
      A: { discriminator: { propertyName: "type", defaultMapping: "Absent" } },
    };

    const cases = [
      {
        value: { paths: { "/": { query: op } } },
        pointer: "/paths/~1/query/parameters/0/$ref",
      },
      {
        value: { paths: { "/": { additionalOperations: { SEARCH: op } } } },
        pointer: "/paths/~1/additionalOperations/SEARCH/parameters/0/$ref",
      },
      {
        value: { components: { schemas } },
        pointer: "/components/schemas/A/discriminator/defaultMapping",
      },
      {
        value: { components: { mediaTypes: { M: missing } } },
        pointer: "/components/mediaTypes/M/$ref",
      },
    ];

    for (const { value, pointer } of cases) {
      await expect(read(document({ openapi, ...value }))).rejects.toMatchObject(
        {
          code: "REF_NOT_FOUND",
          source: { pointer },
        }
      );
      await expect(
        read(document({ openapi: "3.1.2", $self: false, ...value }))
      ).resolves.toMatchObject({
        diagnostics: [],
        operations: [],
      });
    }
  });
});

describe("OpenAPI document identity", () => {
  it("resolves logical and physical aliases while preserving the retrieval base for API servers", async () => {
    const requested: string[] = [];

    const origin = await listen((url) => {
      requested.push(url.pathname);

      if (url.pathname === "/actual/root") {
        return Response.json({
          openapi,
          $self: "../logical/api",
          paths: { "/": { $ref: "shared#/components/pathItems/Remote" } },
        });
      }

      if (url.pathname === "/logical/shared") {
        const content = { "application/json": { $ref: `media${media}` } };

        const get = {
          servers: [{ url: "./service" }],
          responses: { 200: { description: "OK", content } },
        };

        return Response.json({
          openapi,
          $self: "/public/description",
          components: { pathItems: { Remote: { get } } },
        });
      }

      if (url.pathname === "/public/media") {
        return Response.json({
          openapi,
          $self: "/published/types",
          components: {
            mediaTypes: {
              Name: { $ref: "types#/components/mediaTypes/Actual" },
              Actual: { schema: { $ref: "models/name" } },
            },
            schemas: {
              Name: {
                $id: "models/name",
                $ref: "../types#/components/schemas/Text",
              },
              Text: { type: "string" },
            },
          },
        });
      }

      return new Response(null, { status: 404 });
    });

    const { graph, operations } = await read({
      source: { kind: "url", url: new URL("/actual/root", origin).href },
    });

    const [operation] = operations;
    expect(operation?.server).toBe(new URL("/logical/service", origin).href);
    expect(requested).toStrictEqual([
      "/actual/root",
      "/logical/shared",
      "/public/media",
    ]);
    const schema = operation?.responses[0]?.content[0]?.schema;
    assert.isDefined(schema);
    expect(schema.location).toStrictEqual({
      uri: new URL("/public/media", origin).href,
      pointer: "/components/mediaTypes/Actual/schema",
    });
    const name = graph.resolve(schema, "models/name");
    expect(
      graph.resolve(name, "../types#/components/schemas/Text").value
    ).toStrictEqual({ type: "string" });
  });

  it("keeps fragment-only and absolute aliases local, with nested dynamic anchors scoped by $id", async () => {
    const baseUri = "https://retrieval.example/root";
    const $self = "https://logical.example/spec";
    const pointer = "#/components/schemas/Text";

    const schemas = {
      Text: { type: "string" },
      Logical: { $ref: $self + pointer },
      Physical: { $ref: baseUri + pointer },
      Local: { $ref: pointer },
      Embedded: {
        $id: "entry",
        $defs: { Name: { $dynamicAnchor: "name", type: "number" } },
        $dynamicRef: "#name",
      },
      Alias: { $ref: "https://logical.example/entry" },
    };

    const value = { openapi, $self, components: { schemas } };

    const result = success(
      await generateApi({
        source: { kind: "document", value, baseUri },
        references: "document",
      })
    );

    await expect(
      consumerDiagnostics(
        result,
        `
      type Logical = Assert<Equal<api.Logical, string>>;
      type Physical = Assert<Equal<api.Physical, string>>;
      type Local = Assert<Equal<api.Local, string>>;
      type Embedded = Assert<Equal<api.Alias, number>>;
    `
      )
    ).resolves.toStrictEqual([]);
  });

  it("rejects collisions between $self and a second document or embedded schema", async () => {
    const first = "https://logical.example/spec";
    const origin = await listen(() => Response.json({ openapi, $self: first }));
    const baseUri = new URL("/first", origin).href;
    const second = new URL("/second", origin).href;

    for (const [schema, uri, pointer] of [
      [{ $ref: second }, second, "/$self"],
      [{ $id: first }, baseUri, "/components/schemas/Other/$id"],
      [{ $id: baseUri }, baseUri, "/components/schemas/Other/$id"],
    ] as const) {
      const value = {
        openapi,
        $self: first,
        components: { schemas: { Other: schema } },
      };

      await expect(
        read({ source: { kind: "document", baseUri, value } })
      ).rejects.toMatchObject({
        code: "REF_AMBIGUOUS",
        source: { uri, pointer },
      });
    }
  });

  it("reserves retrieval aliases across redirects", async () => {
    const origin = await listen((url) => {
      if (url.pathname === "/entry") {
        return Response.redirect(new URL("/spec/root", url).href);
      }

      const components = { schemas: { Copy: { $id: "/entry" } } };

      return Response.json({ openapi, $self: "canonical", components });
    });

    const source = {
      kind: "url",
      url: new URL("/entry", origin).href,
    } as const;

    await expect(read({ source })).rejects.toMatchObject({
      code: "REF_AMBIGUOUS",
      source: {
        uri: new URL("/spec/root", origin).href,
        pointer: "/components/schemas/Copy/$id",
      },
    });
  });

  it("validates identity at its physical source and never expands access to its origin", async () => {
    const uri = "https://example.com/physical";
    const source = { kind: "document", baseUri: uri } as const;

    for (const $self of [
      false,
      "bad%zz",
      "spec#one#two",
      "http:invalid",
      "https://u:p@example.net/",
    ]) {
      await expect(
        read({ source: { ...source, value: { openapi, $self } } })
      ).rejects.toMatchObject({
        code: "REF_INVALID",
        source: { uri, pointer: "/$self" },
      });
    }

    const components = { requestBodies: { Upload: { $ref: "upload" } } };

    for (const $self of ["https://other.example/spec", "file:///tmp/spec"]) {
      const value = { openapi, $self, components };
      await expect(
        read({ source: { ...source, value } })
      ).rejects.toMatchObject({
        code: "REF_DENIED",
        source: { uri, pointer: "/components/requestBodies/Upload/$ref" },
      });
    }
  });
});
