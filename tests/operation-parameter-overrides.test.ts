import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test, vi } from "vitest";
import { generateApi } from "../src/index.js";
import type { ParsedRoute } from "../types/index.js";
import { typecheckGeneratedOutput } from "./typecheck-generated-output.js";

function parameterSpec(inheritedRef = false, operationRef = false) {
  const parameters = {
    tenant: {
      name: "tenant",
      in: "path",
      required: true,
      schema: { type: "string" },
    },
    inheritedAlias: { $ref: "#/components/parameters/inheritedGid" },
    inheritedGid: {
      name: "gid",
      in: "path",
      required: true,
      description: "Inherited identifier",
      schema: { type: "string" },
    },
    locale: { name: "locale", in: "query", schema: { type: "string" } },
    inheritedQuery: {
      name: "gid",
      in: "query",
      required: false,
      schema: { type: "string" },
    },
    header: { name: "gid", in: "header", schema: { type: "string" } },
    operationGid: {
      name: "gid",
      in: "path",
      required: true,
      description: "Operation identifier",
      schema: { type: "integer" },
    },
    operationQuery: {
      name: "gid",
      in: "query",
      required: true,
      schema: { type: "integer" },
    },
    verbose: {
      name: "verbose",
      in: "query",
      schema: { type: "boolean" },
    },
  };
  const parameter = (name: keyof typeof parameters, reference: boolean) =>
    reference ? { $ref: `#/components/parameters/${name}` } : parameters[name];
  const responses = { "204": { description: "No content" } };
  return {
    openapi: "3.0.3",
    info: { title: "Parameter overrides", version: "1" },
    components: { parameters },
    paths: {
      "/items/{tenant}/{gid}": {
        parameters: [
          parameter("tenant", inheritedRef),
          parameter("inheritedGid", inheritedRef),
          parameter("locale", inheritedRef),
          parameter("inheritedQuery", inheritedRef),
          parameter("header", inheritedRef),
        ],
        get: {
          operationId: "getItem",
          parameters: [
            parameter("operationGid", operationRef),
            parameter("operationQuery", operationRef),
            parameter("verbose", operationRef),
          ],
          responses,
        },
        post: { operationId: "saveItem", responses },
      },
    },
  };
}

describe.each(["fetch", "axios"] as const)(
  "%s parameter overrides",
  (httpClientType) => {
    test.each([
      { inheritedRef: false, operationRef: false },
      { inheritedRef: true, operationRef: false },
      { inheritedRef: false, operationRef: true },
      { inheritedRef: true, operationRef: true },
    ])(
      "merges inherited reference=$inheritedRef and operation reference=$operationRef",
      async ({ inheritedRef, operationRef }) => {
        const routes: ParsedRoute[] = [];
        const spec = parameterSpec(inheritedRef, operationRef);
        const { files } = await generateApi({
          silent: true,
          httpClientType,
          spec,
          hooks: {
            onCreateRoute(route) {
              routes.push(route);
              return route;
            },
          },
        });
        const inherited = spec.paths["/items/{tenant}/{gid}"].parameters;
        const overrides = spec.paths["/items/{tenant}/{gid}"].get.parameters;
        const get = routes.find((route) => route.raw.operationId === "getItem");
        const save = routes.find(
          (route) => route.raw.operationId === "saveItem",
        );

        expect(get?.raw.parameters).toMatchObject([
          inherited[0],
          overrides[0],
          inherited[2],
          overrides[1],
          inherited[4],
          overrides[2],
        ]);
        expect(save?.raw.parameters).toMatchObject(inherited);
        expect(get?.routeParams?.path).toMatchObject([
          { name: "tenant", type: "string" },
          { name: "gid", type: "integer", description: "Operation identifier" },
        ]);
        expect(get?.routeParams?.query).toMatchObject([
          { name: "locale", type: "string" },
          { name: "gid", type: "integer", required: true },
          { name: "verbose", type: "boolean" },
        ]);
        expect(get?.routeParams?.header).toMatchObject([
          { name: "gid", type: "string" },
        ]);
        const content = files.map((file) => file.fileContent).join("\n");
        expect(content).toMatch(
          /getItem:\s*\(\s*tenant: string,\s*gid: number,/,
        );
        expect(content).toMatch(
          /saveItem:\s*\(\s*tenant: string,\s*gid: string,/,
        );
      },
    );
  },
);

test("compiles and calls an operation overriding a chained parameter reference", async () => {
  const output = await fs.mkdtemp(
    path.join(os.tmpdir(), "swagger-typescript-api-parameter-overrides-"),
  );
  try {
    const spec = parameterSpec(true, true);
    spec.paths["/items/{tenant}/{gid}"].parameters[1] = {
      $ref: "#/components/parameters/inheritedAlias",
    };
    const { files } = await generateApi({ silent: true, spec });
    const content = files[0]?.fileContent ?? "";
    expect(content).toMatch(
      /getItem:\s*\(\s*tenant: string,\s*gid: number,\s*query:/,
    );
    await typecheckGeneratedOutput(content, {
      tmpRoot: output,
    });
    await generateApi({ silent: true, spec, toJS: true, output });
    const { Api } = await import(
      pathToFileURL(path.join(output, "Api.js")).href
    );
    const customFetch = vi.fn(async () => new Response(null, { status: 204 }));
    const api = new Api({ customFetch });

    await api.items.getItem("acme", 42, {
      locale: "en",
      gid: 7,
      verbose: true,
    });

    expect(customFetch).toHaveBeenCalledWith(
      "/items/acme/42?locale=en&gid=7&verbose=true",
      expect.objectContaining({ method: "GET" }),
    );
  } finally {
    await fs.rm(output, { recursive: true, force: true });
  }
});
