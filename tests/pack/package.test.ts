import { execFileSync } from "node:child_process";
import { mkdir, readFile, readdir, writeFile, cp } from "node:fs/promises";
import { join, dirname, resolve, sep } from "node:path";

import { describe, expect, it } from "vitest";

import metadata from "../../package.json" with { type: "json" };
import { compileExample } from "../consumer.ts";
import { checkProject } from "../diagnostics.ts";
import { temporaryDirectory } from "../temporary.ts";

const npm = join(dirname(process.execPath), "npm");

function install(cwd: string, dependency: string) {
  execFileSync(
    npm,
    ["install", "--no-fund", "--no-audit", "--ignore-scripts", dependency],
    { cwd }
  );
}

const content = {
  "multipart/form-data": {
    schema: {
      type: "object",
      required: ["files"],
      properties: {
        files: {
          type: "array",
          items: { type: "string", format: "binary" },
        },
      },
    },
  },
};

const response = { description: "File list", content };

const invalidConsumer = `
  import { defineConfig, generate, write, type Plugin } from "swagger-typescript-api";
  import config from "./config.ts";
  const { source } = config;
  if (!source) throw new Error("Expected a configured source");

  defineConfig({ source, /*TS2353*/directory/*end*/: "out" });
  defineConfig({ output: { /*TS2322*/clean/*end*/: "yes" } });
  await generate({ source, /*TS2353*/httpClientType/*end*/: "axios" });
  await generate({ source, /*TS2353*/target/*end*/: "js" });
  await generate({ source, /*TS2322*/enumStyle/*end*/: "invalid" });
  await generate({ source, plugins: [{ name: "broken", /*TS2322*/mapScalar/*end*/: false }] });
  const plugin: Plugin = {
    name: "metadata",
    /*TS2322*/transformOperation/*end*/: () => ({ method: "post", wireMethod: "PUT" }),
  };
  const contracts: Plugin = {
    name: "contracts",
    emitExtra({ operations, models }) {
      for (const op of operations) {
        op./*TS2540*/inputTypeName/*end*/ = "Changed";
        for (const response of op.responses) {
          response.content./*TS2339*/push/*end*/({});
        }
      }
      for (const model of models) {
        model./*TS2540*/name/*end*/ = "Changed";
      }
      return [];
    },
  };
  await write({ /*TS2322*/ok/*end*/: "false", files: [], diagnostics: [] }, { directory: "out" });
  await write({ ok: true, files: [{ path: "Api.ts", /*TS2322*/content/*end*/: 0 }], diagnostics: [] }, { directory: "out" });
`;

const spec = {
  openapi: "3.0.3",
  info: { title: "Test", version: "1" },
  paths: {
    "/files": {
      head: { operationId: "inspect", responses: { 200: response } },
      post: {
        operationId: "upload",
        requestBody: {
          required: true,
          content,
        },
        responses: { "204": response, "205": response, "304": response },
      },
    },
  },
};

const contracts = {
  ...spec,
  paths: {},
  components: {
    schemas: {
      Level: { type: "string", enum: ["high", "low"] },
      OpaqueData: { type: "object", "x-opaque": true },
      DocumentInfo: {
        type: "object",
        required: ["id", "mode", "level"],
        properties: {
          id: { type: "string", format: "uuid" },
          mode: { type: "string", enum: ["read", "write"] },
          level: { $ref: "#/components/schemas/Level" },
        },
      },
    },
  },
};

const smoke = [
  'import assert from "node:assert/strict";',
  'import {createRequire} from "node:module";',
  'import * as Sta from "swagger-typescript-api";',
  'import pkg from "swagger-typescript-api/package.json" with {type:"json"};',
  `assert.equal(pkg.version,${JSON.stringify(metadata.version)});`,
  'const result=await Sta.generate({source:{kind:"file",path:"schema.json"}});',
  "assert.equal(result.ok,true,JSON.stringify(result.diagnostics));",
  'await Sta.write(result,{directory:"from-api"});',
  "const require=createRequire(import.meta.url);",
  'for (const entry of [pkg.name, pkg.name+"/cli"]) {',
  '  assert.throws(()=>require.resolve(entry),{code:"ERR_PACKAGE_PATH_NOT_EXPORTED"});',
  "}",
].join("\n");

