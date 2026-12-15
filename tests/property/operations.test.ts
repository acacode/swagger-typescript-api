import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { describe, expect, it, vi } from "vitest";
import * as z from "zod/mini";

import type { Source } from "../../src/index.ts";
import { writeFiles } from "../../src/index.ts";
import type { JsonValue } from "../../src/ir.ts";
import type { ClientOptions, HttpCase } from "../../src/runtime/types.ts";
import swagger from "../../vendor/openapi/2.0.json" with { type: "json" };
import spec from "../../vendor/openapi/3.1.json" with { type: "json" };
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";

const parameters = spec.$defs.parameter.properties.in.enum.map((location) => ({
  name: "id",
  in: location,
  required: true,
  schema: { type: "string" },
}));

const reply = (label: string) => ({
  description: label,
  content: { "application/json": { schema: { const: label } } },
});

const get = {
  operationId: "read",
  parameters,
  responses: {
    default: reply("fallback"),
    "2XX": reply("range"),
    "200": reply("exact"),
  },
};

// Fetch forbids informational statuses and bodies on 204, 205 and 304.
const statuses = gs
  .fromRegex(Object.keys(spec.$defs.responses.patternProperties).join("|"))
  .map(Number)
  .filter((code) => code >= 200 && ![204, 205, 304].includes(code));

const text = gs.text({ alphabet: "xz09#&%+= ?@é水", maxSize: 24 });
const token = gs.text({ alphabet: "ab09-", maxSize: 16 });

type Read = (input: JsonValue) => Promise<HttpCase<string, number, unknown>>;

async function generateClient(source: Source) {
  const directory = await temporaryClientDirectory();
  await writeFiles(await pets({ source }), { directory });

  const { createClient } = await vi.importActual<{
    createClient: (options: ClientOptions) => { items: { read: Read } };
  }>(pathToFileURL(join(directory, "index.ts")).href);

  return createClient;
}

