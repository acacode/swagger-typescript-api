import { assert, describe, expect, it } from "vitest";

import * as Sta from "../../src/index.ts";
import { consumerDiagnostics, writeClient } from "../consumer.ts";
import { listen } from "../http.ts";
import { doc, fetchModes, generateForMode, pets, success } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
import { runExample } from "./process.ts";

describe("Operation groups", () => {
  it("skips device names when disambiguating group filenames", async () => {
    const result = await pets({
      source: doc({
        openapi: "3.1.0",
        paths: {
          "/one": { get: { operationId: "one", tags: ["COM"] } },
          "/two": { get: { operationId: "two", tags: ["Com"] } },
        },
      }),
    });

    const issues = await consumerDiagnostics(
      result,
      `const client = api.createClient();
       client.cOM.one();
       client.com.two();`
    );

    expect(issues).toStrictEqual([]);
  });
});

describe("OpenAPI server overrides", () => {
  it.each(["3.0.4", "3.1.2", "3.2.1"])(
    "expands server and path variables without rewriting literal colon segments in %s",
    async (openapi) => {
      const variables = {
        "tenant:id": { default: "blue" },
        版: { default: "v1" },
      };

      const parameter = {
        name: "id",
        in: "path",
        required: true,
        schema: { type: "integer" },
      };

      const get = {
        operationId: "show",
        tags: ["items"],
        parameters: [parameter],
      };

      const source = doc({
        openapi,
        servers: [{ url: "https://api.test/{tenant:id}/{版}", variables }],
        paths: { "/items/:id/{id}/:other": { get } },
      });

      const directory = await writeClient(await pets({ source }));

      const { stdout } = await runExample(
        directory,
        `
          import { createClient } from "./index.ts";
          const { items } = createClient({
            fetch: async request => {
              console.log(request.url);
              return new Response(null, { status: 204 });
            },
          });
          await items.show({ path: { id: 42, other: "a/b" } });
        `
      );

      expect(stdout.trim()).toBe("https://api.test/blue/v1/items/:id/42/a%2Fb");
    }
  );

  it("reports the missing default for a server variable with punctuation", async () => {
    const source = doc({
      openapi: "3.1.2",
      servers: [{ url: "https://api.test/{tenant:id}" }],
      paths: { "/items": { get: {} } },
    });

    await expect(Sta.generate({ source })).resolves.toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: "INPUT_SERVER",
          source: { pointer: "/servers/0/variables/tenant:id/default" },
        },
      ],
    });
  });

  it.each(["3.0.4", "3.1.2", "3.2.1"])(
    "resets an empty servers override to the document origin in %s",
    async (openapi) => {
      const directory = await temporaryClientDirectory();
      const list = { operationId: "list", tags: ["items"] };

      const result = await pets({
        source: {
          kind: "document",
          baseUri: "https://docs.example.test/spec/api.json",
          value: {
            openapi,
            servers: [{ url: "https://api.example.test/v1" }],
            paths: {
              "/items": {
                servers: [{ url: "/v2" }],
                get: { ...list, servers: [] },
              },
              "/more": {
                servers: [],
                get: { ...list, operationId: "more" },
              },
            },
          },
        },
      });

      await Sta.write(result, { directory });

      const { stdout } = await runExample(
        directory,
        `
          import { createClient } from "./index.ts";
          const fetch = async request => {
            console.log(request.url);
            return new Response(null, { status: 204 });
          };
          const { items } = createClient({ fetch });
          await items.list();
          await items.more();
          await createClient({ fetch, baseUrl: "https://custom.test/v1" }).items.list();
        `
      );

      expect(stdout.trim().split("\n")).toStrictEqual([
        "https://docs.example.test/items",
        "https://docs.example.test/more",
        "https://custom.test/v1/items",
      ]);
    }
  );
});

