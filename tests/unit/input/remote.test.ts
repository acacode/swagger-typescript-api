import { describe, expect, it } from "vitest";

import { listen } from "../../http.ts";
import { read, withReference } from "./helpers.ts";

const remote = (url: string) => ({ kind: "url", url }) as const;

describe("remote sources", () => {
  it.each([
    { servers: [{}], paths: { "/ping": { get: {} } } },
    { paths: { "/ping": { servers: [{}], get: {} } } },
    { paths: { "/ping": { get: { servers: [{}] } } } },
  ])(
    "does not replace a malformed server with the document origin (%#)",
    async (spec) => {
      const { operations } = await read({
        source: {
          kind: "document",
          baseUri: "https://docs.example.com/openapi.json",
          value: { openapi: "3.1.0", ...spec },
        },
      });

      expect(operations.map((op) => op.server)).toStrictEqual([undefined]);
    }
  );

  it("respects server precedence even when an override is malformed", async () => {
    const valid = [{ url: "./v2" }];

    const { operations } = await read({
      source: {
        kind: "document",
        baseUri: "https://docs.example.com/openapi.json",
        value: {
          openapi: "3.1.0",
          servers: [{ url: "/root" }],
          paths: {
            "/bad-operation": { servers: valid, get: { servers: [{}] } },
            "/bad-path": { servers: [{ url: 42 }], get: {} },
            "/bad-list": { get: { servers: { "0": { url: "./v2" } } } },
            "/override": { servers: [{}], get: { servers: valid } },
            "/inherit": { servers: valid, get: { servers: [] } },
          },
        },
      },
    });

    expect(operations.map((op) => op.server)).toStrictEqual([
      undefined,
      undefined,
      undefined,
      "https://docs.example.com/v2",
      "https://docs.example.com/v2",
    ]);
  });

  it("resolves an empty servers list against the final document URL", async () => {
    const operation = { responses: { 204: { description: "Done" } } };

    const api = await listen(() =>
      Response.json({
        openapi: "3.0.4",
        servers: [],
        paths: {
          "/default": { get: operation },
          "/explicit": { get: operation, servers: [{ url: "./v2" }] },
        },
      })
    );

    const entry = await listen(() =>
      Response.redirect(new URL("/docs/schema?token=private", api))
    );

    const { operations } = await read(
      { source: remote(entry.href), references: "allow-list" },
      { origins: [api.origin] }
    );

    expect(operations.map((op) => op.server)).toStrictEqual([
      api.href,
      new URL("/docs/v2", api).href,
    ]);
  });

  it("partitions the cache per call and follows references against the final URL", async () => {
    const requests: string[] = [];

    const server = await listen(({ pathname: route }, request) => {
      const token = request.headers.authorization ?? null;
      requests.push(`${route} ${token}`);

      switch (route) {
        case "/entry": {
          return new Response(null, {
            status: 302,
            headers: { location: "/v1/root.yaml" },
          });
        }

        case "/v1/root.yaml": {
          return new Response(`
openapi: 3.1.0
components:
  schemas:
    A: { $ref: "./models.json#/A" }
    B: { $ref: "models.json#/B" }
    Data:
      example: { $ref: "/do-not-fetch" }
      default: { $ref: "/also-ignored" }
      x-extension: { $ref: "/unused" }
`);
        }

        case "/v1/models.json": {
          return Response.json({ A: { const: token }, B: { type: "number" } });
        }

        default: {
          return new Response(null, { status: 404 });
        }
      }
    });

    const source = remote(new URL("/entry", server).href);

    const results = await Promise.all(
      ["left", "right"].map(async (authorization) => {
        const { graph } = await read(
          { source },
          { headers: { authorization } }
        );

        return graph.resolve(graph.root, "./models.json#/A").value;
      })
    );

    expect(results).toStrictEqual([{ const: "left" }, { const: "right" }]);
    expect(requests.toSorted()).toStrictEqual([
      "/entry left",
      "/entry right",
      "/v1/models.json left",
      "/v1/models.json right",
      "/v1/root.yaml left",
      "/v1/root.yaml right",
    ]);
  });

  it("checks each redirect, forwards headers only to the original origin and rejects remote file reads", async () => {
    const credentials: (string | null)[] = [];

    const other = await listen((url, request) => {
      credentials.push(request.headers.authorization ?? null);

      return Response.json(
        url.pathname === "/local"
          ? { $ref: "file:///tmp/secret.yaml" }
          : { type: "boolean" }
      );
    });

    const server = await listen(({ pathname }) => {
      if (pathname === "/jump") {
        return new Response(null, {
          status: 307,
          headers: { location: new URL("/model", other).href },
        });
      }

      return Response.json(
        withReference(
          pathname === "/root" ? "/jump" : new URL("/local", other).href
        )
      );
    });

    const source = remote(new URL("/root", server).href);

    const access = {
      headers: { authorization: "private" },
      origins: [other.origin],
      roots: ["/"],
    };

    await expect(read({ source }, access)).rejects.toMatchObject({
      code: "REF_DENIED",
    });
    expect(credentials).toStrictEqual([]);
    const { graph } = await read({ source, references: "allow-list" }, access);
    expect(graph.resolve(graph.root, "/jump").value).toStrictEqual({
      type: "boolean",
    });
    expect(credentials).toStrictEqual([null]);
    await expect(
      read({ source: remote(server.href), references: "allow-list" }, access)
    ).rejects.toMatchObject({ code: "REF_DENIED" });
  });

  it("bounds redirects and strips query credentials from diagnostics", async () => {
    const server = await listen(
      (url) =>
        new Response(null, { status: 302, headers: { location: url.href } })
    );

    const source = remote(new URL("/root?token=hidden", server).href);
    await expect(read({ source })).rejects.toMatchObject({
      code: "INPUT_REDIRECT",
      source: { uri: new URL("/root", server).href, pointer: "" },
    });
    const signal = AbortSignal.abort("cancel");
    await expect(read({ source }, { signal })).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("aborts an in-flight load and bounds a chain of distinct resources", async () => {
    const controller = new AbortController();

    const server = await listen(({ pathname }) => {
      if (pathname === "/cancel") {
        controller.abort("interrupted");
      }

      const number = Number(pathname.slice(1));

      return Response.json(
        number === 0 ? withReference("/1") : { $ref: `/${number + 1}` }
      );
    });

    await expect(
      read(
        { source: remote(new URL("/cancel", server).href) },
        { signal: controller.signal }
      )
    ).rejects.toMatchObject({ name: "AbortError" });
    await expect(read({ source: remote(server.href) })).rejects.toMatchObject({
      code: "INPUT_LIMIT",
    });
  });
});
