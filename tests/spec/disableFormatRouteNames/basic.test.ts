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
