import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test, vi } from "vitest";
import { generateApi } from "../src/index.js";

const arraySchema = { type: "array", items: { type: "string" } };
const escapedName = 'ids["quoted"]\\suffix';
const spec = {
  openapi: "3.0.3",
  info: { title: "Compact query arrays", version: "1.0.0" },
  components: {
    schemas: { Ids: arraySchema },
    parameters: {
      ReferencedIds: {
        name: "referenced",
        in: "query",
        style: "form",
        explode: false,
        schema: { $ref: "#/components/schemas/Ids" },
      },
      Alias: { $ref: "#/components/parameters/ReferencedIds" },
    },
  },
  paths: {
    "/items/{id}/search": {
      parameters: [
        { $ref: "#/components/parameters/Alias" },
        ...["repeated", "defaultExplode", "defaults"].map((name) => ({
          name,
          in: "query",
          style: "form",
          explode: false,
          schema: arraySchema,
        })),
      ],
      get: {
        operationId: "search",
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
          {
            name: "ids",
            in: "query",
            style: "form",
            explode: false,
            schema: arraySchema,
          },
          {
            name: "implicitForm",
            in: "query",
            explode: false,
            schema: arraySchema,
          },
          {
            name: escapedName,
            in: "query",
            style: "form",
            explode: false,
            schema: arraySchema,
          },
          {
            name: "repeated",
            in: "query",
            style: "form",
            explode: true,
            schema: arraySchema,
          },
          {
            name: "defaultExplode",
            in: "query",
            style: "form",
            schema: arraySchema,
          },
          { name: "defaults", in: "query", schema: arraySchema },
          {
            name: "otherStyle",
            in: "query",
            style: "pipeDelimited",
            explode: false,
            schema: arraySchema,
          },
          {
            name: "count",
            in: "query",
            explode: false,
            schema: { type: "integer" },
          },
        ],
        responses: { "204": { description: "No content" } },
      },
    },
  },
};

test.each([
  { modular: false, extractRequestParams: false, singleHttpClient: false },
  { modular: false, extractRequestParams: true, singleHttpClient: true },
  { modular: true, extractRequestParams: false, singleHttpClient: false },
  { modular: true, extractRequestParams: true, singleHttpClient: true },
])(
  "Fetch serialises form arrays with modular=$modular, extraction=$extractRequestParams and shared client=$singleHttpClient",
  async (options) => {
    const output = await fs.mkdtemp(
      path.join(process.cwd(), ".compact-query-arrays-"),
    );
    try {
      await generateApi({
        ...options,
        output,
        spec,
        httpClientType: "fetch",
        importFileExtension: ".js",
        toJS: true,
        silent: true,
      });
      const module = await import(
        pathToFileURL(
          path.join(output, options.modular ? "Items.js" : "Api.js"),
        ).href
      );
      const customFetch = vi.fn(async (_url: string, _init: RequestInit) => {
        return new Response(null, { status: 204 });
      });
      const { HttpClient } = options.modular
        ? await import(pathToFileURL(path.join(output, "http-client.js")).href)
        : module;
      const client = options.singleHttpClient
        ? new HttpClient({ customFetch })
        : { customFetch };
      const api = options.modular
        ? new module.Items(client)
        : new module.Api(client);
      const search = options.modular ? api.search : api.items.search;
      const call = (query?: Record<string, unknown>) =>
        options.extractRequestParams
          ? search({ id: "example", ...query })
          : search("example", query);

      await call({
        ids: ["a b", "x&y", "embedded,comma", "slash/plus+"],
        implicitForm: ["first", "second"],
        referenced: ["ref,one", "ref two"],
        [escapedName]: ["one", "two"],
        repeated: ["a b", "x&y"],
        defaultExplode: ["one", "two"],
        defaults: ["one", "two"],
        otherStyle: ["one", "two"],
        count: 0,
      });

      expect(customFetch.mock.lastCall?.[0]).toBe(
        "/items/example/search?ids=a%20b,x%26y,embedded%2Ccomma,slash%2Fplus%2B" +
          "&implicitForm=first,second&referenced=ref%2Cone,ref%20two" +
          "&ids%5B%22quoted%22%5D%5Csuffix=one,two" +
          "&repeated=a%20b&repeated=x%26y" +
          "&defaultExplode=one&defaultExplode=two&defaults=one&defaults=two" +
          "&otherStyle=one&otherStyle=two&count=0",
      );

      await call({ ids: [], implicitForm: undefined, repeated: [], count: 0 });
      expect(customFetch.mock.lastCall?.[0]).toBe(
        "/items/example/search?count=0",
      );

      await call({ ids: [], referenced: [], repeated: [], defaults: [] });
      expect(customFetch.mock.lastCall?.[0]).toBe("/items/example/search");

      await call({ ids: undefined, referenced: undefined });
      expect(customFetch.mock.lastCall?.[0]).toBe("/items/example/search");

      await call();
      expect(customFetch.mock.lastCall?.[0]).toBe("/items/example/search");

      await call({ ids: [""], implicitForm: ["only"], repeated: [""] });
      expect(customFetch.mock.lastCall?.[0]).toBe(
        "/items/example/search?ids=&implicitForm=only&repeated=",
      );
    } finally {
      await fs.rm(output, { recursive: true, force: true });
    }
  },
);
