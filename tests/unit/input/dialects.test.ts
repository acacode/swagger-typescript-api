import { describe, expect, it } from "vitest";
import * as z from "zod";

import { generateApi } from "../../../src/index.ts";
import openapi31 from "../../../vendor/openapi/3.1.json" with { type: "json" };
import { document, read } from "./helpers.ts";

describe("Swagger and OpenAPI dialects", () => {
  it("requires distinct server variables for OpenAPI 3.2", async () => {
    const paths = { "/items": { get: {} } };
    const variables = { region: { default: "eu" }, 版: { default: "v1" } };
    const servers = [{ url: "https://{region}.example/{region}", variables }];

    const previous = await read(document({ openapi: "3.1.2", paths, servers }));
    expect(previous.operations[0]?.server).toBe("https://eu.example/eu");

    for (const url of [
      "https://{region}.example/{region}",
      "https://api.example/{版}/{版}",
    ]) {
      const source = document({
        openapi: "3.2.1",
        paths,
        servers: [{ url, variables }],
      });

      await expect(generateApi(source)).resolves.toMatchObject({
        ok: false,
        diagnostics: [
          { code: "INPUT_SERVER", source: { pointer: "/servers/0/url" } },
        ],
      });
    }

    const resolved = await read(
      document({
        openapi: "3.2.1",
        paths,
        servers: [{ url: "https://{region}.example/{版}", variables }],
      })
    );

    expect(resolved.operations[0]?.server).toBe("https://eu.example/v1");
  });

  it("rejects repeated 3.2 path expressions in source and transformed paths", async () => {
    const parameters = [
      { in: "path", name: "id", required: true, schema: { type: "string" } },
    ];

    const item = { get: { parameters } };
    const path = "/items/{id}/copy-{id}";
    const source = document({ openapi: "3.2.1", paths: { [path]: item } });
    await expect(generateApi(source)).resolves.toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: "INPUT_PARAMETER",
          source: { pointer: "/paths/~1items~1{id}~1copy-{id}/get" },
        },
      ],
    });

    const original = document({
      openapi: "3.2.1",
      paths: { "/items/{id}": item },
    });

    await expect(
      generateApi({
        ...original,
        plugins: [
          {
            apiVersion: 1,
            name: "duplicate",
            transformOperation: () => ({ path }),
          },
        ],
      })
    ).resolves.toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: "PLUGIN_ERROR",
          source: { pointer: "/paths/~1items~1{id}/get" },
        },
      ],
    });
  });

  it.each([{ names: [] }, { names: ["other"] }, { names: ["id", "extra"] }])(
    "checks path bindings after merging parameters %j",
    async ({ names }) => {
      const parameters = names.map((name) => ({
        in: "path",
        name,
        required: true,
        schema: { type: "string" },
      }));

      const { source } = document({
        openapi: "3.2.1",
        paths: { "/items/{id}": { parameters, get: {} } },
      });

      for (const plugins of [
        [],
        [
          {
            apiVersion: 1 as const,
            name: "observe",
            transformOperation: () => ({}),
          },
        ],
      ]) {
        await expect(generateApi({ source, plugins })).resolves.toMatchObject({
          ok: false,
          diagnostics: [
            {
              code: "INPUT_PARAMETER",
              source: { pointer: "/paths/~1items~1{id}/get" },
            },
          ],
        });
      }
    }
  );

  it.each([
    { content: {} },
    { content: { "application/json": {}, "text/plain": {} } },
    { content: { "application/json": {} }, schema: { type: "string" } },
  ])("rejects ambiguous parameter content %j", async (value) => {
    const parameters = [{ in: "query", name: "q", ...value }];

    const result = await generateApi({
      source: {
        kind: "document",
        value: {
          openapi: "3.1.0",
          paths: { "/items": { get: { parameters } } },
        },
      },
    });

    expect(result).toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: "INPUT_PARAMETER",
          source: { pointer: "/paths/~1items/get/parameters/0" },
        },
      ],
    });
  });

  it.each([
    "text/plain, application/json",
    "application/json, text/plain",
    "text/plain; charset=utf-8, application/json",
    "application/json, text/plain, application/problem+json",
    "image/png,, image/jpeg",
    ",image/png",
    "text/plain,\r\ntext/markdown",
    "image/png, image/jpeg\n",
    "application/*",
    "invalid",
  ])(
    "rejects a URL-encoded field with content type %s",
    async (contentType) => {
      const schema = {
        type: "object",
        properties: { value: { type: "string" } },
      };

      const encoding = { value: { contentType } };

      const content = {
        "application/x-www-form-urlencoded": { schema, encoding },
      };

      const source = {
        openapi: "3.1.0",
        paths: { "/items": { post: { requestBody: { content } } } },
      };

      await expect(read(document(source))).rejects.toMatchObject({
        code: "INPUT_BODY",
        source: {
          pointer:
            "/paths/~1items/post/requestBody/content/application~1x-www-form-urlencoded/encoding/value/contentType",
        },
      });
    }
  );

  it("reads Swagger bodies, form fields and operation media overrides without changing source schemas", async () => {
    const value = {
      swagger: "2.0",
      host: "api.example.org",
      basePath: "/v2/",
      schemes: ["https", "http"],
      consumes: ["application/json"],
      produces: ["application/json"],
      definitions: {
        Payload: { type: "object", properties: { name: { type: "string" } } },
      },
      parameters: {
        Request: {
          name: "input",
          in: "body",
          required: false,
          schema: { $ref: "#/definitions/Payload" },
        },
        File: {
          name: "attachment",
          in: "formData",
          required: true,
          type: "file",
        },
      },
      responses: {
        Shared: {
          description: "done",
          schema: { $ref: "#/definitions/Payload" },
        },
      },
      paths: {
        "/v2/report": {
          get: {
            produces: ["application/pdf"],
            responses: { 200: { $ref: "#/responses/Shared" } },
          },
          post: {
            parameters: [{ $ref: "#/parameters/Request" }],
            responses: { 201: { $ref: "#/responses/Shared" } },
          },
        },
        "/upload": {
          post: {
            consumes: ["multipart/form-data"],
            parameters: [
              { $ref: "#/parameters/File" },
              { in: "formData", name: "description", type: "string" },
              {
                in: "query",
                name: "labels",
                type: "array",
                items: { type: "string" },
                collectionFormat: "multi",
              },
            ],
            responses: { 204: { description: "Uploaded" } },
          },
        },
      },
    };

    const original = structuredClone(value);
    const { operations } = await read(document(value));
    const [pdf, json, upload] = operations;
    expect(pdf).toMatchObject({
      path: "/v2/report",
      server: "https://api.example.org/v2",
      responses: [{ content: [{ type: "application/pdf", binary: true }] }],
    });
    expect(json?.responses[0]?.content[0]?.binary).toBeUndefined();
    expect(json).toMatchObject({
      body: {
        required: false,
        content: [
          {
            type: "application/json",
            schema: { location: { pointer: "/parameters/Request/schema" } },
          },
        ],
      },
      responses: [{ content: [{ type: "application/json" }] }],
    });
    expect(upload).toMatchObject({
      parameters: [
        {
          in: "query",
          name: "labels",
          explode: true,
          style: "form",
          schema: { value: { type: "array" } },
        },
      ],
      body: {
        required: true,
        content: [
          {
            type: "multipart/form-data",
            schema: {
              value: {
                type: "object",
                required: ["attachment"],
                properties: {
                  attachment: { type: "string", format: "binary" },
                  description: { type: "string" },
                },
              },
            },
          },
        ],
      },
      responses: [{ content: [] }],
    });
    expect(value).toStrictEqual(original);
  });

  it("appends Swagger paths verbatim when the host is absent", async () => {
    const paths = {
      "/api/one": { get: {} },
      "/one": { get: {} },
      "/api": { get: {} },
    };

    const { operations } = await read(
      document({ swagger: "2.0", basePath: "/api", paths })
    );

    expect(operations.map((operation) => operation.path)).toStrictEqual([
      "/api/api/one",
      "/api/one",
      "/api/api",
    ]);
    expect(operations[0]?.server).toBeUndefined();
  });

  it("warns about missing leading slashes without turning extensions into routes", async () => {
    const paths = {
      "api/v1/pet": {
        get: { operationId: "find" },
        post: { operationId: "save" },
      },
      "x-route": { get: { operationId: "ignore" } },
    };

    const { operations, diagnostics } = await read(
      document({ swagger: "2.0", basePath: "/v2/", paths })
    );

    expect(
      operations.map(({ path, operationId }) => [path, operationId])
    ).toStrictEqual([
      ["/v2/api/v1/pet", "find"],
      ["/v2/api/v1/pet", "save"],
    ]);
    expect(diagnostics).toMatchObject([
      {
        code: "INPUT_LEGACY",
        severity: "warning",
        source: { pointer: "/paths/api~1v1~1pet" },
      },
    ]);
  });

  it("checks parameter locations against the published Parameter Object", async () => {
    const rule = openapi31.$defs.parameter.properties.in;
    const location = z.fromJSONSchema(rule);

    for (const key of [...rule.enum, "body", "formData", "headers", ""]) {
      const path = key === "path" ? "/{key}" : "/";

      const parameter = {
        name: "key",
        in: key,
        required: true,
        schema: { type: "string" },
      };

      const get = {
        parameters: [parameter],
        responses: { 200: { description: "OK" } },
      };

      const result = await generateApi(
        document({ openapi: "3.1.0", paths: { [path]: { get } } })
      );

      const errors = result.diagnostics.filter(
        (issue) => issue.severity === "error"
      );

      const expected = location.safeParse(key).success
        ? []
        : ["INPUT_PARAMETER"];

      expect(errors.map((issue) => issue.code)).toStrictEqual(expected);
    }
  });

  it.each(["099", "600", "2X1", "2000", "2xx-error", "2xx", "4Xx", "DEFAULT"])(
    "rejects invalid response key %s",
    async (key) => {
      const get = { responses: { [key]: { description: "Invalid" } } };

      await expect(
        read(document({ openapi: "3.1.0", paths: { "/": { get } } }))
      ).rejects.toMatchObject({ code: "INPUT_STATUS" });
    }
  );

  it("recognises TRACE in OpenAPI and warns when it occurs in Swagger", async () => {
    const paths = {
      "/check": { trace: { responses: { 204: { description: "OK" } } } },
    };

    for (const openapi of ["3.0.3", "3.1.1"]) {
      const { operations, diagnostics } = await read(
        document({ openapi, paths })
      );

      expect(operations.map((op) => op.method)).toStrictEqual(["trace"]);
      expect(diagnostics).toStrictEqual([]);
    }

    const { operations, diagnostics } = await read(
      document({ swagger: "2.0", paths })
    );

    expect(operations.map((op) => op.method)).toStrictEqual(["trace"]);
    expect(diagnostics).toMatchObject([
      {
        code: "INPUT_LEGACY",
        severity: "warning",
        source: { pointer: "/paths/~1check/trace" },
      },
    ]);
  });

  it("uses path and operation metadata, preserving parameter styles and the exact security alternatives", async () => {
    const security = [{ Token: ["read"], Key: [] }, {}];

    const value = {
      security,
      openapi: "3.1.0",
      servers: [{ url: "https://root.example.org/api" }],
      components: {
        parameters: {
          Query: { name: "id", in: "query", schema: { type: "integer" } },
        },
        requestBodies: {
          Input: {
            required: false,
            content: {
              "application/json": { schema: false },
              "text/plain": { schema: { type: "string" } },
            },
          },
        },
        responses: {
          Payload: {
            description: "Original",
            content: {
              "application/pdf": {
                schema: { type: "string", format: "binary" },
              },
            },
            links: { next: { operationId: "next" } },
          },
        },
      },
      paths: {
        "/users/{id}": {
          servers: [{ url: "https://path.example.org/v1" }],
          parameters: [
            {
              name: "id",
              in: "path",
              required: true,
              schema: { type: "integer" },
            },
            { $ref: "#/components/parameters/Query" },
          ],
          get: {
            parameters: [
              {
                name: "id",
                in: "query",
                style: "pipeDelimited",
                explode: false,
                allowReserved: true,
                schema: { type: "array", items: { type: "string" } },
              },
              { name: "Session", in: "cookie", schema: { type: "string" } },
            ],
            responses: {
              "2XX": {
                $ref: "#/components/responses/Payload",
                description: "Override",
              },
              default: {
                content: { "application/problem+json": { schema: true } },
              },
            },
          },
          post: {
            security: [],
            servers: [
              {
                url: "https://{region}.example.org/{version}",
                variables: {
                  region: { default: "eu" },
                  version: { default: "v2" },
                },
              },
            ],
            requestBody: { $ref: "#/components/requestBodies/Input" },
            responses: { 201: { description: "Created" } },
          },
        },
        "/other": { get: {} },
      },
    };

    const { operations } = await read(document(value));
    const [get, post, other] = operations;
    expect(get).toMatchObject({
      server: "https://path.example.org/v1",
      parameters: [
        { name: "id", in: "path", required: true },
        {
          name: "id",
          in: "query",
          style: "pipeDelimited",
          explode: false,
          allowReserved: true,
          schema: {
            location: {
              pointer: "/paths/~1users~1{id}/get/parameters/0/schema",
            },
          },
        },
        { name: "Session", in: "cookie" },
      ],
      responses: [
        {
          status: "2XX",
          description: "Override",
          links: ["next"],
          content: [{ type: "application/pdf", binary: true }],
        },
        {
          status: "default",
          content: [
            { type: "application/problem+json", schema: { value: true } },
          ],
        },
      ],
    });
    expect(get?.security).toStrictEqual(security);
    expect(post?.security).toStrictEqual([]);
    expect(post).toMatchObject({
      server: "https://eu.example.org/v2",
      body: {
        required: false,
        content: [
          { type: "application/json", schema: { value: false } },
          { type: "text/plain", schema: { value: { type: "string" } } },
        ],
      },
    });
    expect(other?.server).toBe("https://root.example.org/api");
  });

  it("rejects invalid security requirements rather than dropping them", async () => {
    const source = {
      openapi: "3.0.0",
      security: [{ Token: "write" }],
      paths: { "/private": { get: {} } },
    };

    await expect(read(document(source))).rejects.toMatchObject({
      code: "INPUT_SECURITY",
      source: { uri: "memory:/openapi", pointer: "/security" },
    });
  });

  it("rejects a Swagger operation containing both body and form fields", async () => {
    const parameters = [
      { name: "json", in: "body", schema: { type: "object" } },
      { name: "file", in: "formData", type: "file" },
    ];

    await expect(
      read(
        document({
          swagger: "2.0",
          paths: { "/bad": { post: { parameters } } },
        })
      )
    ).rejects.toMatchObject({ code: "INPUT_BODY" });
  });

  it("keeps colon actions literal and recognises legacy parameters only at the start of a segment", async () => {
    const paths = {
      "/v1/items:search/:search/:itemId:archive": {
        get: {
          parameters: [
            {
              name: "itemId",
              in: "path",
              required: true,
              schema: { type: "integer" },
            },
          ],
        },
      },
      "/users/:id:/items:search": { post: {} },
    };

    const { operations, diagnostics } = await read(
      document({ openapi: "3.0.3", paths })
    );

    expect(operations[0]?.path).toBe(
      "/v1/items:search/{search}/{itemId}:archive"
    );
    expect(operations[0]?.parameters).toMatchObject([
      { name: "itemId", schema: { value: { type: "integer" } } },
      { name: "search", schema: { value: { type: "string" } } },
    ]);
    expect(operations[1]?.path).toBe("/users/{id}/items:search");
    expect(diagnostics.map((issue) => issue.code)).toStrictEqual([
      "INPUT_IMPLICIT_PATH",
      "INPUT_IMPLICIT_PATH",
    ]);
  });

  it("keeps unambiguous legacy media and rejects conflicting dialects", async () => {
    const schema = { type: "string" };
    const content = { "application/json": { schema } };
    const post = { requestBody: { content }, responses: { 200: { content } } };
    const source = { swagger: "2.0", paths: { "/legacy": { post } } };
    const { operations, diagnostics } = await read(document(source));
    expect(operations[0]?.body?.content[0]?.schema?.value).toStrictEqual(
      schema
    );
    expect(
      operations[0]?.responses[0]?.content[0]?.schema?.value
    ).toStrictEqual(schema);
    expect(diagnostics.map((issue) => issue.code)).toStrictEqual([
      "INPUT_LEGACY",
      "INPUT_LEGACY",
    ]);
    const parameters = [{ name: "body", in: "body", schema }];
    await expect(
      read(
        document({
          swagger: "2.0",
          paths: { "/bad": { post: { ...post, parameters } } },
        })
      )
    ).rejects.toMatchObject({ code: "INPUT_MIXED" });
    await expect(
      read(
        document({
          swagger: "2.0",
          paths: {
            "/bad": { get: { responses: { 200: { schema, content } } } },
          },
        })
      )
    ).rejects.toMatchObject({ code: "INPUT_MIXED" });
  });
});
