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

  test("modular", async () => {
    await generateApi({
      fileName: "schema",
      input: path.resolve(import.meta.dirname, "schema.json"),
      output: tmpdir,
      silent: true,
      // @ts-expect-error: fixed in 13.2.8
      modular: true,
    });

    const api = await fs.readFile(path.join(tmpdir, "Api.ts"), {
      encoding: "utf8",
    });

    const dataContracts = await fs.readFile(
      path.join(tmpdir, "data-contracts.ts"),
      {
        encoding: "utf8",
      },
    );

    expect(api).toMatchSnapshot("api");
    expect(dataContracts).toMatchSnapshot("dataContracts");
  });

  test("keeps the root endpoint alongside named modules", async () => {
    const operation = (operationId: string) => ({
      get: { operationId, responses: { "200": { description: "OK" } } },
    });
    await generateApi({
      spec: {
        openapi: "3.0.0",
        info: { title: "Example", version: "1" },
        paths: {
          "/": operation("getRoot"),
          "/common/status": operation("getStatus"),
        },
      },
      output: tmpdir,
      modular: true,
      generateRouteTypes: true,
      silent: true,
    });

    const client = await fs.readFile(path.join(tmpdir, "Common.ts"), "utf8");
    const routes = await fs.readFile(
      path.join(tmpdir, "CommonRoute.ts"),
      "utf8",
    );
    expect(client).toContain("getRoot =");
    expect(client).toContain("getStatus =");
    expect(routes).toContain("namespace GetRoot");
    expect(routes).toContain("namespace GetStatus");
  });
});
