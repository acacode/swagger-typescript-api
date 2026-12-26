import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { assert, describe, expect, it, vi } from "vitest";

import * as Sta from "../../src/index.ts";
import type {
  ClientOptions,
  SecurityContext,
} from "../../src/runtime/types.ts";
import { annotate } from "../diagnostics.ts";
import { checkedModules } from "./client.ts";
import { invalidType, validationIssues } from "./issues.ts";
import { observeTags } from "./tags.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";

const methods = {
  Query: "query",
  Get: "get",
  Trace: "trace",
  Search: "SeaRch",
  Connect: "CONNECT",
  Track: "track",
  Folded: "pOsT",
  Duplicate: "QUERY",
  Malformed: "bad/path",
};

const rewrites = {
  Keep: null,
  ToGet: "get",
  ToQuery: "query",
  ToTrace: "trace",
  ToSearch: "SeaRch",
};

const spellings = new Map([
  ["QUERY", "Query"],
  ["GET", "Get"],
  ["TRACE", "Trace"],
  ["SeaRch", "Search"],
  ["CONNECT", "Connect"],
  ["track", "Track"],
  ["pOsT", "Folded"],
]);

function spelling(method: string) {
  const label = spellings.get(method);
  assert.isDefined(label, method);

  return label;
}

const uri = "./api.json#/components/securitySchemes/JobKey";
const api = "https://jobs.example.test";
const key = { type: "apiKey", in: "header", name: "X-Job-Key" } as const;
const access = { type: "http", scheme: "bearer" } as const;

function description(method: string, byUri: boolean, body: boolean) {
  const schema = {
    type: "object",
    properties: { term: { type: "string" } },
    required: ["term"],
  };

  const requestBody = {
    required: true,
    content: { "application/json": { schema } },
  };

  const operation = {
    operationId: "run",
    responses: { 204: { description: "Done" } },
    ...(body && { requestBody }),
    ...(byUri && { security: [{ [uri]: ["operator"] }] }),
  };

  const fixed = ["query", "get", "trace"].includes(method);
  const entry = { [method]: operation };
  const target = fixed ? entry : { additionalOperations: entry };

  const suffix = fixed
    ? method
    : `additionalOperations/${method.replaceAll("/", "~1")}`;

  const source: Sta.Source = {
    kind: "document",
    baseUri: "https://retrieval.example.test/source",
    value: {
      openapi: "3.2.1",
      $self: "https://logical.example.test/spec/api.json",
      security: [{ Access: [] }],
      components: {
        securitySchemes: { Access: access, JobKey: key },
        pathItems: {
          Target: target,
          Jobs: { $ref: "#/components/pathItems/Target" },
        },
      },
      paths: { "/jobs": { $ref: "./api.json#/components/pathItems/Jobs" } },
    },
  };

  return { source, pointer: `/components/pathItems/Target/${suffix}` };
}

async function compile(
  fixture: ReturnType<typeof description>,
  method: string | null,
  client: boolean
) {
  const seen: Sta.OperationView[] = [];
  const emitted: Sta.OperationView[] = [];

  const plugin: Sta.Plugin = {
    name: "rewrite",
    transformOperation(op) {
      seen.push(op);

      return method === null ? {} : { method };
    },
    emitExtra({ operations }) {
      emitted.push(...operations);

      return [];
    },
  };

  const result = await Sta.generate({
    validation: "zod",
    source: fixture.source,
    references: "document",
    client,
    plugins: [plugin],
  });

  if (result.ok) {
    assert.isEmpty(result.diagnostics);
    assert.lengthOf(emitted, 1);
  } else {
    expect(result.diagnostics).toMatchObject([
      {
        code: "INPUT_OPERATION",
        severity: "error",
        source: { pointer: fixture.pointer },
      },
    ]);
    assert.isEmpty(emitted);
  }

  return { result, seen, emitted };
}

