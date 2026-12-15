import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { assert, describe, expect, it, vi } from "vitest";

import { writeFiles } from "../../src/index.ts";
import type {
  ClientOptions,
  Decoded,
  HttpCase,
} from "../../src/runtime/fetch.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
import { profiles, rowsDocument } from "./equivalence.ts";
import { validationIssues } from "./issues.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";

interface Row {
  id: number;
  name: string;
}

type Result = HttpCase<string, number, Decoded<string, Row>>;

type CreateClient = (options: ClientOptions) => {
  rows: {
    save(input: {
      path: { batch: string };
      query: { value: string };
      body: Row;
    }): Promise<Result>;
  };
};

const batches = { Plain: "A", Escaped: "水/1" };
const queries = { Simple: "ok", Reserved: "é %+&" };

const paths = new Map([
  ["/rows/A", "Plain"],
  ["/rows/%E6%B0%B4%2F1", "Escaped"],
]);

const searches = new Map([
  ["?value=ok", "Simple"],
  ["?value=%C3%A9%20%25%2B%26", "Reserved"],
]);

function* scenarios() {
  for (const [batch, path] of Object.entries(batches)) {
    for (const [query, value] of Object.entries(queries)) {
      for (const id of [-1, 0, 1]) {
        for (const status of [201, 422]) {
          for (const validReply of [true, false]) {
            yield {
              input: { batch, query, id, status, validReply },
              path,
              value,
            };
          }
        }
      }
    }
  }
}

const cases = [...scenarios()];

async function capture(request: Request) {
  const url = new URL(request.url);
  assert.strictEqual(request.method, "POST");
  assert.strictEqual(url.origin, "https://api.example");
  assert.strictEqual(url.hash, "");
  assert.deepEqual([...request.headers.keys()], ["content-type", "x-auth"]);
  const batch = paths.get(url.pathname);
  const query = searches.get(url.search);
  assert.isDefined(batch, url.pathname);
  assert.isDefined(query, url.search);
  const bytes = Buffer.from(await request.arrayBuffer());

  const id = [0, 1].find((candidate) =>
    bytes.equals(Buffer.from(`{"id":${candidate},"name":"水"}`))
  );

  assert.isDefined(id, bytes.toString());

  return {
    batch,
    query,
    id,
    authenticated: request.headers.get("X-Auth") === "secret",
    json: request.headers.get("content-type") === "application/json",
  };
}

function responseBody(reply: Result) {
  expect(reply.match).toBe(String(reply.status));
  expect(reply.headers.get("X-Revision")).toBe("server");

  if (reply.body.kind === "invalid") {
    validationIssues({
      code: "too_small",
      path: ["name"],
      origin: "string",
      minimum: 1,
      inclusive: true,
    })(reply.body);

    return "Invalid";
  }

  assert.strictEqual(reply.body.kind, "decoded");
  expect(reply.body).toStrictEqual({
    kind: "decoded",
    contentType: "application/json",
    data: { id: 7, name: "server" },
  });

  return "Decoded";
}

async function submit(
  createClient: CreateClient,
  { input, path, value }: (typeof cases)[number]
) {
  const hooks: string[] = [];
  let wire: "None" | { Some: Awaited<ReturnType<typeof capture>> } = "None";

  const { rows } = createClient({
    baseUrl: "https://api.example",
    authorize({ operationId, security }) {
      hooks.push("Authorize");
      assert.strictEqual(operationId, "save");
      assert.deepEqual(security, [{ key: [] }]);

      return { key: { headers: { "X-Auth": "secret" } } };
    },
    async fetch(request) {
      hooks.push("Fetch");
      assert.instanceOf(request, Request);
      wire = { Some: await capture(request) };

      return Response.json(
        { id: 7, name: input.validReply ? "server" : "" },
        {
          status: input.status,
          headers: { "X-Revision": "server" },
        }
      );
    },
  });

  let reply: Result;

  try {
    reply = await rows.save({
      path: { batch: path },
      query: { value },
      body: { id: input.id, name: "水" },
    });
  } catch (error) {
    if (
      !(error instanceof TypeError) ||
      input.id !== -1 ||
      error.message !== "Invalid request body"
    ) {
      throw error;
    }

    validationIssues({
      code: "too_small",
      path: ["id"],
      origin: "number",
      minimum: 0,
      inclusive: true,
    })(error);
    assert.isEmpty(hooks);

    return { hooks, wire, outcome: "Rejected" };
  }

  const outcome = { Reply: [reply.status, reply.ok, responseBody(reply)] };

  return { hooks, wire, outcome };
}

const initial = { input: "None", hooks: [], wire: "None", outcome: "Idle" };

describe("Equivalent operations across OpenAPI versions", () => {
  it.each(Object.values(profiles))(
    "exposes the same request and response types in %s",
    async (version) => {
      const result = await pets({ source: doc(rowsDocument(version)) });
      await expect(
        consumerDiagnostics(
          result,
          `
      const save = api.createClient().rows.save;
      const path = { batch: "水/1" };
      const query = { value: "é %+&" };
      const body = { id: 0, name: "水" };
      const result = await save({ path, query, body });
      if (result.match === "201" || result.match === "422") {
        const status: 201 | 422 = result.status;
        if (result.body.kind === "decoded") {
          type Row = Assert<Equal<typeof result.body.data, {id: number; name: string}>>;
        }
      }
      // @ts-expect-error The query parameter is required.
      await save({ path, body });
      // @ts-expect-error Row identifiers are numbers.
      await save({ path, query, body: { ...body, id: "0" } });
    `
        )
      ).resolves.toStrictEqual([]);
    }
  );

  it.each(["operation", "path"])(
    "matches each version and the model with parameters on the %s",
    async (location) => {
      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      const runs = new Map<string, Awaited<ReturnType<typeof submit>>[]>();

      for (const [dialect, version] of Object.entries(profiles)) {
        const directory = await temporaryClientDirectory();
        const source = doc(rowsDocument(version, location === "path"));
        await writeFiles(await pets({ source }), { directory });

        const { createClient } = await vi.importActual<{
          createClient: CreateClient;
        }>(pathToFileURL(join(directory, "index.ts")).href);

        const observed = [];

        for (const scenario of cases) {
          const input = { dialect, ...scenario.input };
          const result = await submit(createClient, scenario);
          observed.push(result);
          trace.push(
            {
              action: "submit",
              args: [input],
              state: { input: { Some: input }, ...result },
            },
            { action: "reset", args: [], state: initial }
          );
        }

        for (const [other, previous] of runs) {
          expect(observed, `${version} vs ${other}`).toStrictEqual(previous);
        }

        runs.set(version, observed);
      }

      await expect(checkAllTransitions("equivalence", trace)).resolves.toBe(
        480
      );
    }
  );
});
