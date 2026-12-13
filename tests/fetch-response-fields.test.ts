import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { generateApi } from "../src/index.js";

test.each<{
  name: string;
  inheritedData?: boolean;
  ownField?: "data" | "error";
}>([
  { name: "standard responses" },
  { name: "inherited getter-only data", inheritedData: true },
  { name: "own non-configurable data", ownField: "data" },
  { name: "own non-configurable error", ownField: "error" },
])("Fetch handles $name", async ({ inheritedData, ownField }) => {
  const output = await fs.mkdtemp(path.join(process.cwd(), ".fetch-response-"));
  try {
    await generateApi({
      output,
      silent: true,
      toJS: true,
      spec: {
        openapi: "3.0.3",
        info: { title: "Response fields", version: "1" },
        paths: {
          "/items": {
            get: {
              operationId: "list",
              responses: {
                "200": {
                  description: "Items",
                  content: {
                    "application/json": { schema: { type: "string" } },
                  },
                },
              },
            },
          },
        },
      },
    });
    const { Api } = await import(
      pathToFileURL(path.join(output, "Api.js")).href
    );
    class GetterResponse extends Response {
      get data() {
        throw new Error("The inherited getter must not be called");
      }
    }

    for (const status of [200, 400]) {
      const ResponseClass = inheritedData ? GetterResponse : Response;
      const response = new ResponseClass('"items"', {
        status,
        headers: { "x-response": "preserved" },
      });
      if (ownField) {
        Object.defineProperty(response, ownField, {
          value: "previous value",
          writable: true,
          enumerable: true,
          configurable: false,
        });
      }
      const api = new Api({ customFetch: async () => response });
      const request = api.items.list();
      if (response.ok) {
        await expect(request).resolves.toMatchObject({
          data: "items",
          error: null,
        });
      } else {
        await expect(request).rejects.toMatchObject({
          data: null,
          error: "items",
        });
      }
      const result = await request.catch((error: unknown) => error);
      expect(result).toBe(response);
      expect(Object.keys(result)).toEqual(
        expect.arrayContaining(["data", "error"]),
      );
      if (ownField) {
        expect(Object.getOwnPropertyDescriptor(result, ownField)).toMatchObject(
          {
            writable: true,
            enumerable: true,
            configurable: false,
          },
        );
      }
      expect(response.status).toBe(status);
      expect(response.headers.get("x-response")).toBe("preserved");
      await expect(response.clone().text()).resolves.toBe('"items"');
      await expect(response.text()).resolves.toBe('"items"');
    }
  } finally {
    await fs.rm(output, { recursive: true, force: true });
  }
});
