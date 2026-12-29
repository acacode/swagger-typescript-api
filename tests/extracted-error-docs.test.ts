import { expect, test } from "vitest";
import { generateApi } from "../src/index.js";

function response(description: string, field: string) {
  return {
    description,
    content: {
      "application/json": {
        schema: {
          type: "object",
          properties: { [field]: { type: "string" } },
        },
      },
    },
  };
}

function spec() {
  return {
    openapi: "3.0.3",
    info: { title: "Errors", version: "1" },
    paths: {
      "/items": {
        get: {
          operationId: "list",
          responses: {
            "200": response("Items", "name"),
            "400": response("Bad request", "detail"),
            "404": { description: "No result" },
          },
        },
      },
    },
  };
}

test.each([
  { httpClientType: "fetch", modular: false },
  { httpClientType: "axios", modular: true },
] as const)(
  "documents extracted $httpClientType errors by name",
  async (options) => {
    const { files } = await generateApi({
      ...options,
      silent: true,
      spec: spec(),
      extractResponseError: true,
      extractResponseBody: true,
      generateResponses: true,
      generateRouteTypes: true,
    });
    const out = files.map((file) => file.fileContent).join("\n");
    expect(out).toContain("@response `200` `ListData` Items");
    expect(out).toContain("@response `400` `ListError` Bad request");
    expect(out).toContain("@response `404` `void` No result");
    expect(out).toContain("request<ListData, ListError>");
  },
);

test("keeps error documentation inline without extraction", async () => {
  const { files } = await generateApi({
    silent: true,
    spec: spec(),
    generateResponses: true,
  });
  const out = files[0]?.fileContent ?? "";
  expect(out).toMatch(/@response `400` `{\s*detail\?: string/);
  expect(out).not.toContain("ListError");
});

test("documents a shared error with its formatted extracted name", async () => {
  const input = spec();
  Object.assign(input.paths["/items"].get.responses, {
    "401": response("Unauthorised", "detail"),
    default: response("Other error", "detail"),
  });
  const { files } = await generateApi({
    silent: true,
    spec: input,
    extractResponseError: true,
    generateResponses: true,
    typePrefix: "Api",
    typeSuffix: "Dto",
  });
  const out = files[0]?.fileContent ?? "";
  expect(out).toContain("@response `400` `ApiListErrorDto` Bad request");
  expect(out).toContain("@response `401` `ApiListErrorDto` Unauthorised");
  expect(out).toContain("@response `default` `ApiListErrorDto` Other error");
  expect(out).toContain("@response `404` `void` No result");
});

test("preserves each status type when extracting an error union", async () => {
  const input = spec();
  Object.assign(input.paths["/items"].get.responses, {
    "403": response("Forbidden", "reason"),
  });
  const { files } = await generateApi({
    silent: true,
    spec: input,
    extractResponseError: true,
    generateResponses: true,
  });
  const out = files[0]?.fileContent ?? "";
  expect(out).toMatch(
    /@response `400` `{\s*detail\?: string,?\s*}` Bad request/,
  );
  expect(out).toMatch(/@response `403` `{\s*reason\?: string,?\s*}` Forbidden/);
  expect(out).toContain("@response `404` `void` No result");
  expect(out).toMatch(
    /export type ListError =\s*\|?\s*{\s*detail\?: string;\s*}\s*\|\s*{\s*reason\?: string;\s*}/,
  );
});
