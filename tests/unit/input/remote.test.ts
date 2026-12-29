import { describe, expect, it } from "vitest";

import { listen } from "../../http.ts";
import { read, withReference } from "./helpers.ts";

const remote = (url: string) => ({ kind: "url", url }) as const;

describe("remote sources", () => {
  it("reports an external webhook even when its name starts with x-", async () => {
    const server = await listen(() => Response.json({ post: {} }));

    const value = {
      openapi: "3.1.2",
      webhooks: { "x-updated": { $ref: "/events" } },
    };

    const { operations, diagnostics } = await read({
      source: { kind: "document", value, baseUri: server.href },
    });

    expect(operations).toStrictEqual([]);
    expect(diagnostics).toMatchObject([
      {
        code: "INPUT_WEBHOOK",
        source: { uri: new URL("/events", server).href, pointer: "/post" },
      },
    ]);
  });

  it("remembers intermediate redirects when the destination was already loaded", async () => {
    const seen: string[] = [];

    const server = await listen((url) => {
      seen.push(url.pathname);

      if (url.pathname === "/schema") {
        return Response.json({ type: "string" });
      }

      const target = url.pathname === "/first" ? "/second" : "/schema";

      return Response.redirect(new URL(target, url));
    });

    const schemas = {
      A: { $ref: "/schema" },
      B: { $ref: "/first" },
      C: { $ref: "/second" },
    };

    const value = { openapi: "3.1.0", components: { schemas } };

    const { graph } = await read({
      source: { kind: "document", value, baseUri: server.href },
    });

    const original = graph.resolve(graph.root, "/schema");

    expect(graph.resolve(graph.root, "/first")).toBe(original);
    expect(graph.resolve(graph.root, "/second")).toBe(original);
    expect(seen).toStrictEqual(["/schema", "/first", "/second"]);
  });

  it("applies the five-redirect limit even for a cached destination", async () => {
    const server = await listen((url) => {
      const step = Number(url.pathname.slice(1));

      return step === 0
        ? Response.json({ type: "string" })
        : Response.redirect(new URL(`/${step - 1}`, url));
    });

    const load = async (count: number) => {
      const schemas = { A: { $ref: "/0" }, B: { $ref: `/${count}` } };
      const value = { openapi: "3.1.0", components: { schemas } };

      return await read({
        source: { kind: "document", value, baseUri: server.href },
      });
    };

    await expect(load(5)).resolves.toMatchObject({ diagnostics: [] });
    await expect(load(6)).rejects.toMatchObject({
      code: "INPUT_REDIRECT",
      source: { pointer: "/components/schemas/B/$ref" },
    });
  });

  it("uses the original headers and allowed origins for the entire read", async () => {
    const received: string[] = [];
    const models = await listen(() => Response.json({ type: "string" }));

    const entry = await listen(({ pathname }, request) => {
      received.push(request.headers["x-version"]?.toString() ?? "missing");

      return Response.json(
        pathname === "/" ? withReference("/model") : { $ref: models.href }
      );
    });

    const origins = [models.origin];
    const headers = new Headers({ "x-version": "first" });

    const pending = read(
      { source: remote(entry.href), references: "allow-list" },
      { origins, headers }
    );

    origins.length = 0;
    headers.set("x-version", "second");

    await expect(pending).resolves.toMatchObject({ diagnostics: [] });
    expect(received).toStrictEqual(["first", "first"]);
  });

  it("reads a header getter once and uses it for each document", async () => {
    const received: string[] = [];

    const entry = await listen(({ pathname }, request) => {
      received.push(request.headers["x-version"]?.toString() ?? "missing");

      return Response.json(
        pathname === "/" ? withReference("/model") : { type: "integer" }
      );
    });

    let reads = 0;

    const headers = {
      get "x-version"() {
        reads += 1;

        return String(reads);
      },
    };

    await read({ source: remote(entry.href) }, { headers });
    expect(received).toStrictEqual(["1", "1"]);
    expect(reads).toBe(1);
  });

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
            "/inherit": { servers: valid, get: {} },
            "/reset-operation": { servers: valid, get: { servers: [] } },
            "/reset-path": { servers: [], get: {} },
            "/from-root": { get: {} },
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
      "https://docs.example.com/",
      "https://docs.example.com/",
      "https://docs.example.com/root",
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

  it("resets servers against the document that declares the empty list", async () => {
    const referenced = await listen(() =>
      Response.json({ get: { servers: [] } })
    );

    const { operations } = await read(
      {
        source: {
          kind: "document",
          baseUri: new URL("openapi.json", import.meta.url).href,
          value: {
            openapi: "3.1.2",
            servers: [{ url: "https://parent.example.test/v2" }],
            paths: {
              "/local": { get: { servers: [] } },
              "/external": { $ref: new URL("/paths/item", referenced).href },
            },
          },
        },
        references: "allow-list",
      },
      { origins: [referenced.origin] }
    );

    expect(operations.map((op) => op.server)).toStrictEqual([
      undefined,
      referenced.href,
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

  it.each([
    ["https://example.test/models", "INPUT_ORIGIN"],
    ["https://example.test/?version=1", "INPUT_ORIGIN"],
    ["file:///models", "INPUT_ORIGIN"],
    ["ftp://example.test", "INPUT_URI"],
    ["relative", "INPUT_URI"],
  ])("rejects %s as a reference origin", async (origin, code) => {
    const source = { kind: "document", value: { openapi: "3.1.0" } } as const;
    await expect(
      read({ source, references: "allow-list" }, { origins: [origin] })
    ).rejects.toMatchObject({ code });
  });

  it.each([
    [
      "JSON",
      '{"Exact":{"const":9.007199254740992e15},"Rounded":{"const":9.007199254740993e15}}',
    ],
    [
      "YAML",
      "Exact: { enum: [0x20000000000000] }\nRounded: { enum: [0x20000000000001] }",
    ],
    [
      "YAML 1.1",
      "%YAML 1.1\n---\nExact: { const: 9_007_199_254_740_992 }\nRounded: { const: 9_007_199_254_740_993 }",
    ],
  ])(
    "rejects only the rounded integer in a referenced %s resource",
    async (_, text) => {
      const server = await listen(() => new Response(text));

      const resolve = async (name: string) =>
        await read({
          source: {
            kind: "document",
            baseUri: server.href,
            value: withReference(`/models#/${name}`),
          },
        });

      await expect(resolve("Exact")).resolves.toMatchObject({
        diagnostics: [],
      });
      await expect(resolve("Rounded")).rejects.toMatchObject({
        code: "INPUT_SCHEMA",
        source: { uri: new URL("/models", server).href, pointer: "/Rounded" },
      });
    }
  );

  it.each([
    [302, null],
    [307, ""],
    [404, "/unexpected"],
  ] as const)(
    "reports HTTP %i on an external reference without following it",
    async (status, location) => {
      const seen: string[] = [];

      const server = await listen(({ pathname }) => {
        seen.push(pathname);

        return pathname === "/"
          ? Response.json(withReference("/model?version=1"))
          : Response.json(
              { type: "string" },
              {
                status,
                headers: location === null ? {} : { location },
              }
            );
      });

      const result = read({ source: remote(server.href) });
      await expect(result).rejects.toThrow(String(status));
      await expect(result).rejects.toMatchObject({
        code: "INPUT_HTTP",
        source: { uri: new URL("/model", server).href, pointer: "" },
      });
      expect(seen).toStrictEqual(["/", "/model"]);
    }
  );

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

  it("aborts an in-flight load and rejects the 129th distinct resource", async () => {
    const controller = new AbortController();

    const server = await listen(({ pathname }) => {
      if (pathname === "/cancel") {
        controller.abort("interrupted");
      }

      const number = Number(pathname.slice(1));

      if (number === 128) {
        return Response.json({ type: "string" });
      }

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
      source: { uri: new URL("/127", server).href, pointer: "/$ref" },
    });
  });
});