describe("Swagger routing", () => {
  it("uses the final document host and port and keeps a hostless basePath literal", async () => {
    const parameters = [
      { name: "id", in: "path", required: true, type: "integer" },
    ];

    const api = await listen(() =>
      Response.json({
        swagger: "2.0",
        basePath: "/:id/",
        paths: {
          "/items/{id}": {
            parameters,
            get: { operationId: "show", tags: ["items"] },
            put: {
              operationId: "save",
              tags: ["items"],
              schemes: ["ws", "https"],
            },
            delete: {
              operationId: "remove",
              tags: ["items"],
              schemes: ["wss"],
            },
          },
        },
      })
    );

    const entry = await listen(() =>
      Response.redirect(new URL("/docs/spec.json?token=private", api))
    );

    const result = success(
      await Sta.generate(
        { source: { kind: "url", url: entry.href }, references: "allow-list" },
        { origins: [api.origin] }
      )
    );

    expect(result.diagnostics).toMatchObject([{ code: "INPUT_SERVER" }]);

    const directory = await writeClient(result);

    const { stdout } = await runExample(
      directory,
      `
        import assert from "node:assert/strict";
        import { createClient } from "./index.ts";
        const fetch = async request => {
          console.log(request.url);
          return new Response(null, { status: 204 });
        };
        const { items } = createClient({ fetch });
        const input = { path: { id: 42 } };
        await items.show(input);
        await items.save(input);
        await assert.rejects(items.remove(input), /baseUrl/);
        await createClient({ fetch, baseUrl: "https://custom.test/proxy" }).items.show(input);
      `
    );

    expect(stdout.trim().split("\n")).toStrictEqual([
      `${api.origin}/:id/items/42`,
      `https://${api.host}/:id/items/42`,
      "https://custom.test/proxy/:id/items/42",
    ]);
  });

  it.each([
    {
      schemes: ["ws", "wss"],
      get: {},
      post: { schemes: ["http"] },
      pointer: "/schemes",
    },
    {
      schemes: ["http"],
      get: { schemes: ["wss"] },
      post: {},
      pointer: "/paths/~1items/get/schemes",
    },
  ])(
    "requires an explicit baseUrl for WebSocket-only schemes at $pointer",
    async ({ schemes, get, post, pointer }) => {
      const received: string[] = [];

      const origin = await listen((url, request) => {
        received.push(`${request.method} ${url.pathname}`);

        return new Response(null, { status: 204 });
      });

      const source = doc({
        swagger: "2.0",
        host: origin.host,
        basePath: "/api",
        schemes,
        paths: {
          "/items": {
            get: { operationId: "list", tags: ["items"], ...get },
            post: { operationId: "add", tags: ["items"], ...post },
          },
        },
      });

      const result = await pets({ source });
      expect(result.diagnostics).toMatchObject([
        {
          code: "INPUT_SERVER",
          severity: "warning",
          source: { pointer },
        },
      ]);
      const directory = await temporaryClientDirectory();
      await Sta.write(result, { directory });

      await runExample(
        directory,
        `
        import assert from "node:assert/strict";
        import { createClient } from "./index.ts";
        const { items } = createClient();
        await assert.rejects(items.list(), /baseUrl/);
        await items.add();
        await createClient({ baseUrl: "${origin.origin}/proxy" }).items.list();
      `
      );

      expect(received).toStrictEqual(["POST /api/items", "GET /proxy/items"]);
    }
  );

  it("uses the first HTTP scheme declared for each operation", async () => {
    const source = doc({
      swagger: "2.0",
      host: "example.test",
      basePath: "/api",
      schemes: ["ws", "https", "http"],
      paths: {
        "/items": {
          get: { operationId: "list", tags: ["items"] },
          post: {
            operationId: "add",
            tags: ["items"],
            schemes: ["wss", "http", "https"],
          },
        },
      },
    });

    const directory = await temporaryClientDirectory();
    await Sta.write(await pets({ source }), { directory });

    const { stdout } = await runExample(
      directory,
      `
        import { createClient } from "./index.ts";
        const { items } = createClient({
          fetch: async request => {
            console.log(request.url);
            return new Response(null, { status: 204 });
          },
        });
        await items.list();
        await items.add();
      `
    );

    expect(stdout.trim().split("\n")).toStrictEqual([
      "https://example.test/api/items",
      "http://example.test/api/items",
    ]);
  });

  it.each([true, false])(
    "keeps distinct Swagger paths under a repeated base path (host present: %s)",
    async (host) => {
      const spec = {
        swagger: "2.0",
        basePath: "/items",
        paths: {
          "/items/list": {
            get: { operationId: "getItems", tags: ["catalog"] },
          },
          "/list": { get: { operationId: "getList", tags: ["catalog"] } },
        },
      };

      const source = doc(
        host ? { ...spec, host: "example.test", schemes: ["https"] } : spec
      );

      const directory = await temporaryClientDirectory();
      await Sta.write(await pets({ source }), { directory });

      const { stdout } = await runExample(
        directory,
        `
        import { createClient } from "./index.ts";
        const client = createClient({
          ${host ? "" : 'baseUrl: "https://example.test",'}
          fetch: async request => {
            console.log(request.url);
            return new Response(null, { status: 204 });
          },
        });
        await client.catalog.getItems();
        await client.catalog.getList();
        `
      );

      expect(stdout.trim().split("\n")).toStrictEqual([
        "https://example.test/items/items/list",
        "https://example.test/items/list",
      ]);
    }
  );
});

