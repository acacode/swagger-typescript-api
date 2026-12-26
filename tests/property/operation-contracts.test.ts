import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { assert, describe, expect, it, vi } from "vitest";

import type { Plugin } from "../../src/index.ts";
import type {
  ClientOptions,
  RequestInput,
  WireResult,
} from "../../src/runtime/types.ts";
import { compileConsumer, compileExample, writeClient } from "../consumer.ts";
import { doc, pets } from "../support.ts";

const info = { title: "Contract", version: "1" };
const responses = { 200: { description: "Done" } };
const schema = { type: "string" };
const baseUrl = "https://example.test";
const text = gs.text({ alphabet: "ab09#&%+= ?@é水/", maxSize: 16 });

type Operation = (input: RequestInput) => Promise<WireResult>;

async function operations<Group extends string, Name extends string>(
  directory: string
) {
  const { createClient } = await vi.importActual<{
    createClient: (
      options: ClientOptions
    ) => Record<Group, Record<Name, Operation>>;
  }>(pathToFileURL(join(directory, "index.ts")).href);

  return createClient;
}

const withBody = (operationId: string, required: boolean) => ({
  operationId,
  tags: ["api"],
  parameters: [{ name: "mode", in: "query", schema }],
  requestBody: { required, content: { "application/json": { schema } } },
  responses,
});

const find = (operationId: string, path: string, query: string) => ({
  get: {
    operationId,
    tags: ["api"],
    parameters: [
      { name: path, in: "path", required: true, schema },
      { name: query, in: "query", schema },
    ],
    responses,
  },
});