function scheme(context: SecurityContext) {
  assert.strictEqual(context.operationId, "run");
  assert.strictEqual(context.url.href, `${api}/jobs`);

  if (context.security[0]?.["Access"]) {
    assert.deepStrictEqual(context.security, [{ Access: [] }]);
    assert.deepStrictEqual(context.securitySchemes, {
      Access: { ...access, deprecated: false },
    });

    return "Inherited";
  }

  assert.deepStrictEqual(context.security, [{ [uri]: ["operator"] }]);
  assert.deepStrictEqual(context.securitySchemes, {
    [uri]: { ...key, deprecated: false },
  });

  return "ByUri";
}

async function capture(request: Request) {
  assert.strictEqual(request.url, `${api}/jobs`);
  const bearer = request.headers.has("Authorization");
  const bytes = Buffer.from(await request.arrayBuffer());
  const json = bytes.length !== 0;

  expect(Object.fromEntries(request.headers)).toStrictEqual({
    ...(bearer ? { authorization: "Bearer access" } : { "x-job-key": "job" }),
    ...(json && { "content-type": "application/json" }),
  });
  assert.deepStrictEqual(bytes, Buffer.from(json ? '{"term":"水"}' : ""));

  return {
    Fetch: [spelling(request.method), bearer ? "Inherited" : "ByUri", json],
  };
}

interface RequestInput {
  body?: { term: string | boolean };
}

type CreateClient = (options: ClientOptions) => {
  jobs: { run(input: RequestInput): Promise<{ status: number }> };
};

const bodies = {
  Json: { body: { term: "水" } },
  Invalid: { body: { term: false } },
};

async function submit(createClient: CreateClient, input: RequestInput) {
  const hooks: object[] = [];

  const { jobs } = createClient({
    baseUrl: api,
    authorize(context) {
      hooks.push({ Authorize: [spelling(context.method), scheme(context)] });

      return {
        Access: { headers: { Authorization: "Bearer access" } },
        [uri]: { headers: { "X-Job-Key": "job" } },
      };
    },
    async fetch(request) {
      assert.instanceOf(request, Request);
      hooks.push(await capture(request));

      return new Response(null, { status: 204 });
    },
  });

  try {
    const reply = await jobs.run(input);
    assert.strictEqual(reply.status, 204);

    return { outcome: "Sent", hooks };
  } catch (error) {
    assert.instanceOf(error, TypeError);
    assert.strictEqual(error.message, "Invalid request body");
    validationIssues(invalidType("string", "term"))(error);
    assert.isEmpty(hooks);

    return { outcome: "ValidationError", hooks };
  }
}

function consumer(body: boolean, client: boolean) {
  const input = body
    ? `
    const input: api.RunInput = ${JSON.stringify(bodies.Json)};
    // term is a string
    const invalid: api.RunInput = ${annotate(JSON.stringify(bodies.Invalid), [2322, '"term"'])};
    // the request body is required
    const /*TS2741*/missing/*end*/: api.RunInput = {};
  `
    : `
    const input: api.RunInput = {};
    type NoBody = Assert<Equal<Extract<keyof api.RunInput, "body">, never>>;
  `;

  const usage = client
    ? `
    const { jobs } = api.createClient();
    type Result = Assert<Equal<Awaited<ReturnType<typeof jobs.run>>, api.RunResult>>;
    jobs.run(${body ? "input" : ""});
  `
    : `
    // --no-client has no Fetch entry point
    api./*TS2339*/createClient/*end*/();
  `;

  return `
    type Done = Extract<api.RunResult, { match: "204" }>;
    type Status = Assert<Equal<Done["status"], 204>>;
    ${input}
    ${usage}
  `;
}

