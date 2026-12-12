import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import { generateApi } from "../src/index.js";

const binary = { schema: { type: "string", format: "binary" } };
const json = { schema: { type: "object" } };

function reportsSpec(content: Record<string, unknown>) {
  return {
    openapi: "3.0.3",
    info: { title: "Reports", version: "1.0.0" },
    paths: {
      "/reports/download": {
        get: {
          operationId: "downloadReport",
          responses: {
            "200": { description: "OK", content },
            "400": {
              description: "Bad request",
              content: { "application/problem+json": json },
            },
          },
        },
      },
    },
  };
}

describe.each([
  { httpClientType: "fetch", modular: false },
  { httpClientType: "fetch", modular: true },
  { httpClientType: "axios", modular: false },
  { httpClientType: "axios", modular: true },
] as const)("$httpClientType with modular=$modular", (options) => {
  test.each([
    { name: "PDF", content: { "application/pdf": binary }, format: "blob" },
    {
      name: "XLSX",
      content: {
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
          binary,
      },
      format: "blob",
    },
    {
      name: "JSON and PDF",
      content: { "application/json": json, "application/pdf": binary },
      format: "json",
    },
  ])("uses $format for $name responses", async ({ content, format }) => {
    const { files } = await generateApi({
      ...options,
      silent: true,
      spec: reportsSpec(content),
    });

    const route = files.find((file) =>
      file.fileContent.includes("/reports/download"),
    );
    expect(route?.fileContent).toContain(`format: "${format}",`);
  });
});

test.each(["fetch", "axios"] as const)(
  "%s decodes JSON errors from a PDF operation",
  async (httpClientType) => {
    const output = await fs.mkdtemp(
      path.join(process.cwd(), ".binary-response-"),
    );
    try {
      await generateApi({
        output,
        httpClientType,
        toJS: true,
        silent: true,
        spec: reportsSpec({ "application/pdf": binary }),
      });
      const { Api } = await import(
        pathToFileURL(path.join(output, "Api.js")).href
      );
      const problem = { title: "Invalid report", status: 400 };
      const fetchError = async () =>
        new Response(JSON.stringify(problem), {
          status: 400,
          headers: { "Content-Type": "application/problem+json" },
        });
      const api = new Api(
        httpClientType === "fetch"
          ? { customFetch: fetchError }
          : {
              baseURL: "https://example.test",
              adapter: "fetch",
              env: { fetch: fetchError },
            },
      );

      await expect(api.reports.downloadReport()).rejects.toMatchObject(
        httpClientType === "fetch"
          ? { status: 400, error: problem }
          : { response: { status: 400, data: problem } },
      );
      if (httpClientType === "axios") {
        await expect(
          api.reports.downloadReport({ validateStatus: () => true }),
        ).resolves.toMatchObject({ status: 400, data: problem });
      }
    } finally {
      await fs.rm(output, { recursive: true, force: true });
    }
  },
);