const multipart = [
  'import assert from "node:assert/strict";',
  'import {createClient} from "./lib/index.js";',
  "let sent=false;",
  'const api=createClient({baseUrl:"https://example.test", fetch:async request=>{',
  '  assert.equal(request.url,"https://example.test/files");',
  '  if(request.method==="HEAD") return new Response(null);',
  "  const body=await request.text();",
  '  assert.ok(body.includes(\'name="files"; filename="blob"\\r\\nContent-Type: text/plain\\r\\n\\r\\nfirst\'),body);',
  '  assert.ok(body.includes(\'name="files"; filename="test.txt"\\r\\nContent-Type: text/plain\\r\\n\\r\\nsecond\'),body);',
  "  sent=true;return new Response(null,{status:204});",
  "}});",
  'assert.equal((await api.files.inspect({})).body.kind,"empty");',
  'const reply=await api.files.upload({body:{files:[new Blob(["first"],{type:"text/plain"}),new File(["second"],"test.txt",{type:"text/plain"})]}});',
  'assert.ok(sent);assert.equal(reply.match,"204");assert.equal(reply.body.kind,"empty");',
].join("\n");

async function checkStandalone(cwd: string, cli: string) {
  await writeFile(join(cwd, "schema.json"), JSON.stringify(contracts));
  execFileSync(cli, ["generate", "--no-client", "-o", "models"], { cwd });
  const models = await readFile(join(cwd, "models/index.ts"), "utf-8");
  expect(models).toContain("export enum Level");
  await compileExample(
    join(cwd, "models"),
    `
        type Opaque = Assert<Equal<api.OpaqueData, unknown>>;
        type Identifier = Assert<Equal<api.DocumentInfo["id"], number>>;
        type Inline = Assert<Equal<api.DocumentInfo["mode"], "read" | "write">>;
        const model: api.DocumentInfo = {id: 1, mode: "read", level: api.Level.High};
      `
  );
}

async function checkLogo(cwd: string) {
  const logo = "pages/public/logo.png";
  const published = join(cwd, "node_modules", metadata.name);
  await expect(readFile(join(published, logo))).resolves.toStrictEqual(
    await readFile(logo)
  );
}