describe("JSON parameters (#674)", () => {
  it.each(fetchModes)(
    "sends JSON headers as lossless UTF-8 over HTTP (%s)",
    async (mode) => {
      const names = ["cafe", "café", "Ã©", "\\u00e9", "雪😀", "\u007F"];
      const received: Buffer[] = [];

      const origin = await listen((_url, request) => {
        const value = request.headersDistinct["x-name"]?.[0];
        assert.isDefined(value);
        received.push(Buffer.from(value, "latin1"));

        return new Response(null, { status: 204 });
      });

      const content = { "application/json": { schema: { type: "string" } } };

      const parameters = [
        { name: "X-Name", in: "header", required: true, content },
      ];

      const get = { operationId: "show", parameters };
      const source = doc({ openapi: "3.2.1", paths: { "/items": { get } } });
      const directory = await writeClient(await generateForMode(source, mode));

      await runExample(
        directory,
        `
          import { createClient } from "./index.ts";
          const { items } = createClient({ baseUrl: "${origin.origin}" });
          for (const name of ${JSON.stringify(names)}) {
            await items.show({ headers: { "X-Name": name } });
          }
        `
      );

      const decoder = new TextDecoder("utf-8", { fatal: true });
      expect(received).toHaveLength(names.length);

      for (const [index, bytes] of received.entries()) {
        expect(JSON.parse(decoder.decode(bytes))).toBe(names[index]);
      }
    }
  );

  it("replaces collection styles with one validated JSON value per query parameter", async () => {
    const schema = { type: "array", items: { type: "string" } };

    const parameters = [
      {
        name: "q",
        in: "query",
        schema,
        style: "pipeDelimited",
        explode: false,
      },
      {
        name: "ids",
        in: "query",
        schema,
        style: "spaceDelimited",
        explode: false,
      },
      {
        name: "filter",
        in: "query",
        schema: { type: "object" },
        style: "deepObject",
        explode: true,
      },
    ];

    const source = doc({
      openapi: "3.2.1",
      paths: {
        "/items": {
          get: {
            operationId: "search",
            parameters,
            responses: { 204: { description: "OK" } },
          },
        },
      },
    });

    const result = await pets({
      source,
      plugins: [
        {
          name: "json",
          transformOperation: ({ parameters: fields }) => ({
            parameters: fields.map((field) => ({ ...field, encoding: "json" })),
          }),
        },
      ],
    });

    const directory = await temporaryClientDirectory();
    await Sta.write(result, { directory });

    const { stdout } = await runExample(
      directory,
      `
      import assert from "node:assert/strict";
      import { createClient } from "./index.ts";
      const client=createClient({baseUrl:"https://example.test",fetch:async request=>{
        console.log(JSON.stringify([...new URL(request.url).searchParams]));
        return new Response(null,{status:204});
      }});
      const { search } = client.items;
      await search({query:{q:["a","b"],ids:["c d"],filter:{x:"a&b"}}});
      for (const q of [[1], Object.assign(["a"],{toJSON:()=>[1]})]) {
        await assert.rejects(search({query:{q}}), /Invalid query parameter q/);
      }
    `
    );

    expect(JSON.parse(stdout)).toStrictEqual([
      ["q", '["a","b"]'],
      ["ids", '["c d"]'],
      ["filter", '{"x":"a&b"}'],
    ]);
  });

  it("encodes content once and lets a plugin correct an external schema", async () => {
    const schema = { type: "array", items: { type: "integer" } };

    const source = doc({
      openapi: "3.1.0",
      components: {
        parameters: {
          Ids: {
            name: "q",
            in: "query",
            content: { "application/json": { schema } },
          },
        },
      },
      paths: {
        "/items": {
          get: {
            operationId: "search",
            parameters: [
              { $ref: "#/components/parameters/Ids" },
              {
                name: "filter",
                in: "query",
                content: {
                  "application/vnd.test+json": { schema: { type: "object" } },
                },
              },
              { name: "ordinary", in: "query", schema },
              { name: "legacy", in: "query", schema },
              {
                name: "converted",
                in: "query",
                content: { "text/plain": { schema } },
              },
              {
                name: "text",
                in: "query",
                content: { "application/json": { schema: { type: "string" } } },
              },
            ],
            responses: { "204": { description: "OK" } },
          },
        },
      },
    });

    const result = await pets({
      source,
      plugins: [
        {
          name: "legacy",
          transformOperation: (op) => ({
            parameters: op.parameters.map((param) =>
              param.name === "legacy" || param.name === "converted"
                ? { ...param, encoding: "json" }
                : param
            ),
          }),
        },
      ],
    });

    const directory = await temporaryClientDirectory();
    await Sta.write(result, { directory });

    const { stdout } = await runExample(
      directory,
      `
      import assert from "node:assert/strict";
      import {createClient} from "./index.ts";
      const client=createClient({baseUrl:"https://example.test",fetch:async request=>{
        console.log(new URL(request.url).search);
        return new Response(null,{status:204});
      }});
      await client.items.search({query:{q:[1,2],filter:{key:"a&b"},ordinary:[1,2],legacy:[],converted:[3,4],text:"a+b"}});
      await assert.rejects(client.items.search({query:{q:["1"]}}),/Invalid query parameter q/);
    `
    );

    expect(stdout.trim()).toBe(
      "?q=%5B1%2C2%5D&filter=%7B%22key%22%3A%22a%26b%22%7D&ordinary=1&ordinary=2&legacy=%5B%5D&converted=%5B3%2C4%5D&text=%22a%2Bb%22"
    );
  });
});