describe("Generated OpenAPI operations", () => {
  it("round-trips JSON query values as a single parameter without delimiter collisions (#674)", async () => {
    const schema = { type: "array", items: { type: "string" } };
    const content = { "application/json": { schema } };

    const read = {
      operationId: "read",
      parameters: [{ name: "q", in: "query", content }],
    };

    const createClient = await generateClient(
      doc({
        openapi: "3.1.0",
        paths: { "/items": { get: read } },
      })
    );

    await new Hegel(async (tc) => {
      const q = tc.draw(gs.arrays(text, { maxSize: 8 }));

      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(new Response(null, { status: 204 }));

      const client = createClient({ baseUrl: "https://api.example", fetch });
      await client.items.read({ query: { q } });

      const request = fetch.mock.calls[0]?.[0];

      if (!(request instanceof Request)) {
        throw new TypeError("Expected a serialised request");
      }

      expect([...new URL(request.url).searchParams]).toStrictEqual([
        ["q", JSON.stringify(q)],
      ]);
    })
      .settings({ testCases: 100 })
      .databaseKey("sta.json-query")
      .run();
  });

  it("keeps RFC 3339 dates, offsets, arbitrary precision and leap seconds unchanged (#105, #656)", async () => {
    const schema = {
      type: "object",
      required: ["day", "instant"],
      properties: {
        day: { type: "string", format: "date" },
        instant: { type: "string", format: "date-time" },
      },
    };

    const content = { "application/json": { schema } };

    const post = {
      operationId: "read",
      requestBody: { required: true, content },
      responses: { "200": { description: "Echo", content } },
    };

    const createClient = await generateClient(
      doc({
        openapi: "3.1.0",
        paths: { "/items": { post } },
      })
    );

    const client = createClient({
      baseUrl: "https://api.example",
      async fetch(message) {
        return new Response(await new Request(message).text(), {
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    for (const instant of [
      "2016-12-31T23:59:60Z",
      "2000-02-29T01:02:03.123456789+05:30",
      "1999-12-31T23:59:59-00:00",
    ]) {
      const data = { day: "2000-02-29", instant };
      const result = await client.items.read({ body: data });
      expect(result.body).toMatchObject({ kind: "decoded", data });
    }
  });

  it("keeps same-name parameters separate and uses the most specific response schema", async () => {
    const source = doc({
      openapi: "3.1.0",
      info: { title: "Items", version: "1" },
      paths: { "/items/{id}": { get } },
    });

    const createClient = await generateClient(source);

    await new Hegel(async (tc) => {
      const input = {
        path: { id: `p${tc.draw(text)}` },
        query: { id: `q${tc.draw(text)}` },
        headers: { id: `h${tc.draw(token)}` },
        cookies: { id: `c${tc.draw(token)}` },
      };

      const status = tc.draw(gs.oneOf(gs.just(200), statuses));
      const group = status < 300 ? "2XX" : "default";
      const match = status === 200 ? "200" : group;
      const data = get.responses[match].description;
      const valid = tc.draw(gs.booleans());

      const client = createClient({
        baseUrl: "https://api.example",
        applyCookies(_url, cookies, headers) {
          const id = z.string().parse(cookies["id"]);
          headers.set("Cookie", `id=${id}`);
        },
        async fetch(message) {
          const request = new Request(message);
          const url = new URL(request.url);
          expect([request.method, await request.text()]).toStrictEqual([
            "GET",
            "",
          ]);
          expect(decodeURIComponent(url.pathname)).toBe(
            `/items/${input.path.id}`
          );
          expect([...url.searchParams]).toStrictEqual([["id", input.query.id]]);
          expect(Object.fromEntries(request.headers)).toMatchObject({
            id: input.headers.id,
            cookie: `id=${input.cookies.id}`,
          });

          return Response.json(valid ? data : "wrong", { status });
        },
      });

      const body = valid ? { kind: "decoded", data } : { kind: "invalid" };
      await expect(client.items.read(input)).resolves.toMatchObject({
        match,
        status,
        body,
      });
    })
      .settings({ testCases: 100 })
      .databaseKey("sta.openapi-parameters-and-responses")
      .run();
  });

  it("preserves required Swagger collections in both the query and the form", async () => {
    const formats = swagger.definitions.collectionFormatWithMulti.enum;

    const fields = formats.flatMap((format) =>
      ["query", "formData"].map((location) => ({
        name: format,
        in: location,
        required: true,
        type: "array",
        items: { type: "string" },
        collectionFormat: format,
      }))
    );

    const operation = {
      operationId: "read",
      parameters: fields,
      security: [{ key: [] }],
      responses: { 204: { description: "Done" } },
    };

    const createClient = await generateClient(
      doc({
        swagger: "2.0",
        info: { title: "Items", version: "1" },
        securityDefinitions: {
          key: { type: "apiKey", in: "header", name: "X-Key" },
        },
        paths: { "/items": { post: operation } },
      })
    );

    await new Hegel(async (tc) => {
      const values = tc.draw(gs.arrays(text, { minSize: 2, maxSize: 6 }));
      const query = Object.fromEntries(formats.map((name) => [name, values]));
      const empty = { ...query, [tc.draw(gs.sampledFrom(formats))]: [] };

      const authorize = vi.fn<NonNullable<ClientOptions["authorize"]>>(() => ({
        key: { headers: { "X-Key": "token" } },
      }));

      const client = createClient({
        authorize,
        baseUrl: "https://api.example",
        async fetch(message) {
          const request = new Request(message);
          const queryFields = new URL(request.url).searchParams;
          const formFields = new URLSearchParams(await request.text());

          for (const entries of [queryFields, formFields]) {
            const actual = Object.fromEntries(
              formats.map((name) => [name, entries.getAll(name)])
            );

            expect(actual).toStrictEqual({
              csv: [values.join(",")],
              ssv: [values.join(" ")],
              tsv: [values.join("\t")],
              pipes: [values.join("|")],
              multi: values,
            });
          }

          return new Response(null, { status: 204 });
        },
      });

      for (const input of [
        { query: empty, body: query },
        { query, body: empty },
      ]) {
        await expect(client.items.read(input)).rejects.toThrow(TypeError);
      }

      expect(authorize).not.toHaveBeenCalled();
      await expect(
        client.items.read({ query, body: query })
      ).resolves.toMatchObject({ status: 204 });
      expect(authorize).toHaveBeenCalledOnce();
    })
      .settings({ testCases: 100 })
      .databaseKey("sta.swagger-collections")
      .run();
  });
});
