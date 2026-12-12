import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { generateApi } from "../../../src/index.js";

describe("basic", async () => {
  let tmpdir = "";

  beforeAll(async () => {
    tmpdir = await fs.mkdtemp(path.join(os.tmpdir(), "swagger-typescript-api"));
  });

  afterAll(async () => {
    await fs.rm(tmpdir, { recursive: true });
  });

  test("--disable-format-route-names preserves underscores in operationId", async () => {
    await generateApi({
      fileName: "schema",
      input: path.resolve(import.meta.dirname, "schema.json"),
      output: tmpdir,
      silent: true,
      disableFormatRouteNames: true,
    });

    const content = await fs.readFile(path.join(tmpdir, "schema.ts"), {
      encoding: "utf8",
    });

    // Issue #371: sample_getInfo must stay sample_getInfo, not sampleGetInfo
    expect(content).toContain("sample_getInfo:");
    expect(content).not.toContain("sampleGetInfo:");
    // Invalid identifiers still fall back to camelCase
    expect(content).toContain("hyphenOperation:");
    expect(content).toContain('"123GetInfo"');
    expect(content).toMatchSnapshot();
  });

  test("allowSpecialCharacter alias preserves underscores in operationId", async () => {
    await generateApi({
      fileName: "schema-alias",
      input: path.resolve(import.meta.dirname, "schema.json"),
      output: tmpdir,
      silent: true,
      allowSpecialCharacter: true,
    });

    const content = await fs.readFile(path.join(tmpdir, "schema-alias.ts"), {
      encoding: "utf8",
    });

    expect(content).toContain("sample_getInfo:");
    expect(content).not.toContain("sampleGetInfo:");
  });

  test("preserves Unicode valid-identifier operationId", async () => {
    await generateApi({
      fileName: "schema-unicode",
      spec: {
        openapi: "3.0.0",
        info: { title: "disableFormatRouteNames", version: "1.0.0" },
        paths: {
          "/reference": {
            get: {
              operationId: "référence_getInfo",
              responses: {
                "200": {
                  description: "ok",
                  content: {
                    "application/json": {
                      schema: {
                        type: "object",
                        properties: { name: { type: "string" } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      output: tmpdir,
      silent: true,
      disableFormatRouteNames: true,
    });

    const content = await fs.readFile(path.join(tmpdir, "schema-unicode.ts"), {
      encoding: "utf8",
    });

    expect(content).toContain("référence_getInfo:");
    expect(content).not.toContain('"référence_getInfo"');
  });

  test("preserved operationIds that PascalCase-collide get unique route-type namespaces", async () => {
    const response = (queryName: string) => ({
      description: "ok",
      content: {
        "application/json": {
          schema: {
            type: "object",
            properties: { [queryName]: { type: "string" } },
          },
        },
      },
    });
    await generateApi({
      fileName: "schema-collision",
      spec: {
        openapi: "3.0.0",
        info: { title: "disableFormatRouteNames", version: "1.0.0" },
        paths: {
          "/sample/a": {
            get: {
              operationId: "sample_getInfo",
              parameters: [
                {
                  name: "id",
                  in: "path",
                  required: true,
                  schema: { type: "string" },
                },
              ],
              responses: { "200": response("a") },
            },
          },
          "/sample/b": {
            get: {
              operationId: "sampleGetInfo",
              parameters: [
                {
                  name: "id",
                  in: "path",
                  required: true,
                  schema: { type: "string" },
                },
              ],
              responses: { "200": response("b") },
            },
          },
        },
      },
      output: tmpdir,
      silent: true,
      disableFormatRouteNames: true,
      generateRouteTypes: true,
    });

    const content = await fs.readFile(
      path.join(tmpdir, "schema-collision.ts"),
      { encoding: "utf8" },
    );

    // Method names stay preserved/distinct ...
    expect(content).toContain("sample_getInfo:");
    expect(content).toContain("sampleGetInfo:");
    // ... but the generated type namespaces must not both be SampleGetInfo,
    // otherwise the merged namespaces redeclare RequestParams etc.
    const namespaces = [...content.matchAll(/export namespace (\w+)/g)].map(
      (m) => m[1],
    );
    const routeNamespaces = namespaces.filter((n) =>
      n.startsWith("SampleGetInfo"),
    );
    expect(new Set(routeNamespaces).size).toBe(routeNamespaces.length);
    expect(routeNamespaces).toContain("SampleGetInfo");
    expect(routeNamespaces).toContain("SampleGetInfo2");
  });

  test("default behavior camelCases operationId", async () => {
    await generateApi({
      fileName: "schema-default",
      input: path.resolve(import.meta.dirname, "schema.json"),
      output: tmpdir,
      silent: true,
    });

    const content = await fs.readFile(path.join(tmpdir, "schema-default.ts"), {
      encoding: "utf8",
    });

    expect(content).toContain("sampleGetInfo:");
    expect(content).not.toContain("sample_getInfo:");
  });
});
