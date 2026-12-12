import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test, vi } from "vitest";
import { generateApi } from "../src/index.js";

test("Fetch client serialises multipart arrays as repeated fields", async () => {
  const output = await fs.mkdtemp(
    path.join(process.cwd(), ".fetch-form-data-"),
  );
  try {
    await generateApi({
      output,
      httpClientType: "fetch",
      toJS: true,
      silent: true,
      spec: {
        openapi: "3.0.3",
        info: { title: "Uploads", version: "1.0.0" },
        paths: {
          "/assets/upload": {
            post: {
              operationId: "upload",
              requestBody: {
                required: true,
                content: {
                  "multipart/form-data": {
                    schema: {
                      type: "object",
                      properties: {
                        files: {
                          type: "array",
                          items: { type: "string", format: "binary" },
                        },
                      },
                    },
                  },
                },
              },
              responses: { "204": { description: "Uploaded" } },
            },
          },
        },
      },
    });
    const { Api } = await import(
      pathToFileURL(path.join(output, "Api.js")).href
    );
    const customFetch = vi.fn(async (_url: string, _init: RequestInit) => {
      return new Response(null, { status: 204 });
    });
    const api = new Api({ customFetch });
    const firstFile = new File(["first"], "first.txt", { type: "text/plain" });
    const secondFile = new File(["second"], "second.txt", {
      type: "text/plain",
    });
    const blob = new Blob(["blob"], { type: "text/plain" });

    await api.assets.upload({
      files: [firstFile, secondFile],
      blobs: [blob],
      tags: ["first", "second"],
      values: [0, false, "", null, undefined],
      records: [{ id: 1 }, { id: 2 }],
      nested: [[1, 2]],
      empty: [],
      file: firstFile,
      blob,
      title: "report",
      count: 0,
      enabled: false,
      metadata: { tags: ["first", "second"] },
      nothing: null,
      omitted: undefined,
    });

    expect(customFetch).toHaveBeenCalledOnce();
    const formData = customFetch.mock.calls[0]?.[1].body as FormData;
    expect(formData).toBeInstanceOf(FormData);
    const entries = await Promise.all(
      [...formData.entries()].map(async ([key, value]) => [
        key,
        typeof value === "string"
          ? value
          : { name: value.name, type: value.type, text: await value.text() },
      ]),
    );
    expect(entries).toEqual([
      ["files", { name: "first.txt", type: "text/plain", text: "first" }],
      ["files", { name: "second.txt", type: "text/plain", text: "second" }],
      ["blobs", { name: "blob", type: "text/plain", text: "blob" }],
      ["tags", "first"],
      ["tags", "second"],
      ["values", "0"],
      ["values", "false"],
      ["values", ""],
      ["values", "null"],
      ["values", "undefined"],
      ["records", '{"id":1}'],
      ["records", '{"id":2}'],
      ["nested", "[1,2]"],
      ["file", { name: "first.txt", type: "text/plain", text: "first" }],
      ["blob", { name: "blob", type: "text/plain", text: "blob" }],
      ["title", "report"],
      ["count", "0"],
      ["enabled", "false"],
      ["metadata", '{"tags":["first","second"]}'],
      ["nothing", "null"],
      ["omitted", "undefined"],
    ]);

    const existingFormData = new FormData();
    existingFormData.append("files", firstFile);
    existingFormData.append("files", secondFile);
    await api.assets.upload(existingFormData);

    expect(customFetch.mock.lastCall?.[1].body).toBe(existingFormData);
  } finally {
    await fs.rm(output, { recursive: true, force: true });
  }
});
