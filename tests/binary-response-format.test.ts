import { describe, expect, test } from "vitest";
import { generateApi } from "../src/index.js";

const binary = { schema: { type: "string", format: "binary" } };
const json = { schema: { type: "object" } };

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
      spec: {
        openapi: "3.0.3",
        info: { title: "Reports", version: "1.0.0" },
        paths: {
          "/reports/download": {
            get: {
              responses: {
                "200": { description: "OK", content },
                "400": {
                  description: "Bad request",
                  content: { "application/json": json },
                },
              },
            },
          },
        },
      },
    });

    const route = files.find((file) =>
      file.fileContent.includes("/reports/download"),
    );
    expect(route?.fileContent).toContain(`format: "${format}",`);
  });
});
