import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { parseMultipartRequest } from "@remix-run/multipart-parser";
import * as z from "zod";

import type { request } from "../../src/runtime/fetch.ts";
import type { ClientOptions } from "../../src/runtime/types.ts";
import { runCli } from "../e2e/process.ts";

const targets = ["query", "urlencoded", "multipart"] as const;
const samples = ["Stable", "Updated", "Invalid", "Changed"] as const;

type Target = (typeof targets)[number];

type Sample = (typeof samples)[number] | "Recovered";

const submit = (target: Target, sample: Sample) =>
  ({ action: "submit", args: [target, sample] }) as const;

// Append the new choices so existing Tear replays keep their indices.
export const submissions = [
  ...targets.flatMap((target) =>
    samples.map((sample) => submit(target, sample))
  ),
  ...targets.map((target) => submit(target, "Recovered")),
];

export type Submission = (typeof submissions)[number];

const urlencoded = "application/x-www-form-urlencoded";
const multipart = "multipart/form-data";
const baseUrl = "https://wire.test";

const schema = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "integer", minimum: 5 } },
};

const style = { style: "form", explode: true };

const media = {
  schema: { type: "object", required: ["v"], properties: { v: schema } },
  encoding: { v: style },
};

function operation(operationId: Target) {
  const post = {
    operationId,
    tags: ["wire"],
    responses: { 204: { description: "Sent" } },
  };

  if (operationId === "query") {
    const parameter = {
      name: "v",
      in: "query",
      required: true,
      schema,
      ...style,
    };

    return { post: { ...post, parameters: [parameter] } };
  }

  const type = operationId === "multipart" ? multipart : urlencoded;
  const requestBody = { required: true, content: { [type]: media } };

  return { post: { ...post, requestBody } };
}

const api = {
  openapi: "3.1.2",
  info: { title: "Projection", version: "1" },
  security: [{ key: [] }],
  components: {
    securitySchemes: { key: { type: "apiKey", in: "header", name: "X-Auth" } },
  },
  paths: Object.fromEntries(
    targets.map((target) => [`/${target}`, operation(target)])
  ),
};

type Send = (
  input: Parameters<typeof request>[2]
) => ReturnType<typeof request>;

type CreateClient = (options: ClientOptions) => { wire: Record<Target, Send> };

const generated = z.object({
  createClient: z.custom<CreateClient>(
    (value) => z.function().safeParse(value).success
  ),
});

type Check = (directory: string) => Promise<void>;

async function generate(check?: Check) {
  const directory = await mkdtemp(join(tmpdir(), "sta-projection-"));

  try {
    await symlink(
      resolve("node_modules"),
      join(directory, "node_modules"),
      "junction"
    );
    await writeFile(join(directory, "api.json"), JSON.stringify(api));
    await runCli(
      directory,
      "generate",
      "-p",
      "api.json",
      "--validation",
      "zod"
    );
    await check?.(join(directory, "generated"));
    const url = pathToFileURL(join(directory, "generated/index.ts")).href;

    return generated.parse(await import(url)).createClient;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const values = new Map([
  ["id=0", 0],
  ["id=5", 5],
  ["id=6", 6],
]);

async function payload(request: Request, target: Target) {
  const url = `${baseUrl}/${target}`;
  const type = request.headers.get("content-type");

  if (target === "query") {
    assert.equal(request.body, null);
    assert.equal(type, null);
    assert.ok(request.url.startsWith(`${url}?`));

    return request.url.slice(url.length + 1);
  }

  assert.equal(request.url, url);

  if (target === "urlencoded") {
    assert.equal(type, urlencoded);

    return Buffer.from(await request.arrayBuffer()).toString("latin1");
  }

  assert.ok(type?.startsWith(`${multipart}; boundary=`) === true);
  const fields = [];

  for await (const part of parseMultipartRequest(request)) {
    assert.deepEqual(
      { ...part.headers },
      { "content-disposition": 'form-data; name="id"' }
    );
    fields.push(`id=${Buffer.from(part.bytes).toString("latin1")}`);
  }

  assert.equal(fields.length, 1);

  return fields.join("");
}

export const initial = { last: "None", auth: false, sent: "None" } as const;

function observer(createClient: CreateClient) {
  const hooks: string[] = [];
  const requests: Request[] = [];

  const client = createClient({
    baseUrl,
    authorize() {
      hooks.push("authorize");

      return { key: { headers: { "X-Auth": "ok" } } };
    },
    applyCookies() {
      hooks.push("cookies");
    },
    async fetch(message) {
      hooks.push("fetch");
      assert.ok(message instanceof Request);
      requests.push(message);

      return await Promise.resolve(new Response(null, { status: 204 }));
    },
  });

  let sample: Sample;
  let reads = 0;

  const input = {
    v: {
      get id() {
        reads += 1;

        if (sample === "Recovered") {
          return reads === 1 ? 0 : 5;
        }

        if (sample === "Invalid" || (sample === "Changed" && reads > 1)) {
          return 0;
        }

        return sample === "Updated" ? 6 : 5;
      },
    },
  };

  return async ({ args }: Submission) => {
    const [target, next] = args;
    sample = next;
    reads = 0;
    hooks.length = 0;
    requests.length = 0;
    const last = { Some: { target, sample } };

    try {
      await client.wire[target](
        target === "query" ? { query: input } : { body: input }
      );
    } catch (error) {
      if (
        hooks.length > 0 ||
        !(error instanceof TypeError) ||
        !(error.cause instanceof z.core.$ZodError)
      ) {
        throw error;
      }

      const query = target === "query";
      assert.equal(
        error.message,
        query ? "Invalid query parameter v" : "Invalid request body"
      );
      assert.equal(error.cause.issues.length, 1);
      const [issue] = error.cause.issues;
      assert.ok(issue?.code === "too_small");
      assert.equal(issue.origin, "number");
      assert.equal(issue.minimum, 5);
      assert.equal(issue.inclusive, true);
      assert.deepEqual(issue.path, query ? ["id"] : ["v", "id"]);

      return { ...initial, last };
    }

    assert.deepEqual(hooks, ["authorize", "fetch"]);
    const [request] = requests;
    assert.ok(request);
    assert.equal(request.method, "POST");
    assert.equal(request.headers.get("X-Auth"), "ok");
    const field = await payload(request, target);
    const id = values.get(field);
    assert.ok(id !== undefined, field);

    return { last, auth: true, sent: { Some: id } };
  };
}

export async function projection(check?: Check) {
  const createClient = await generate(check);

  return () => observer(createClient);
}
