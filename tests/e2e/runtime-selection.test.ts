import { join, resolve } from "node:path";

import { assert, describe, expect, it } from "vitest";

import { loadRuntime } from "../../src/emit/resource.ts";
import * as Sta from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import { withCompiler } from "../../src/typescript.ts";
import { checkSource } from "../diagnostics.ts";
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

async function generate(
  content: Raw,
  request?: Raw,
  validation: "none" | "zod" = "none"
) {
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

  return success(await Sta.generate({ source, validation }));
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

  for (const target of ["ES2022", "ESNext"]) {
    await execute(
      process.execPath,
      [
        tsc,
        "--ignoreConfig",
        "--noEmit",
        "--target",
        target,
        "--lib",
        `${target},DOM`,
        "--types",
        "",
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
}

// Rename only the binding and its uses. Keep object keys fixed, including
// the key of a property that becomes shorthand after the rename.
function scopes(local: string, key: string) {
  const property = local === key ? local : `${key}: ${local}`;

  return {
    parameter: `const use = (${local}: string) => ${local}.length;`,
    shorthand: `const use = (${local}: string) => ({ ${property} });`,
    destructuring: `const use = ({ value: ${local} }: { value: string }) => ${local};`,
    block: `function use() { const ${local} = 0; return () => ${local}; }`,
    method: `class Box { read(${local}: string) { return ${local}; } }`,
    catch: `try {} catch (${local}) { void ${local}; }`,
    generic: `type Box<${local}> = { value: ${local} };`,
    infer: `type Box<T> = T extends [infer ${local}] ? ${local} : never;`,
  };
}

describe("Generated runtime dependencies", () => {
  it("shares the initial binding pass across concurrent generators", async () => {
    const runtimes = await Promise.all([
      withCompiler(loadRuntime),
      withCompiler(loadRuntime),
    ]);

    expect(new Set(runtimes).size).toBe(1);
  });

  const shared = [
    {
      name: "octets",
      declaration: /^const octets = "application\/octet-stream";$/mu,
    },
    { name: "mediaType", declaration: /^const mediaType = /mu },
    {
      name: "decodeTextResponse",
      declaration: /^async function decodeTextResponse\(/mu,
    },
    { name: "JsonNumber", declaration: /^class JsonNumber \{/mu },
    {
      name: "MultipartDescriptor",
      declaration: /^type MultipartDescriptor = /mu,
    },
  ];

  it.each([
    ...shared.map((binding) => ({ ...binding, mode: "default" })),
    ...shared.map((binding) => ({ ...binding, mode: "zod" })),
    {
      mode: "zod",
      name: "z",
      declaration: /^import \* as z from "zod\/mini";$/mu,
    },
    {
      mode: "default",
      name: "integerDecoder",
      declaration: /^function integerDecoder\(/mu,
    },
  ])(
    "ignores capture-free renames to $name and retains free uses ($mode)",
    async ({ mode, name, declaration }) => {
      await withCompiler(async () => {
        const runtime =
          mode === "zod" ? await loadRuntime("zod") : await loadRuntime();

        const empty = await runtime.select([], "");

        const free =
          name === "MultipartDescriptor"
            ? `type Exposed = ${name};`
            : `const exposed = { ${name} };`;

        const selected = await runtime.select([], free);
        const declared = await runtime.select([], `function ${name}() {}`);
        const fresh = new Map(Object.entries(scopes("localValue", name)));
        const renamed = scopes(name, name);

        assert(
          !declaration.test(empty),
          `unexpected baseline binding for ${name}`
        );
        assert(declaration.test(selected), `dropped a free use of ${name}`);
        assert.strictEqual(
          declared,
          empty,
          `mistook a declaration of ${name} for a use`
        );

        for (const [site, snippet] of Object.entries(renamed)) {
          const source = fresh.get(site);

          assert.isDefined(source);
          const original = await runtime.select([], source);
          const local = await runtime.select([], snippet);
          const external = await runtime.select([], `${snippet}\n${free}`);

          assert.strictEqual(original, empty, site);
          assert.strictEqual(
            local,
            original,
            `spurious dependency on ${name} in ${site}`
          );
          assert.strictEqual(
            external,
            selected,
            `lost an outer use of ${name} after ${site}`
          );
        }
      });
    }
  );

  it(
    "keeps both clients executable and valid in the same strict project",
    checkClients
  );

  it.each([false, true])(
    "compiles plain and Zod clients with strictNullChecks disabled and strict=%s",
    async (strict) => {
      const root = await temporaryClientDirectory();

      const content = {
        ...mixed,
        "application/json": { schema: { type: "integer", format: "int64" } },
      };

      for (const validation of ["none", "zod"] as const) {
        const result = await generate(content, content, validation);
        await Sta.write(result, { directory: join(root, validation) });
      }

      const issues = await checkSource(
        join(root, "consumer.ts"),
        'export * as plain from "./none/index.ts"; export * as checked from "./zod/index.ts";',
        {
          noEmit: true,
          rewriteRelativeImportExtensions: true,
          strict,
          strictNullChecks: false,
          types: [],
        }
      );

      expect(issues).toStrictEqual([]);
    }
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
