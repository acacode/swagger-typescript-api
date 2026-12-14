import { describe, expect, it } from "vitest";

import { writeFiles } from "../../src/index.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, pets } from "../support.ts";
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

describe("Swagger routing", () => {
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
      await writeFiles(await pets({ source }), { directory });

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
          apiVersion: 1,
          name: "legacy",
          transformOperation: (op) => ({
            ...op,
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
    await writeFiles(result, { directory });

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
