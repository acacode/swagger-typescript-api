import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import * as ts from "typescript";
import { describe, expect, test, vi } from "vitest";
import { generateApi } from "../src/index.js";
import { typecheckGeneratedOutput } from "./typecheck-generated-output.js";

const names = [
  "log-level",
  "log level",
  "123body",
  "123",
  "class",
  "default",
  "await",
  "yield",
  "implements",
  "eval",
  "arguments",
  "payload",
  "snake_case",
  "$payload",
  "_payload",
  "type",
  "async",
  "日本語",
];

function bodySpec(bodyNames = names, pathNames: string[] = []) {
  return {
    swagger: "2.0",
    info: { title: "Body argument names", version: "1" },
    consumes: ["application/json"],
    paths: Object.fromEntries(
      bodyNames.map((name, index) => [
        `/items/${index}${pathNames.map((part) => `/{${part}}`).join("")}`,
        {
          post: {
            operationId: `update${index}`,
            parameters: [
              ...pathNames.map((part) => ({
                name: part,
                in: "path",
                required: true,
                type: "string",
              })),
              {
                name,
                in: "body",
                required: true,
                schema: {
                  type: "object",
                  properties: { "log-level": { type: "string" } },
                },
              },
            ],
            responses: { "204": { description: "No content" } },
          },
        },
      ]),
    ),
  };
}

describe.each([
  { httpClientType: "fetch", modular: false },
  { httpClientType: "fetch", modular: true },
  { httpClientType: "axios", modular: false },
  { httpClientType: "axios", modular: true },
] as const)("$httpClientType with modular=$modular", (options) => {
  test("replaces invalid body identifiers and preserves valid names", async () => {
    const { files } = await generateApi({
      ...options,
      spec: bodySpec(),
      silent: true,
    });
    const content = files.map((file) => file.fileContent).join("\n");
    for (const [index, name] of names.entries()) {
      const argument = index < 11 ? "data" : name;
      expect(content).toMatch(
        new RegExp(
          `update${index}\\s*[:=]\\s*\\(\\s*${argument.replaceAll("$", "\\$")}:`,
        ),
      );
      expect(content).toContain(`body: ${argument},`);
    }
    expect(content).toContain('"log-level"?: string;');
    for (const file of files) {
      expect(
        ts.transpileModule(file.fileContent, {
          fileName: `${file.fileName}.ts`,
          reportDiagnostics: true,
        }).diagnostics,
      ).toEqual([]);
    }
    if (options.httpClientType === "fetch" && !options.modular) {
      const tmpRoot = await fs.mkdtemp(
        path.join(os.tmpdir(), "sta-body-name-"),
      );
      try {
        await typecheckGeneratedOutput(content, { tmpRoot });
      } finally {
        await fs.rm(tmpRoot, { recursive: true, force: true });
      }
    }
  });
});

test("resolves escaped identifiers by their decoded names", async () => {
  const { files } = await generateApi({
    silent: true,
    spec: bodySpec(
      ["\\u0061", "\\u0065val", "cl\\u0061ss", "\\u0069d", "\\u0070arams"],
      ["id"],
    ),
  });
  const content = files[0]?.fileContent ?? "";
  expect(content).toContain("body: \\u0061,");
  expect(content.match(/body: data,/g)).toHaveLength(3);
  expect(content).toContain("body: \\u0070arams,");
  expect(content).toContain("requestParams: RequestParams = {}");
});

test.each([false, true])(
  "avoids path and query collisions with extraction=%s",
  async (extractRequestParams) => {
    const spec = bodySpec(
      ["log-level", "query", "params"],
      ["data", "body", "reqBody"],
    );
    for (const route of Object.values(spec.paths)) {
      route.post.parameters.push({
        name: "page",
        in: "query",
        required: true,
        type: "string",
      });
    }
    const { files } = await generateApi({
      spec,
      extractRequestParams,
      silent: true,
    });
    const content = files[0]?.fileContent ?? "";
    expect(content).toContain("body: data1,");
    expect(content).toContain("body: query1,");
    expect(content).toContain("body: params,");
    expect(content).toContain("requestParams: RequestParams = {}");
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "sta-body-name-"));
    try {
      await typecheckGeneratedOutput(content, { tmpRoot });
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  },
);

test("serialises original body fields in the generated JavaScript client", async () => {
  const output = await fs.mkdtemp(path.join(os.tmpdir(), "sta-body-name-"));
  try {
    await generateApi({
      output,
      spec: bodySpec(["log-level"]),
      toJS: true,
      silent: true,
    });
    const { Api } = await import(
      pathToFileURL(path.join(output, "Api.js")).href
    );
    const customFetch = vi.fn(async () => new Response(null, { status: 204 }));
    const api = new Api({ customFetch });
    await api.items.update0({ "log-level": "debug" });
    expect(customFetch).toHaveBeenCalledWith(
      "/items/0",
      expect.objectContaining({ body: '{"log-level":"debug"}' }),
    );
  } finally {
    await fs.rm(output, { recursive: true, force: true });
  }
});
