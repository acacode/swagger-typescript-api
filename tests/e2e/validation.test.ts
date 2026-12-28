import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";
import type * as z from "zod/mini";

import * as Sta from "../../src/index.ts";
import type { JsonValue } from "../../src/ir.ts";
import type { ClientOptions, HttpCase } from "../../src/runtime/types.ts";
import { contents, doc, petApi, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";

const source = doc({
  ...petApi,
  components: {
    ...petApi.components,
    securitySchemes: { token: { type: "http", scheme: "bearer" } },
  },
  security: [{ token: [] }],
});

type Reply = Promise<HttpCase<string, number, unknown>>;

type CreateClient = (options: ClientOptions) => {
  pets: { updatePet(input: JsonValue): Reply; listPets(): Reply };
};

const path = { id: 1 };

const options = {
  baseUrl: "https://example.test",
  authorize: () => ({ token: { headers: { Authorization: "Bearer test" } } }),
};

async function generateModule(document = source, plugins: Sta.Plugin[] = []) {
  const directory = await temporaryClientDirectory();

  const result = await pets({
    source: document,
    plugins,
  });

  await Sta.write(result, { directory });
  await writeFile(join(directory, "package.json"), '{"type":"module"}');

  return { url: pathToFileURL(join(directory, "index.ts")).href, result };
}

async function generate(...args: Parameters<typeof generateModule>) {
  const { url } = await generateModule(...args);

  const { createClient } = await vi.importActual<{
    createClient: CreateClient;
  }>(url);

  return createClient;
}

const enumSource = doc({
  ...petApi,
  components: {
    schemas: {
      Status: petApi.components.schemas.Status,
      Pet: {
        type: "object",
        required: ["status", "rank"],
        properties: {
          status: { $ref: "#/components/schemas/Status" },
          rank: {
            type: ["integer", "null"],
            enum: [0, 1, null],
            "x-enumNames": ["Low", "High", "None"],
          },
        },
      },
    },
  },
});

describe("client validation", () => {
  it("checks the original digits of integer responses without an int64 schema", async () => {
    const createClient = await generate();
    const fetch = vi.fn<typeof globalThis.fetch>();
    const client = createClient({ ...options, fetch });

    const read = async (id: string) => {
      fetch.mockResolvedValueOnce(
        new Response(`[{"id":${id},"name":"A","extra":1e-400}]`, {
          headers: { "Content-Type": "application/json" },
        })
      );

      return await client.pets.listPets();
    };

    for (const id of ["1.0000000000000001", "1e-400"]) {
      await expect(read(id)).resolves.toMatchObject({
        body: { kind: "invalid" },
      });
    }

    await expect(read("10e-1")).resolves.toMatchObject({
      body: { kind: "decoded", data: [{ id: 1, name: "A", extra: 0 }] },
    });
  });

  it("decodes the original JSON response without cloning it (#1827)", async () => {
    const createClient = await generate();
    const data = [{ id: 1, name: "A" }];
    const response = Response.json(data);
    const clone = vi.spyOn(response, "clone");

    const client = createClient({
      ...options,
      fetch: vi.fn<typeof globalThis.fetch>().mockResolvedValue(response),
    });

    const reply = await client.pets.listPets();
    expect(reply.body).toMatchObject({ kind: "decoded", data });
    expect(response.bodyUsed).toBeTruthy();
    expect(clone).not.toHaveBeenCalled();
  });

  it.each([
    { path: { id: "1" } },
    { path, query: { notify: "false" } },
    { path, body: { __proto__: { name: "A" }, secret: "s" } },
    {
      path,
      body: Object.defineProperty({ secret: "s" }, "name", { value: "A" }),
    },
    {
      path,
      body: {
        name: "A",
        secret: "s",
        friend: {
          __proto__: {
            get name() {
              return "B";
            },
          },
          secret: "s",
        },
      },
    },
    { path, body: { name: "A", secret: "s", friend: { name: "B" } } },
  ])("rejects %j before authorisation or fetch", async (input) => {
    const createClient = await generate();
    const authorize = vi.fn<typeof options.authorize>(options.authorize);

    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response());

    const client = createClient({ ...options, authorize, fetch });
    const reply = client.pets.updatePet(input);
    await expect(reply).rejects.toBeInstanceOf(TypeError);
    await expect(reply).rejects.toHaveProperty("cause.issues.0.code");
    expect(authorize).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([200, 404])(
    "keeps HTTP metadata for invalid JSON values on %i",
    async (status) => {
      const createClient = await generate();

      const client = createClient({
        ...options,
        fetch: vi.fn<typeof globalThis.fetch>().mockResolvedValue(
          Response.json([{ id: 1, name: "A", friend: { name: "B" } }], {
            status,
            headers: { "x-revision": "3" },
          })
        ),
      });

      const reply =
        status === 200
          ? await client.pets.listPets()
          : await client.pets.updatePet({ path });

      expect(reply.status).toBe(status);
      expect(reply.match).toBe(String(status));
      expect(reply.headers.get("x-revision")).toBe("3");
      expect(reply.body).toHaveProperty("kind", "invalid");
      expect(reply.body).toHaveProperty("cause.issues.0.code");
    }
  );

  it("keeps extra properties and applies required fields by direction", async () => {
    const createClient = await generate();
    const body = { name: "A", secret: "s", extra: true };
    const data = { id: 1, name: "A", extra: true };

    const client = createClient({
      ...options,
      fetch: async (request) => {
        await expect(new Request(request).json()).resolves.toStrictEqual(body);

        return Response.json(data);
      },
    });

    const reply = await client.pets.updatePet({ path, body });
    expect(reply.body).toMatchObject({ kind: "decoded", data });
  });

  it.each([undefined, true, false])(
    "rejects fields in the wrong direction with additionalProperties = %s",
    async (additionalProperties) => {
      const pet = {
        ...petApi.components.schemas.Pet,
        ...(additionalProperties !== undefined && { additionalProperties }),
      };

      const { url } = await generateModule(
        doc({
          ...petApi,
          components: { schemas: { Pet: pet } },
        })
      );

      const { createClient, PetSchema, PetInputSchema } =
        await vi.importActual<{
          createClient: CreateClient;
          PetSchema: z.ZodMiniType;
          PetInputSchema: z.ZodMiniType;
        }>(url);

      const body = { name: "Tama", secret: "s" };
      const data = { name: "Tama", id: 42 };
      const both = { ...body, ...data };
      expect(PetInputSchema.safeParse(both).success).toBeFalsy();
      expect(PetSchema.safeParse(both).success).toBeFalsy();

      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(Response.json({ ...data, friend: both }));

      const client = createClient({ ...options, fetch });
      await expect(client.pets.updatePet({ path, body: both })).rejects.toThrow(
        "Invalid request body"
      );
      expect(fetch).not.toHaveBeenCalled();
      await expect(
        client.pets.updatePet({ path, body })
      ).resolves.toMatchObject({
        status: 200,
        body: {
          kind: "invalid",
          cause: { issues: [{ path: ["friend", "secret"] }] },
        },
      });
    }
  );

  it("checks the declared type of an inherited required field before sending it (#275)", async () => {
    const createClient = await generate(
      doc({
        ...petApi,
        components: {
          schemas: {
            ...petApi.components.schemas,
            Create: {
              additionalProperties: false,
              properties: {
                id: { type: "integer", readOnly: true },
                secret: { type: "string", writeOnly: true },
                image: { type: "string" },
              },
            },
            Pet: {
              allOf: [
                { $ref: "#/components/schemas/Create" },
                { required: ["image", "secret", "id"] },
              ],
            },
          },
        },
      })
    );

    const data = { id: 1, image: "photo" };
    const body = { secret: "key", image: "photo" };

    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(data))
      .mockResolvedValueOnce(Response.json({ id: 1 }));

    const client = createClient({ ...options, fetch });
    const undefinedImage = { ...body };
    Reflect.set(undefinedImage, "image", undefined);

    for (const invalid of [
      undefinedImage,
      { secret: "key" },
      { ...body, extra: true },
    ]) {
      await expect(
        client.pets.updatePet({ path, body: invalid })
      ).rejects.toThrow("Invalid request body");
    }

    expect(fetch).not.toHaveBeenCalled();
    await expect(client.pets.updatePet({ path, body })).resolves.toMatchObject({
      body: { kind: "decoded", data },
    });
    await expect(client.pets.updatePet({ path, body })).resolves.toMatchObject({
      body: { kind: "invalid" },
    });
  });

  it("preserves upper snake case enum keys containing digits (#988, #640)", async () => {
    const { url } = await generateModule(
      doc({
        openapi: "3.0.3",
        paths: {},
        components: {
          schemas: {
            StorageType: {
              type: "string",
              enum: ["ORACLE_OBJECT_STORAGE", "AMAZON_S3", "AMAZONS3"],
            },
            FileCategory: {
              type: "string",
              enum: [
                "FILE_CATEGORY_NDA",
                "FILE_CATEGORY_NDA_3RD_PARTY",
                "legal",
              ],
              "x-enumNames": { legal: "FILE_CATEGORY_LEGAL" },
            },
          },
        },
      })
    );

    const api = await vi.importActual(url);
    expect(api).toMatchObject({
      StorageType: {
        ORACLE_OBJECT_STORAGE: "ORACLE_OBJECT_STORAGE",
        AMAZON_S3: "AMAZON_S3",
        AMAZONS3: "AMAZONS3",
      },
      FileCategory: {
        FILE_CATEGORY_NDA: "FILE_CATEGORY_NDA",
        FILE_CATEGORY_NDA_3RD_PARTY: "FILE_CATEGORY_NDA_3RD_PARTY",
        FILE_CATEGORY_LEGAL: "legal",
      },
    });
  });

  it("builds Zod validators from the exported named and inline enums", async () => {
    const { url, result } = await generateModule(enumSource);
    const api = await vi.importActual(url);

    expect(api["Status"]).toStrictEqual({ Ok: "ok", Problem: "problem" });
    expect(api["PetRankEnum"]).toStrictEqual({ Low: 0, High: 1 });

    const runtime = contents(result, "runtime.ts");

    for (const name of ["Status", "PetRankEnum"]) {
      const alias = new RegExp(`\\b${name} as (\\w+)`, "u").exec(runtime)?.[1];
      expect(alias).toBeDefined();
      expect(runtime.split(`z.enum(${alias})`)).toHaveLength(2);
    }
  });

  it("validates named and nullable inline enums in both directions", async () => {
    const createClient = await generate(enumSource);
    const body = { status: "ok", rank: 0 };
    const data = { status: "problem", rank: 1 };

    const fetch = vi.fn<typeof globalThis.fetch>();
    const client = createClient({ ...options, fetch });

    for (const value of [body, data, { ...body, rank: null }]) {
      fetch.mockResolvedValueOnce(Response.json(value));
      await expect(
        client.pets.updatePet({ path, body: value })
      ).resolves.toMatchObject({
        body: { kind: "decoded", data: value },
      });
    }

    fetch.mockResolvedValueOnce(
      new Response('{"status":"ok","rank":1.0000000000000001}', {
        headers: { "Content-Type": "application/json" },
      })
    );
    await expect(client.pets.updatePet({ path, body })).resolves.toMatchObject({
      body: { kind: "invalid" },
    });

    for (const invalid of [
      { ...body, status: "other" },
      { ...body, rank: 2 },
    ]) {
      await expect(
        client.pets.updatePet({ path, body: invalid })
      ).rejects.toThrow("Invalid request body");
      fetch.mockResolvedValueOnce(Response.json(invalid));
      await expect(
        client.pets.updatePet({ path, body })
      ).resolves.toMatchObject({
        body: { kind: "invalid" },
      });
    }
  });

  it("keeps contracts free of Zod", async () => {
    const result = await pets({ client: false });

    expect(result.files).toHaveLength(1);
    expect(contents(result, "index.ts")).not.toContain("zod");
  });
});

function updateSource(schema: JsonValue) {
  const content = {
    "application/json": { schema },
    "text/plain": { schema: { type: "string", pattern: "^ok$" } },
  };

  return doc({
    ...petApi,
    paths: {
      "/pets/{id}": {
        put: {
          ...petApi.paths["/pets/{id}"].put,
          requestBody: { required: true, content },
          responses: { "2XX": { description: "Updated", content } },
        },
      },
    },
  });
}

async function echoJson(schema: JsonValue) {
  const createClient = await generate(updateSource(schema));

  const client = createClient({
    ...options,
    fetch: async (request) =>
      new Response(await new Request(request).text(), {
        headers: { "content-type": "application/json" },
      }),
  });

  return async (body: JsonValue) =>
    await client.pets.updatePet({
      path,
      contentType: "application/json",
      body,
    });
}

describe("generated schema constraints", () => {
  it("round-trips a base64 byte field in JSON (#1841)", async () => {
    const send = await echoJson({
      type: "object",
      required: ["rowVersion"],
      properties: { rowVersion: { type: "string", format: "byte" } },
    });

    const data = { rowVersion: "YWJjZA==" };
    await expect(send(data)).resolves.toMatchObject({
      body: { kind: "decoded", data },
    });
  });

  it("selects the request and response validators independently by media type", async () => {
    const document = updateSource({
      type: "object",
      additionalProperties: false,
      required: ["name", "count", "status"],
      properties: {
        name: { type: "string", minLength: 2, maxLength: 3, pattern: "^A" },
        count: { type: "integer", exclusiveMinimum: 0, maximum: 3 },
        status: { $ref: "#/components/schemas/Status" },
      },
    });

    const createClient = await generate(document);

    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response("no", { status: 201 }))
      .mockResolvedValueOnce(new Response("ok", { status: 201 }));

    const client = createClient({ ...options, fetch });
    const body = { name: "Ab", count: 3, status: "ok" };

    const send = async (value: JsonValue) =>
      await client.pets.updatePet({
        path,
        contentType: "application/json",
        body: value,
      });

    for (const patch of [
      { name: "A" },
      { name: "Abcd" },
      { name: "ba" },
      { count: 0 },
      { count: 1.5 },
      { count: 4 },
      { status: "other" },
      { extra: true },
    ]) {
      await expect(send({ ...body, ...patch })).rejects.toThrow(
        "Invalid request body"
      );
    }

    expect(fetch).not.toHaveBeenCalled();
    await expect(send(body)).resolves.toMatchObject({
      status: 201,
      match: "2XX",
      body: { kind: "invalid" },
    });
    await expect(send(body)).resolves.toMatchObject({
      body: { kind: "decoded", contentType: "text/plain", data: "ok" },
    });
  });

  it("keeps wire validation when a plugin changes the TypeScript type", async () => {
    const createClient = await generate(source, [
      {
        name: "custom-types",
        mapScalar: ({ direction }) =>
          direction === "input" ? "unknown" : { from: "@app/ids", name: "Id" },
      },
    ]);

    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json({ id: "1", name: "Pet" }));

    const client = createClient({ ...options, fetch });
    await expect(client.pets.updatePet({ path: { id: "1" } })).rejects.toThrow(
      "Invalid path parameter id"
    );
    expect(fetch).not.toHaveBeenCalled();
    await expect(client.pets.updatePet({ path })).resolves.toMatchObject({
      body: { kind: "invalid" },
    });
  });

  it("counts Unicode code points for OpenAPI string lengths", async () => {
    const send = await echoJson({ type: "string", minLength: 2, maxLength: 2 });
    await expect(send("🐾")).rejects.toThrow("Invalid request body");
    await expect(send("🐾A")).resolves.toMatchObject({
      body: { kind: "decoded", data: "🐾A" },
    });
  });

  it("validates own fields with names from Object.prototype", async () => {
    const send = await echoJson({
      type: "object",
      required: ["__proto__"],
      properties: {
        ["__proto__"]: { type: "string" },
        toString: { type: "boolean" },
      },
    });

    await expect(send({ toString: false })).rejects.toThrow(
      "Invalid request body"
    );
    await expect(send({ ["__proto__"]: 1, toString: false })).rejects.toThrow(
      "Invalid request body"
    );
    const data = { ["__proto__"]: "value" };
    await expect(send(data)).resolves.toMatchObject({
      body: { kind: "decoded", data },
    });
  });

  it("requires exactly one matching branch and checks typed additional properties", async () => {
    const send = await echoJson({
      type: "object",
      properties: { key: { type: "string" } },
      additionalProperties: {
        oneOf: [{ type: "integer" }, { type: "number", minimum: 0 }],
      },
    });

    await expect(send({ key: "a", other: "b" })).rejects.toThrow(
      "Invalid request body"
    );
    await expect(send({ key: "a", ["__proto__"]: "b" })).rejects.toThrow(
      "Invalid request body"
    );
    await expect(send({ key: "a", other: 2 })).rejects.toThrow(
      "Invalid request body"
    );
    const data = { key: "a", other: -1 };
    await expect(send(data)).resolves.toMatchObject({
      body: { kind: "decoded", data },
    });
  });
});
