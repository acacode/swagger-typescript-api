import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test, vi } from "vitest";
import { generateApi } from "../src/index.js";

test.each([
  {
    name: "only empty arrays",
    query: { first: [], last: [] },
    expectedUrl: "/search",
  },
  {
    name: "empty arrays mixed with other query values",
    query: {
      first: [],
      count: 0,
      enabled: false,
      search: "",
      middle: [],
      tags: ["a b", "x&y"],
      last: [],
      omitted: undefined,
    },
    expectedUrl: "/search?count=0&enabled=false&search=&tags=a%20b&tags=x%26y",
  },
])(
  "Fetch client serialises $name without empty query fragments",
  async ({ query, expectedUrl }) => {
    const output = await fs.mkdtemp(
      path.join(process.cwd(), ".fetch-query-params-"),
    );
    try {
      await generateApi({
        output,
        httpClientType: "fetch",
        toJS: true,
        silent: true,
        spec: {
          openapi: "3.0.3",
          info: { title: "Search", version: "1.0.0" },
          paths: {
            "/search": {
              get: {
                responses: { "204": { description: "No content" } },
              },
            },
          },
        },
      });
      const { Api } = await import(
        pathToFileURL(path.join(output, "Api.js")).href
      );
      const customFetch = vi.fn(
        async () => new Response(null, { status: 204 }),
      );
      const api = new Api({ customFetch });

      await api.request({ path: "/search", method: "GET", query });

      expect(customFetch).toHaveBeenCalledWith(expectedUrl, expect.any(Object));
    } finally {
      await fs.rm(output, { recursive: true, force: true });
    }
  },
);