describe("npm package", () => {
  it(
    "the published ESM package works in an isolated Node project",
    { timeout: 120_000 },
    async () => {
      const root = await temporaryDirectory();
      const cwd = join(root, "consumer");
      execFileSync(npm, [
        "pack",
        "--silent",
        "--ignore-scripts",
        "--pack-destination",
        root,
      ]);
      const archive = join(root, `${metadata.name}-${metadata.version}.tgz`);

      execFileSync("./node_modules/.bin/publint", ["--strict", archive], {
        stdio: "inherit",
      });
      execFileSync(
        "./node_modules/.bin/attw",
        [
          "--profile",
          "esm-only",
          "--no-definitely-typed",
          "--format",
          "table",
          archive,
        ],
        { stdio: "inherit" }
      );

      await mkdir(cwd);

      const save = async (name: string, text: string) => {
        await writeFile(join(cwd, name), text);
      };

      await save("package.json", '{"private":true,"type":"module"}');
      await save("schema.json", JSON.stringify(spec));
      install(cwd, archive);
      await checkLogo(cwd);

      const dist = join(cwd, "node_modules", metadata.name, "dist");
      const files = await readdir(dist, { recursive: true });

      const unexpected = files.filter(
        (file) =>
          /\.[cm][jt]s(?:\.map)?$/u.test(file) ||
          (file !== "src" && !file.startsWith(`src${sep}`))
      );

      expect(unexpected).toStrictEqual([]);
      await cp("tests/pack/consumer.ts", join(cwd, "consumer.ts"));
      await cp("tests/pack/config.ts", join(cwd, "config.ts"));
      await save(
        "tsconfig.json",
        JSON.stringify({
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            declaration: true,
            emitDeclarationOnly: true,
            rewriteRelativeImportExtensions: true,
            verbatimModuleSyntax: true,
            erasableSyntaxOnly: true,
            exactOptionalPropertyTypes: true,
            noPropertyAccessFromIndexSignature: true,
            noUncheckedIndexedAccess: true,
          },
        })
      );
      const tsc = join(cwd, "node_modules/typescript/bin/tsc");

      const listed = execFileSync(process.execPath, [tsc, "--listFiles"], {
        cwd,
        encoding: "utf-8",
      });

      const resolved = new Set(
        listed
          .trim()
          .split(/\r?\n/u)
          .map((file) => resolve(cwd, file))
      );

      const unused = files.filter(
        (file) => file.endsWith(".d.ts") && !resolved.has(join(dist, file))
      );

      expect(
        unused,
        "Declarations unreachable from the public entry points"
      ).toStrictEqual([]);
      await checkProject(cwd, invalidConsumer);
      execFileSync(process.execPath, ["--input-type=module", "-e", smoke], {
        cwd,
      });
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          'import "swagger-typescript-api/cli"',
          "--",
          "generate",
          "--help",
        ],
        { cwd }
      );

      for (const name of Object.keys(metadata.bin)) {
        const bin = join(cwd, "node_modules", ".bin", name);

        const version = execFileSync(bin, ["--version"], {
          cwd,
          encoding: "utf-8",
        });

        expect(version.trim()).toBe(metadata.version);
        execFileSync(bin, ["generate", "-p", "schema.json", "-o", name], {
          cwd,
        });
      }

      const read = async (dir: string) =>
        await readFile(join(cwd, dir, "index.ts"), "utf-8");

      await expect(read("sta")).resolves.toBe(await read(metadata.name));
      await expect(read("from-api")).resolves.toBe(await read("sta"));
      await cp(join(cwd, "sta"), join(root, "sdk"), { recursive: true });
      await writeFile(join(root, "package.json"), '{"type":"module"}');

      function compileClient() {
        execFileSync(
          process.execPath,
          [
            tsc,
            "--module",
            "NodeNext",
            "--rewriteRelativeImportExtensions",
            "--outDir",
            "lib",
            "sdk/index.ts",
          ],
          { cwd: root, stdio: "inherit" }
        );
      }

      compileClient();
      execFileSync(process.execPath, ["--input-type=module", "-e", multipart], {
        cwd: root,
      });

      const failure = {
        description: "Error ID",
        content: {
          "application/yaml": {
            schema: { type: "integer", format: "int64" },
          },
        },
      };

      const get = {
        operationId: "download",
        responses: { 200: response, 400: failure },
      };

      await save(
        "schema.json",
        JSON.stringify({ ...spec, paths: { "/files": { get } } })
      );
      const cli = join(cwd, "node_modules", ".bin", "sta");
      await cp(
        join(cwd, "config.ts"),
        join(cwd, "swagger-typescript-api.config.ts")
      );
      execFileSync(cli, ["generate"], { cwd });
      const routes = await readFile(join(root, "sdk/routes.json"), "utf-8");
      expect(JSON.parse(routes)).toStrictEqual(["/files"]);
      const parser = "@remix-run/multipart-parser";
      install(root, `${parser}@${metadata.peerDependencies[parser]}`);
      install(root, `yaml@${metadata.dependencies.yaml}`);
      compileClient();
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
        import assert from "node:assert/strict";
        import {createClient} from "./lib/index.js";
        const form = new FormData();
        form.append("files", new File(["file"],"a.txt"));
        const api=createClient({baseUrl:"https://example.test",fetch:async ()=>
          new Response(form)
        });
        const reply=await api.files.download({});
        assert.equal(reply.body.kind,"decoded");
        const {files}=reply.body.data;
        assert.equal(files.length,1);
        assert.equal(files[0].name,"a.txt");
        assert.equal(await files[0].text(),"file");
        const failed = createClient({baseUrl:"https://example.test",fetch:async ()=>
          new Response("--- 9007199254740993", {status:400, headers:{"content-type":"application/yaml"}})
        });
        const error = await failed.files.download({});
        assert.equal(error.body.kind, "decoded");
        assert.equal(error.body.data, 9007199254740993n);
      `,
        ],
        { cwd: root }
      );

      await checkStandalone(cwd, cli);
    }
  );
});
