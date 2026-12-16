import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { loadRuntime } from "../../src/emit/resource.ts";
import * as Sta from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import { withCompiler } from "../../src/typescript.ts";
import { contents, doc, success } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
import { execute, runExample } from "./process.ts";

const string = { type: "string" };
const json = { "application/json": { schema: string } };
const record = { schema: { type: "object", properties: { name: string } } };
const form = { "application/x-www-form-urlencoded": record };
const parts = { "multipart/form-data": record };
const records = { "application/jsonl": { itemSchema: string } };
const mixed = { ...json, ...form, ...parts, ...records };

async function generate(content: Raw, request?: Raw) {
  const method = request ? "post" : "get";

  const source = doc({
    openapi: "3.2.1",
    info: { title: "Ping", version: "1" },
    paths: {
      "/ping": {
        [method]: {
          operationId: "ping",
          ...(request && { requestBody: { required: true, content: request } }),
          responses: { 200: { description: "OK", content } },
        },
      },
    },
  });

  return success(await Sta.generate({ source }));
}

async function checkClients() {
  const root = await temporaryClientDirectory();
  const paths: string[] = [];
  const tsc = resolve("node_modules/typescript/bin/tsc");

  for (const [name, result] of Object.entries({
    get: await generate(json),
    mixed: await generate(mixed, mixed),
  })) {
    const directory = join(root, name);
    await Sta.write(result, { directory });
    paths.push(join(directory, "index.ts"));
  }

  const { stdout } = await runExample(
    root,
    `
      import { createClient as get } from "./get/index.ts";
      import { createClient as mixed } from "./mixed/index.ts";
      const baseUrl = "https://example.test";
      const plain = get({ baseUrl, fetch: async () => Response.json("pong") });
      console.log((await plain.ping.ping()).body);
      const echo = mixed({ baseUrl, fetch: async request => {
        if (!(request instanceof Request)) throw Error("Missing Fetch request");
        const form = await request.formData();
        return new Response(JSON.stringify(form.get("name"))+"\\n", {headers:{"Content-Type":"application/jsonl"}});
      } });
      const { body } = await echo.ping.ping({contentType:"multipart/form-data", body:{name:"echo"}});
      if (body.kind !== "decoded" || body.contentType !== "application/jsonl") throw Error("Expected records");
      for await (const value of body.data) console.log(value);
    `
  );

  expect(stdout).toContain("pong");
  expect(stdout).toContain("echo");
  await execute(
    process.execPath,
    [
      tsc,
      "--ignoreConfig",
      "--noEmit",
      "--target",
      "ESNext",
      "--module",
      "NodeNext",
      "--verbatimModuleSyntax",
      "--rewriteRelativeImportExtensions",
      "--noUnusedLocals",
      "--noUnusedParameters",
      join(root, "demo.ts"),
      ...paths,
    ],
    { cwd: root }
  );
}

describe("Generated runtime dependencies", () => {
  it("shares the initial binding pass across concurrent generators", async () => {
    const runtimes = await Promise.all([
      withCompiler(loadRuntime),
      withCompiler(loadRuntime),
    ]);

    expect(new Set(runtimes).size).toBe(1);
  });

  it("selects free references across nested scopes and shorthand properties", async () => {
    await withCompiler(async () => {
      const runtime = await loadRuntime();

      const local = await runtime.select(
        [],
        `
        function decodeTextResponse(bytes: Uint8Array) {
          const octets = bytes;
          return { octets, length: octets.length };
        }
        const local = (mediaType: string) => ({ mediaType });
        type Tag<MultipartDescriptor> = { value: MultipartDescriptor };
      `
      );

      expect(local).not.toContain('const octets = "application/octet-stream"');
      expect(local).not.toContain("function decodeTextResponse(");
      expect(local).not.toContain("const mediaType =");
      expect(local).not.toContain("type MultipartDescriptor =");

      const used = await runtime.select(
        [],
        `
        const local = (octets: string) => octets;
        const exposed = { octets };
      `
      );

      expect(used).toContain('const octets = "application/octet-stream"');
    });
  });

  it(
    "keeps both clients executable and valid in the same strict project",
    checkClients
  );

  it("selects codecs independently for each direction and generation", async () => {
    const get = contents(await generate(json), "runtime.ts");
    const all = contents(await generate(mixed, mixed), "runtime.ts");
    const again = contents(await generate(json), "runtime.ts");
    expect(again).toBe(get);

    const optional = [
      "function multipartBody",
      "function decodeUrlForm",
      "function urlEncodedBody",
      "function decodeSequence",
      "function sequenceRequest",
      "function* decodedParts",
      "@remix-run/multipart-parser",
    ];

    expect(optional.filter((part) => get.includes(part))).toStrictEqual([]);
    expect(optional.filter((part) => all.includes(part))).toStrictEqual(
      optional
    );

    expect(get.includes("function patternProperties")).toBeFalsy();
  });

  it("includes the multipart parser only for typed multipart responses", async () => {
    const upload = contents(await generate(json, parts), "runtime.ts");
    const download = contents(await generate(parts), "runtime.ts");
    expect(upload).toContain("function multipartBody");
    expect(upload.includes("@remix-run/multipart-parser")).toBeFalsy();
    expect(download.includes("function multipartBody")).toBeFalsy();
    expect(download).toContain("@remix-run/multipart-parser");
  });
});