async function resolve(
  check: ReturnType<typeof checkedModules>,
  method: string,
  rewrite: string | null,
  byUri: boolean,
  body: boolean
) {
  const fixture = description(method, byUri, body);
  const contracts = await compile(fixture, rewrite, false);
  const client = await compile(fixture, rewrite, true);
  assert.deepStrictEqual(client.seen, contracts.seen);

  if (!contracts.result.ok) {
    assert.isFalse(client.result.ok);
    assert.isEmpty(contracts.seen);

    return { contract: "None", outcome: "DeclarationError" };
  }

  assert.lengthOf(contracts.seen, 1);
  const [original] = contracts.seen;
  assert.isDefined(original);
  assert.strictEqual(original.method, method);
  assert.strictEqual(original.source.pointer, fixture.pointer);
  assert.strictEqual(
    original.wireMethod,
    ["query", "get", "trace"].includes(method) ? method.toUpperCase() : method
  );
  const [view] = contracts.emitted;
  assert.isDefined(view);
  assert.strictEqual(view.method, rewrite ?? method);
  const contract = { Some: spelling(view.wireMethod) };
  await check(contracts.result, consumer(body, false));

  if (!client.result.ok) {
    assert.include(client.result.diagnostics[0]?.message, "--no-client");

    return { contract, outcome: "FetchError" };
  }

  assert.deepStrictEqual(client.emitted, contracts.emitted);
  const entry = await check(client.result, consumer(body, true));

  const { createClient } = await vi.importActual<{
    createClient: CreateClient;
  }>(entry);

  return { contract, createClient };
}

const initial = { input: "None", outcome: "Idle", contract: "None", hooks: [] };

function* scenarios() {
  for (const [method, name] of Object.entries(methods)) {
    for (const [rewrite, replacement] of Object.entries(rewrites)) {
      for (const schemeName of ["Inherited", "ByUri"]) {
        const source = { method, rewrite, scheme: schemeName };
        const byUri = schemeName === "ByUri";
        yield {
          source,
          name,
          replacement,
          byUri,
          body: false,
          inputs: { Absent: {} },
        };
        yield { source, name, replacement, byUri, body: true, inputs: bodies };
      }
    }
  }
}

const tagName = (i: number) => (i === 0 ? "__proto__" : `group${i}`);

describe("OpenAPI 3.2 operation resolution", () => {
  it(
    "checks contract and Fetch results across rewrites, bodies and security overrides",
    { timeout: 60_000 },
    async () => {
      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      const check = checkedModules();

      for (const scenario of scenarios()) {
        const { name, replacement, byUri, body, source, inputs } = scenario;
        const result = await resolve(check, name, replacement, byUri, body);

        for (const [payload, value] of Object.entries(inputs)) {
          const input = { ...source, payload };

          const effect = result.createClient
            ? await submit(result.createClient, value)
            : { outcome: result.outcome, hooks: [] };

          const state = {
            input: { Some: input },
            contract: result.contract,
            ...effect,
          };

          trace.push(
            { action: "submit", args: [input], state },
            { action: "reset", args: [], state: initial }
          );
        }
      }

      await expect(checkAllTransitions("operations", trace)).resolves.toBe(540);
    }
  );

  it("resolves forward tag references and diagnoses a broken root edge", async () => {
    await new Hegel(async (tc) => {
      const parents = tc.draw(
        gs.arrays(gs.integers({ minValue: 0, maxValue: 16 }), {
          minSize: 1,
          maxSize: 16,
        })
      );

      const leaf = tagName(parents.length);

      const branches = parents
        .map((n, index) => ({
          name: tagName(index + 1),
          parent: tagName(n % (index + 1)),
        }))
        .toReversed();

      const parent = tc.draw(gs.sampledFrom([null, "missing", leaf]));
      const root = { name: tagName(0), ...(parent !== null && { parent }) };
      const tags = [...branches, root];
      const { pointer } = await observeTags(tags, [leaf]);

      expect(pointer).toBe(
        parent === null ? undefined : `/tags/${parents.length}/parent`
      );
    })
      .settings({ testCases: 40 })
      .databaseKey("sta.operations.tags")
      .run();
  });
});