describe("Generated operation contracts", () => {
  it("decodes Swagger XLSX success and error responses as Blob", async () => {
    const xlsx =
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

    const result = await pets({
      source: { kind: "file", path: "tests/spec/binary-produces/schema.json" },
    });

    const directory = await writeClient(result);

    const createClient = await operations<"reports", "getReportExport">(
      directory
    );

    async function check(status: number, bytes: Uint8Array<ArrayBuffer>) {
      const headers = { "Content-Type": xlsx };

      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(new Response(bytes, { status, headers }));

      const client = createClient({ baseUrl, fetch });

      const reply = await client.reports.getReportExport({
        query: { period: "2026" },
      });

      assert(
        reply.body.kind === "decoded",
        `XLSX response at HTTP ${status} was ${reply.body.kind}`
      );
      expect(reply).toMatchObject({
        match: status === 200 ? "200" : "default",
        status,
        ok: status === 200,
        body: { kind: "decoded", contentType: xlsx },
      });
      assert.instanceOf(reply.body.data, Blob);
      expect(new Uint8Array(await reply.body.data.arrayBuffer())).toStrictEqual(
        bytes
      );
    }

    for (const status of [200, 418]) {
      await check(status, new Uint8Array([0, 255, 254, 1]));
    }

    await compileExample(
      directory,
      `
        const reply = await api.createClient().reports.getReportExport({ query: { period: "2026" } });
        if (reply.match === "200" && reply.body.kind === "decoded") {
          type Success = Assert<Equal<typeof reply.body.data, Blob>>;
          const /*TS2322*/text/*end*/: string = reply.body.data;
        }
        if (reply.match === "default" && reply.body.kind === "decoded") {
          type Failure = Assert<Equal<typeof reply.body.data, Blob>>;
        }
      `
    );

    await new Hegel(async (tc) => {
      const bytes = new Uint8Array(tc.draw(gs.binary({ maxSize: 256 })));
      const error = gs.integers({ minValue: 400, maxValue: 599 });
      await check(tc.draw(gs.oneOf(gs.just(200), error)), bytes);
    })
      .settings({ testCases: 32 })
      .databaseKey("sta.swagger.xlsx")
      .run();
  });

  it("keeps the request body required with an optional query", async () => {
    const paths = {
      "/submit": { post: withBody("submit", true) },
      "/draft": { post: withBody("draft", false) },
    };

    const result = await pets({
      source: doc({ openapi: "3.0.3", info, paths }),
    });

    const directory = await writeClient(result);
    await compileExample(
      directory,
      `
        const { submit, draft } = api.createClient().api;
        submit({ body: "send" });
        submit({ body: "send", query: { mode: "fast" } });
        submit(/*TS2741*/{ query: { mode: "fast" } }/*end*/);
        submit(/*TS2741*/{}/*end*/);
        draft({ query: { mode: "fast" } });
        draft({});
      `
    );

    const createClient = await operations<"api", "submit" | "draft">(directory);

    async function check(body: string, mode: string) {
      const sent: string[][] = [];

      const { submit, draft } = createClient({
        baseUrl,
        async fetch(message) {
          const request = new Request(message);
          sent.push([request.url, await request.text()]);

          return new Response();
        },
      }).api;

      const query = { mode };
      await submit({ body });
      await submit({ body, query });
      await expect(submit({ query })).rejects.toThrow(
        new TypeError("Missing request body")
      );
      await draft({ query });

      const suffix = `?mode=${encodeURIComponent(mode)}`;
      expect(sent).toStrictEqual([
        [`${baseUrl}/submit`, JSON.stringify(body)],
        [`${baseUrl}/submit${suffix}`, JSON.stringify(body)],
        [`${baseUrl}/draft${suffix}`, ""],
      ]);
    }

    await check("send", "fast");
    await new Hegel(async (tc) => {
      await check(tc.draw(text), tc.draw(text));
    })
      .settings({ testCases: 32 })
      .databaseKey("sta.operation.optional-query")
      .run();
  });

  it("omits optional GET and HEAD bodies only for Fetch after plugin edits", async () => {
    const source = doc({
      openapi: "3.0.3",
      info,
      paths: {
        "/items": {
          get: withBody("read", false),
          head: withBody("send", false),
          post: withBody("check", false),
        },
      },
    });

    const plugins: Plugin[] = [
      {
        name: "swapHeadAndPost",
        transformOperation({ method }) {
          if (method === "get") {
            return {};
          }

          return { method: method === "post" ? "head" : "post" };
        },
      },
    ];

    const contracts = await pets({ source, plugins, client: false });
    expect(contracts.diagnostics).toStrictEqual([]);
    await compileConsumer(
      contracts,
      `
        type Read = Assert<Equal<api.ReadInput["body"], string | undefined>>;
        type Check = Assert<Equal<api.CheckInput["body"], string | undefined>>;
      `
    );

    const result = await pets({ source, plugins });
    expect(result.diagnostics).toMatchObject(
      ["get", "post"].map((method) => ({
        code: "INPUT_OPERATION",
        severity: "warning",
        source: { pointer: `/paths/~1items/${method}` },
      }))
    );
    const directory = await writeClient(result);
    await compileExample(
      directory,
      `
        const { read, check, send } = api.createClient().api;
        read();
        check({ query: { mode: "fast" } });
        read({ /*TS2353*/body/*end*/: "filter" });
        check({ /*TS2353*/body/*end*/: "filter" });
        check({ /*TS2353*/contentType/*end*/: "application/json" });
        send({ body: "filter" });
      `
    );

    const createClient = await operations<"api", "read" | "check" | "send">(
      directory
    );

    const sent: string[][] = [];

    const { read, check, send } = createClient({
      baseUrl,
      async fetch(message) {
        const request = new Request(message);
        sent.push([request.method, request.url, await request.text()]);

        return new Response();
      },
    }).api;

    for (const call of [read, check]) {
      await call({ query: { mode: "fast" } });
      await expect(call({ body: "filter" })).rejects.toThrow(TypeError);
      await expect(call({ body: null })).rejects.toThrow(TypeError);
      await expect(call({ contentType: "application/json" })).rejects.toThrow(
        TypeError
      );
    }

    await send({ body: "filter" });
    expect(sent).toStrictEqual([
      ["GET", `${baseUrl}/items?mode=fast`, ""],
      ["HEAD", `${baseUrl}/items?mode=fast`, ""],
      ["POST", `${baseUrl}/items`, '"filter"'],
    ]);
  });

  it("preserves dotted path and query names", async () => {
    const paths = {
      "/item/{truck.id}": find("find", "truck.id", "query.id"),
      "/same/{truck.id}": find("same", "truck.id", "truck.id"),
      "/deep/{owner.truck.id}": find(
        "deep",
        "owner.truck.id",
        "owner.truck.name"
      ),
    };

    const result = await pets({
      source: doc({ openapi: "3.0.3", info, paths }),
    });

    const directory = await writeClient(result);
    await compileExample(
      directory,
      `
        const { find, same, deep } = api.createClient().api;
        find({ path: { "truck.id": "x" } });
        find({ path: { "truck.id": "x/y" }, query: { "query.id": "a b" } });
        find({ path: { /*TS2561*/truck_id/*end*/: "x" } });
        find({ path: { "truck.id": "x" }, query: { /*TS2561*/query_id/*end*/: "a" } });
        same({ path: { "truck.id": "x" }, query: { "truck.id": "y" } });
        deep({ path: { "owner.truck.id": "x" }, query: { "owner.truck.name": "y" } });
      `
    );

    const createClient = await operations<"api", "find" | "same" | "deep">(
      directory
    );

    async function check(path: string, query: string) {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(new Response());

      const client = createClient({ baseUrl, fetch });
      const truck = { "truck.id": path };
      await client.api.find({ path: truck, query: { "query.id": query } });
      await client.api.same({ path: truck, query: { "truck.id": query } });
      await client.api.deep({
        path: { "owner.truck.id": path },
        query: { "owner.truck.name": query },
      });

      const urls = fetch.mock.calls.map(
        ([message]) => new Request(message).url
      );

      const p = encodeURIComponent(path);
      const q = encodeURIComponent(query);
      expect(urls).toStrictEqual([
        `${baseUrl}/item/${p}?query.id=${q}`,
        `${baseUrl}/same/${p}?truck.id=${q}`,
        `${baseUrl}/deep/${p}?owner.truck.name=${q}`,
      ]);
    }

    await check("x/y?#", "a b&+");
    await new Hegel(async (tc) => {
      await check(`p${tc.draw(text)}`, `q${tc.draw(text)}`);
    })
      .settings({ testCases: 32 })
      .databaseKey("sta.operation.dotted-parameters")
      .run();
  });
});
