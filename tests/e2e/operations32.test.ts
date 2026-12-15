import { text } from "node:stream/consumers";

import { describe, expect, it } from "vitest";

import type { OperationView, Plugin } from "../../src/index.ts";
import { generateApi, writeFiles } from "../../src/index.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { listen } from "../http.ts";
import { contents, doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
import { runExample } from "./process.ts";

const openapi = "3.2.1";
const responses = { 204: { description: "Done" } };

const requestBody = {
  required: true,
  content: { "application/json": { schema: { type: "integer" } } },
};

const additional = (method: string) =>
  doc({
    openapi,
    paths: {
      "/jobs": {
        additionalOperations: { [method]: { operationId: "run", responses } },
      },
    },
  });

const change = (method: string): Plugin => ({
  apiVersion: 1,
  name: "reroute",
  transformOperation: () => ({ method }),
});

describe("OpenAPI 3.2 HTTP methods", () => {
  it("sends QUERY with a body through a referenced path and retains response summaries", async () => {
    const received: string[] = [];

    const origin = await listen(async (url, request) => {
      received.push(
        [request.method, url.pathname, await text(request)].join(" ")
      );

      return Response.json(3);
    });

    const response = {
      summary: "Shared count",
      description: "Matching jobs",
      content: requestBody.content,
    };

    const query = {
      operationId: "count",
      requestBody,
      responses: {
        200: { $ref: "#/components/responses/Count", summary: "Jobs found" },
      },
    };

    const parameters = [
      { in: "path", name: "id", required: true, schema: { type: "integer" } },
    ];

    const source = doc({
      openapi,
      components: {
        responses: { Count: response },
        pathItems: {
          Base: { parameters, query },
          Jobs: { $ref: "#/components/pathItems/Base" },
        },
      },
      paths: {
        "/jobs/{id}": {
          $ref: "#/components/pathItems/Jobs",
          servers: [{ url: origin.href }],
        },
      },
    });

    const result = await pets({ source });
    expect(contents(result, "contracts.ts")).toMatch(
      /Jobs found\s+\* Matching jobs/u
    );
    expect(contents(result, "contracts.ts")).not.toContain("Shared count");
    expect(contents(result, "jobs.ts")).toContain("@request QUERY:/jobs/{id}");
    const directory = await temporaryClientDirectory();
    await writeFiles(result, { directory });

    const { stdout } = await runExample(
      directory,
      `
      import { createClient } from "./index.ts";
      const reply = await createClient().jobs.count({path: {id:24}, body: 12});
      console.log(reply.match, reply.body.kind, reply.body.data);
    `
    );

    expect(stdout.trim()).toBe("200 decoded 3");
    expect(received).toStrictEqual(["QUERY /jobs/24 12"]);
  });

  it("retains case-sensitive additional methods across a path alias and plugin transforms", async () => {
    const views: OperationView[] = [];

    const base = {
      parameters: [
        { name: "q", in: "query", required: true, schema: { type: "integer" } },
      ],
      additionalOperations: {
        SEARCH: { operationId: "exact", responses },
        Search: { operationId: "mixed", responses },
        patch: { operationId: "lower", responses },
        "M-SEARCH": { operationId: "renamed", responses },
      },
    };

    const source = doc({
      openapi,
      components: { pathItems: { Base: base } },
      paths: { "/jobs": { $ref: "#/components/pathItems/Base" } },
    });

    const plugin: Plugin = {
      apiVersion: 1,
      name: "relabel",
      transformOperation: (op) => ({
        path: "/tasks",
        method: op.operationId === "renamed" ? "ProP-FinD" : op.method,
      }),
      emitExtra({ operations }) {
        views.push(...operations);

        return [];
      },
    };

    const result = await pets({ source, plugins: [plugin] });
    const expected = ["SEARCH", "Search", "patch", "ProP-FinD"];
    expect(views.map((op) => op.wireMethod).toSorted()).toStrictEqual(
      expected.toSorted()
    );
    expect(contents(result, "tasks.ts")).toContain("@request ProP-FinD:/tasks");

    const program = `
      import { createClient } from "./index.ts";
      const {tasks} = createClient({
        baseUrl: "https://example.test",
        fetch: async request => {
          const message = new Request(request);
          console.log(message.method,new URL(message.url).search);
          return new Response(null,{status:204});
        },
      });
      for (const read of [tasks.exact, tasks.mixed, tasks.lower, tasks.renamed]) {
        await read({query:{q:42}});
      }
    `;

    const directory = await temporaryClientDirectory();
    await writeFiles(result, { directory });
    const { stdout } = await runExample(directory, program);
    expect(stdout.trim().split("\n")).toStrictEqual(
      expected.map((method) => `${method} ?q=42`)
    );
    await expect(
      consumerDiagnostics(
        result,
        "api.createClient().tasks.mixed({query:{q:1}});"
      )
    ).resolves.toStrictEqual([]);
  });

  it("distinguishes fixed field names from case-sensitive extension methods in plugin patches", async () => {
    const source = doc({
      openapi,
      paths: { "/jobs": { post: { responses } } },
    });

    const compile = async (method: string) =>
      await generateApi({
        source,
        client: false,
        plugins: [change(method)],
      });

    for (const [method, reason] of [
      ["GET", "Use the get field for GET instead of additionalOperations."],
      [
        "M SEARCH",
        "Expected a valid HTTP method token in additionalOperations.",
      ],
    ] as const) {
      await expect(compile(method)).resolves.toMatchObject({
        ok: false,
        diagnostics: [
          {
            code: "PLUGIN_ERROR",
            message: `Plugin reroute failed. ${reason}`,
            source: { pointer: "/paths/~1jobs/post" },
          },
        ],
      });
    }

    for (const [method, wire] of [
      ["get", "GET"],
      ["Get", "Get"],
      ["PatCh", "PatCh"],
    ] as const) {
      const contracts = await pets({
        source,
        client: false,
        plugins: [change(method)],
      });

      expect(contents(contracts)).toContain(`@request ${wire}:/jobs`);
    }
  });

  it.each(["POST", "QUERY", "", "M SEARCH", "bad/path", "ß", "bad\n"])(
    "rejects the invalid additional method %j even for contracts",
    async (method) => {
      const result = await generateApi({
        source: additional(method),
        client: false,
      });

      expect(result).toMatchObject({
        ok: false,
        diagnostics: [
          {
            code: "INPUT_OPERATION",
            source: {
              pointer: `/paths/~1jobs/additionalOperations/${method.replaceAll("/", "~1")}`,
            },
          },
        ],
      });
    }
  );

  it.each([
    "CONNECT",
    "TraCe",
    "track",
    "gET",
    "hEad",
    "PoST",
    "puT",
    "DElete",
    "Options",
  ])(
    "rejects %s only for Fetch clients and checks plugin results too",
    async (method) => {
      const source = additional(method);
      await expect(
        generateApi({ source, client: false })
      ).resolves.toMatchObject({ ok: true });

      for (const options of [
        { source },
        { source: additional("COPY"), plugins: [change(method)] },
      ]) {
        const result = await generateApi(options);
        expect(result).toMatchObject({
          ok: false,
          diagnostics: [{ code: "INPUT_OPERATION" }],
        });
        expect(result.diagnostics[0]?.message).toContain("--no-client");
      }
    }
  );

  it("keeps the spelling of additional head when a plugin retains its method", async () => {
    const source = additional("head");
    const plugins = [change("head")];
    const contracts = await pets({ source, plugins, client: false });
    expect(contents(contracts)).toContain("@request head:/jobs");
    await expect(generateApi({ source, plugins })).resolves.toMatchObject({
      ok: false,
      diagnostics: [{ code: "INPUT_OPERATION" }],
    });
  });

  it("warns about Swagger TRACE in the input but refuses to introduce it through a plugin", async () => {
    const source = doc({
      swagger: "2.0",
      paths: { "/jobs": { trace: { responses } } },
    });

    const contracts = await pets({ source, client: false });
    expect(contracts.diagnostics).toMatchObject([
      {
        severity: "warning",
        code: "INPUT_LEGACY",
        source: { pointer: "/paths/~1jobs/trace" },
      },
    ]);
    expect(contents(contracts)).toContain("@request TRACE:/jobs");

    const get = doc({
      swagger: "2.0",
      paths: { "/jobs": { get: { responses } } },
    });

    await expect(
      generateApi({ source: get, client: false, plugins: [change("trace")] })
    ).resolves.toMatchObject({
      ok: false,
      diagnostics: [{ code: "PLUGIN_ERROR" }],
    });
  });

  it.each(["3.0.4", "3.1.2"])(
    "keeps 3.2 methods out of %s clients",
    async (version) => {
      const source = doc({
        openapi: version,
        paths: {
          "/jobs": {
            get: { responses },
            query: { responses },
            additionalOperations: { SEARCH: { responses } },
          },
        },
      });

      const observed: string[] = [];
      await pets({
        source,
        plugins: [
          {
            apiVersion: 1,
            name: "observe",
            transformOperation: (op) => {
              observed.push(op.wireMethod);

              return {};
            },
          },
        ],
      });
      expect(observed).toStrictEqual(["GET"]);
      await expect(
        generateApi({ source, plugins: [change("query")] })
      ).resolves.toMatchObject({
        ok: false,
        diagnostics: [{ code: "PLUGIN_ERROR" }],
      });
    }
  );

  it.each(["head", "get"])(
    "checks %s bodies after filtering and rewriting",
    async (method) => {
      const query = { requestBody, responses };
      const source = doc({ openapi, paths: { "/jobs": { [method]: query } } });
      await expect(
        generateApi({ source, client: false })
      ).resolves.toMatchObject({ ok: true });
      await expect(
        generateApi({ source, plugins: [change("query")] })
      ).resolves.toMatchObject({ ok: true });
      await expect(
        generateApi({
          source: doc({ openapi, paths: { "/jobs": { query } } }),
          plugins: [change(method)],
        })
      ).resolves.toMatchObject({
        ok: false,
        diagnostics: [
          {
            code: "INPUT_OPERATION",
            source: { pointer: "/paths/~1jobs/query" },
          },
        ],
      });
      await expect(generateApi({ source })).resolves.toMatchObject({
        ok: false,
        diagnostics: [
          {
            code: "INPUT_OPERATION",
            source: { pointer: `/paths/~1jobs/${method}` },
          },
        ],
      });
    }
  );

  it("checks the platform's spelling of lowercase query before authorisation", async () => {
    const operation = {
      operationId: "run",
      security: [{ access: [] }],
      responses,
    };

    const source = doc({
      openapi,
      components: {
        securitySchemes: { access: { type: "http", scheme: "bearer" } },
      },
      paths: { "/jobs": { additionalOperations: { query: operation } } },
    });

    const result = await pets({ source, plugins: [change("query")] });
    const directory = await temporaryClientDirectory();
    await writeFiles(result, { directory });

    const { stdout } = await runExample(
      directory,
      `
      import {createClient} from "./index.ts";
      const {jobs}=createClient({
        baseUrl:"https://example.test",
        authorize:({method})=>{console.log("auth",method);return {access:{headers:{Authorization:"ok"}}};},
        fetch:async request=>{console.log("send",request.method);return new Response(null,{status:204});}
      });
      try { await jobs.run(); } catch(error) { console.log(error.name,error.message); }
    `
    );

    const observed = new Request("https://example.test", { method: "query" })
      .method;

    expect(stdout.trim()).toBe(
      observed === "query"
        ? "auth query\nsend query"
        : `TypeError Fetch changed the HTTP method query to ${observed}`
    );
  });
});
