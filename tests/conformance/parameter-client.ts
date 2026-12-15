import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { assert, expect, vi } from "vitest";

import { generateApi, writeFiles } from "../../src/index.ts";
import type { OperationView } from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import type { request } from "../../src/runtime/fetch.ts";
import type { ClientOptions, Credentials } from "../../src/runtime/types.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
import type { Observation } from "./trace.ts";

const responses = { 204: { description: "Sent" } };
const info = { title: "Parameters", version: "1" };

export function parameterTrace() {
  const initial = { input: "None", result: "Idle", hooks: [] };
  const trace: Observation[] = [{ action: "init", args: [], state: initial }];

  function record(
    input: Raw | string,
    result: Raw | string,
    hooks: string[] = []
  ) {
    const state = { input: { Some: input }, result, hooks };
    trace.push(
      { action: "run", args: [input], state },
      { action: "reset", args: [], state: initial }
    );
  }

  return { trace, record };
}

export async function declaration(
  openapi: string,
  parameters: Raw[],
  inherited: Raw[] = []
) {
  const post = { parameters, responses };
  const path = parameters[0]?.["in"] === "path" ? "/{x}" : "/";
  const paths = { [path]: { parameters: inherited, post } };
  const operations: OperationView[] = [];

  const result = await generateApi({
    source: doc({ openapi, info, paths }),
    client: false,
    plugins: [
      {
        name: "parameters",
        apiVersion: 1,
        transformOperation(operation) {
          operations.push(operation);

          return {};
        },
      },
    ],
  });

  if (result.ok) {
    expect(result.diagnostics).toStrictEqual([]);
    const [binding] = parameters;
    assert.isDefined(binding);
    expect(operations).toMatchObject([
      {
        parameters: [
          { in: binding["in"], name: binding["name"], required: false },
        ],
      },
    ]);

    return null;
  }

  expect(operations).toHaveLength(0);
  expect(result.diagnostics).toMatchObject([
    { code: "INPUT_PARAMETER", severity: "error" },
  ]);
  const pointer = result.diagnostics[0]?.source?.pointer;
  assert.isDefined(pointer);

  return pointer;
}

type Input = Parameters<typeof request>[2];

type CreateClient = (options: ClientOptions) => {
  wire: Record<string, (input: Input) => ReturnType<typeof request>>;
};

interface Options {
  baseUrl?: string;
  credentials?: Credentials[string];
  originalSearch?: string;
  changeSearch?: string;
  apply?: boolean;
}

export async function parameterClient(
  openapi: string,
  operations: Record<string, Raw[]>
) {
  const securitySchemes = {
    key: { type: "apiKey", in: "header", name: "X-Auth" },
  };

  const paths: Raw = {};

  for (const [operationId, parameters] of Object.entries(operations)) {
    const suffix = parameters[0]?.["in"] === "path" ? "/{x}" : "";
    paths[`/${operationId}${suffix}`] = {
      post: { operationId, parameters, responses, tags: ["wire"] },
    };
  }

  const source = doc({
    openapi,
    info,
    components: { securitySchemes },
    security: [{ key: [] }],
    paths,
  });

  const directory = await temporaryClientDirectory();
  await writeFiles(await pets({ source }), { directory });

  const { createClient } = await vi.importActual<{
    createClient: CreateClient;
  }>(pathToFileURL(join(directory, "index.ts")).href);

  return async (id: string, input: Input, options: Options = {}) => {
    const hooks: string[] = [];
    const prefix = `https://wire.test/${id}`;
    let authorised = "";
    let message: Request | undefined;
    let grouped: object | undefined;
    let header: string | undefined;

    const applyCookies: NonNullable<ClientOptions["applyCookies"]> = (
      url,
      values,
      headers,
      line
    ) => {
      hooks.push("Cookies");
      expect(url.href).toBe(
        options.changeSearch === undefined
          ? authorised
          : prefix + options.changeSearch
      );
      grouped = values;
      header = line;

      if (line !== undefined) {
        headers.set("Cookie", line);
      }
    };

    const client = createClient({
      baseUrl: options.baseUrl ?? "https://wire.test",
      authorize({ url, operationId, security }) {
        hooks.push("Authorize");
        assert.strictEqual(operationId, id);
        assert.deepStrictEqual(security, [{ key: [] }]);
        authorised = url.href;

        if (options.originalSearch !== undefined) {
          assert.strictEqual(authorised, prefix + options.originalSearch);
        }

        if (options.changeSearch !== undefined) {
          url.search = options.changeSearch;
        }

        return { key: { headers: { "X-Auth": "ok" }, ...options.credentials } };
      },
      ...(options.apply === true && { applyCookies }),
      async fetch(value) {
        hooks.push("Fetch");
        assert.instanceOf(value, Request);
        message = value;

        return await Promise.resolve(new Response(null, { status: 204 }));
      },
    });

    const send = client.wire[id];
    assert.isDefined(send);

    try {
      await send(input);
    } catch (error) {
      if (!(error instanceof TypeError || error instanceof URIError)) {
        throw error;
      }

      assert.isUndefined(message);

      if (
        options.changeSearch !== undefined &&
        options.apply === true &&
        (input.cookies || options.credentials?.cookies)
      ) {
        expect(hooks).toStrictEqual(["Authorize", "Cookies"]);
        expect(grouped).toStrictEqual({
          ...input.cookies,
          ...options.credentials?.cookies,
        });
      } else {
        assert.isUndefined(grouped);
        assert.isUndefined(header);
      }

      return { hooks, error, grouped, header };
    }

    assert.isDefined(message);
    expect(message.url).toBe(authorised);
    assert.isTrue(message.url.startsWith(prefix), message.url);
    assert.strictEqual(message.method, "POST");
    assert.isNull(message.body);
    expect(message.headers.get("X-Auth")).toBe("ok");
    expect(message.headers.get("Cookie")).toBe(header ?? null);

    return { hooks, wire: message.url.slice(prefix.length), grouped, header };
  };
}

export type SendParameter = Awaited<ReturnType<typeof parameterClient>>;

export function surrogateMessage() {
  try {
    encodeURIComponent("\uD800");
  } catch (error) {
    assert.instanceOf(error, URIError);

    return error.message;
  }

  throw new Error("Expected encodeURIComponent to reject a lone surrogate");
}

export function changingTags(valid: boolean) {
  let reads = 0;

  return Object.defineProperty(["雪", "original"], 1, {
    get() {
      reads += 1;
      assert.isAtMost(reads, 2);

      if (reads === 1) {
        return "original";
      }

      return valid ? "a,b" : false;
    },
  });
}
