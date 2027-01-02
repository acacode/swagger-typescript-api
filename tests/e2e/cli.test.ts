import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { json } from "node:stream/consumers";

import { describe, expect, it } from "vitest";

import * as Sta from "../../src/index.ts";
import { listen } from "../http.ts";
import { petApi, success } from "../support.ts";
import {
  temporaryClientDirectory,
  temporaryConfigDirectory,
  temporaryDirectory,
} from "../temporary.ts";
import { runCli, runExample } from "./process.ts";

const run = async (cwd: string, ...args: string[]) =>
  await runCli(cwd, "generate", ...args);

describe("Command line", () => {
  it("CLI downloads a document and the emitted client sends a typed request to an HTTP server", async () => {
    const cwd = await temporaryClientDirectory();
    const id = 42;
    const name = "銀 & Snow";
    const secret = 'line one\n"line two"';
    const seen: { path: string; method: string; body: unknown }[] = [];

    const server = await listen(async (url, request) => {
      if (url.pathname === "/docs/openapi.json") {
        return Response.json(petApi);
      }

      seen.push({
        path: url.pathname + url.search,
        method: request.method ?? "",
        body: await json(request),
      });

      return Response.json({ id, name });
    });

    const result = await run(
      cwd,
      "--path",
      new URL("/docs/openapi.json?token=private", server).href,
      "-o",
      "sdk"
    );

    const written = success(
      await Sta.generate({
        source: { kind: "document", value: petApi, baseUri: server.href },
      })
    );

    expect(result).toStrictEqual({
      stdout: written.files.map(({ path }) => `+ ${path}\n`).join(""),
      stderr: "",
    });

    for (const file of written.files) {
      await expect(
        readFile(join(cwd, "sdk", file.path), "utf-8")
      ).resolves.toBe(file.content);
    }

    const script = [
      'import { createClient } from "./sdk/index.ts";',
      "const client = createClient();",
      `const reply = await client.pets.updatePet(${JSON.stringify({ path: { id }, query: { notify: false }, body: { name, secret } })});`,
      "console.log(JSON.stringify({ match: reply.match, body:reply.body }));",
    ].join("\n");

    const { stdout: response } = await runExample(cwd, script);

    expect(JSON.parse(response)).toStrictEqual({
      match: "200",
      body: {
        kind: "decoded",
        contentType: "application/json",
        data: { id, name },
      },
    });
    expect(seen).toStrictEqual([
      {
        method: "PUT",
        path: `/pets/${id}?notify=false`,
        body: { name, secret },
      },
    ]);
  });

  it("diagnoses TRACE before writing a client and keeps contracts with --no-client", async () => {
    const cwd = await temporaryDirectory();

    const trace = {
      operationId: "inspect",
      responses: { 204: { description: "Done" } },
    };

    const source = { openapi: "3.1.0", paths: { "/items": { trace } } };
    await writeFile(join(cwd, "api.json"), JSON.stringify(source));

    await expect(run(cwd, "-p", "api.json")).rejects.toHaveProperty(
      "stderr",
      expect.stringMatching(
        /INPUT_OPERATION.*TRACE.*--no-client.*~1items\/trace/u
      )
    );

    await run(cwd, "-p", "api.json", "--no-client");
    await expect(
      readFile(join(cwd, "generated/index.ts"), "utf-8")
    ).resolves.toContain("InspectResult");
  });

  it("flags replace config values and paths resolve relative to their owner", async () => {
    const cwd = await temporaryDirectory();
    const base = join(cwd, "config");
    await mkdir(base);
    await writeFile(join(base, "pets.json"), JSON.stringify(petApi));
    await writeFile(
      join(base, "options.json"),
      JSON.stringify({
        source: { kind: "file", path: "pets.json" },
        output: { directory: "sdk" },
        client: true,
      })
    );
    const config = ["--config", "config/options.json"];

    const fromConfig = await run(cwd, ...config, "--no-client");

    expect(fromConfig).toStrictEqual({ stdout: "+ index.ts\n", stderr: "" });
    const output = await readFile(join(base, "sdk/index.ts"), "utf-8");
    expect(output).toContain("UpdatePetInput");
    expect(output).not.toContain("createClient");

    const failed = run(cwd, ...config, "--clean", "--path", "missing");

    await expect(failed).rejects.toMatchObject({ code: 1 });
    await expect(readFile(join(base, "sdk/index.ts"), "utf-8")).resolves.toBe(
      output
    );
  });

  it("uses the configured enum style unless a flag overrides it", async () => {
    const cwd = await temporaryDirectory();
    const output = join(cwd, "generated/index.ts");
    await writeFile(
      join(cwd, "swagger-typescript-api.config.json"),
      JSON.stringify({
        source: { kind: "document", value: petApi },
        client: false,
        enumStyle: "enum",
      })
    );

    await run(cwd);
    await expect(readFile(output, "utf-8")).resolves.toContain(
      "export enum Status"
    );

    await run(cwd, "--enum-style", "const");
    const overridden = await readFile(output, "utf-8");
    expect(overridden).toContain("export const Status =");

    await expect(run(cwd, "--enum-style", "invalid")).rejects.toHaveProperty(
      "stderr",
      expect.stringContaining("[INVALID_OPTION] Expected enumStyle")
    );
    await expect(readFile(output, "utf-8")).resolves.toBe(overridden);
  });

  it("validates source and output paths after applying flags", async () => {
    const cwd = await temporaryDirectory();
    await writeFile(join(cwd, "pets.json"), JSON.stringify(petApi));
    await writeFile(
      join(cwd, "options.json"),
      JSON.stringify({
        source: { kind: "file", path: "" },
        output: { directory: "" },
      })
    );

    const config = ["--config", "options.json"];
    await expect(run(cwd, ...config)).rejects.toHaveProperty(
      "stderr",
      expect.stringContaining("INVALID_OPTION")
    );
    await expect(
      run(cwd, ...config, "--path", "pets.json")
    ).rejects.toHaveProperty(
      "stderr",
      expect.stringContaining("destination directory")
    );

    await run(cwd, ...config, "--path", "pets.json", "--output", "sdk");
    await expect(
      readFile(join(cwd, "sdk/index.ts"), "utf-8")
    ).resolves.toContain("createClient");
  });

  it("prefers the TypeScript config and keeps its plugins when a flag replaces the source", async () => {
    const cwd = await temporaryConfigDirectory();
    await writeFile(join(cwd, "pets.json"), JSON.stringify(petApi));
    await writeFile(join(cwd, "swagger-typescript-api.config.json"), "{}");
    await writeFile(
      join(cwd, "swagger-typescript-api.config.ts"),
      `import { defineConfig } from "swagger-typescript-api";
export default defineConfig({
  source: { kind: "file", path: "missing.json" },
  client: false,
  plugins: [{ name: "filter", transformOperation: () => null }],
});`
    );

    const result = await run(cwd, "-p", "pets.json");

    expect(result.stdout).toBe("+ index.ts\n");
    await expect(
      readFile(join(cwd, "generated/index.ts"), "utf-8")
    ).resolves.not.toContain("UpdatePetInput");
  });

  it.each([
    "async () => null",
    'async () => ({ path: "/changed" })',
    'async () => { throw new Error("failed filter"); }',
    '() => { const failed = Promise.reject(new Error("failed filter")); return { then: failed.then.bind(failed) }; }',
    '() => ({ get then() { const failed = Promise.reject(new Error("failed filter")); return failed.then.bind(failed); } })',
    "() => Object.create({ then() {} })",
    "() => Object.assign(() => null, { then() {} })",
    "() => Object.assign([], { then() {} })",
  ])(
    "rejects the asynchronous transform %s before writing",
    async (transform) => {
      const cwd = await temporaryConfigDirectory();
      await writeFile(join(cwd, "pets.json"), JSON.stringify(petApi));
      await writeFile(
        join(cwd, "swagger-typescript-api.config.ts"),
        `import { defineConfig } from "swagger-typescript-api";
export default defineConfig({
  plugins: [{ name: "exclude", transformOperation: ${transform} }],
});`
      );

      const failed = run(cwd, "-p", "pets.json");
      await expect(failed).rejects.toMatchObject({ code: 1, stdout: "" });
      await expect(failed).rejects.toHaveProperty(
        "stderr",
        expect.stringMatching(
          /\[PLUGIN_ERROR\].*exclude.*transformOperation.*updatePet.*synchronous/u
        )
      );
      await expect(failed).rejects.toHaveProperty(
        "stderr",
        expect.not.stringContaining("failed filter")
      );
      await expect(readdir(join(cwd, "generated"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
  );

  it.each(["mapScalar", "selectEnumStyle", "proposeName", "emitExtra"])(
    "reports an asynchronous %s rejection without an unhandled error",
    async (hook) => {
      const cwd = await temporaryConfigDirectory();
      await writeFile(join(cwd, "pets.json"), JSON.stringify(petApi));
      await writeFile(
        join(cwd, "swagger-typescript-api.config.ts"),
        `export default {
  plugins: [{ name: "delayed", async ${hook}() { throw new Error("hook rejection"); } }],
};`
      );

      const failed = run(cwd, "-p", "pets.json");
      await expect(failed).rejects.toMatchObject({ code: 1, stdout: "" });
      await expect(failed).rejects.toHaveProperty(
        "stderr",
        expect.stringContaining(
          `[PLUGIN_ERROR] Plugin delayed failed. ${hook} must be synchronous.`
        )
      );
      await expect(failed).rejects.toHaveProperty(
        "stderr",
        expect.not.stringContaining("hook rejection")
      );
      await expect(readdir(join(cwd, "generated"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
  );

  it("requires a default configuration object even when --path supplies a source", async () => {
    const cwd = await temporaryDirectory();
    await writeFile(join(cwd, "options.ts"), "export const client = false;");

    await expect(
      run(cwd, "--config", "options.ts", "-p", "pets.json")
    ).rejects.toHaveProperty(
      "stderr",
      expect.stringContaining("export default defineConfig")
    );
  });

  it.each([
    ["swagger-typescript-api.config.json", []],
    ["custom options.json", ["--config", "custom options.json"]],
  ] as const)("names %s when its JSON is malformed", async (file, args) => {
    const cwd = await temporaryDirectory();
    await writeFile(join(cwd, file), '{"source":');

    await expect(run(cwd, ...args)).rejects.toMatchObject({
      code: 1,
      stdout: "",
      stderr: `Invalid JSON in ${file}\n`,
    });
  });

  it("rejects malformed UTF-8 in a JSON output path before writing", async () => {
    const cwd = await temporaryDirectory();
    const file = "options.json";
    await writeFile(join(cwd, "pets.json"), JSON.stringify(petApi));
    await writeFile(
      join(cwd, file),
      Buffer.concat([
        Buffer.from('{"output":{"directory":"sdk-'),
        Buffer.from([0xff]),
        Buffer.from('"}}'),
      ])
    );

    await expect(
      run(cwd, "--config", file, "-p", "pets.json")
    ).rejects.toMatchObject({
      code: 1,
      stdout: "",
      stderr: `Invalid JSON in ${file}\n`,
    });
    await expect(readdir(cwd)).resolves.not.toContain("sdk-\uFFFD");
  });

  it("rejects plugins in an explicitly selected JSON config", async () => {
    const cwd = await temporaryDirectory();
    await writeFile(
      join(cwd, "options.json"),
      JSON.stringify({ plugins: [{ name: "filter" }] })
    );

    await expect(run(cwd, "--config", "options.json")).rejects.toHaveProperty(
      "stderr",
      expect.stringContaining(
        "Plugins require a trusted TypeScript configuration"
      )
    );
  });

  it("lists files removed by --clean after written files", async () => {
    const cwd = await temporaryDirectory();
    await writeFile(join(cwd, "pets.json"), JSON.stringify(petApi));
    await writeFile(
      join(cwd, "swagger-typescript-api.config.json"),
      JSON.stringify({
        source: { kind: "file", path: "pets.json" },
        output: { clean: true },
      })
    );
    await run(cwd);

    const keep = await run(cwd, "--no-client", "--no-clean");
    expect(keep.stdout).toBe("+ index.ts\n");

    const { stdout } = await run(cwd, "--no-client", "--clean");

    expect(stdout).toMatch(/^\+ index\.ts\n(?:- .+\n)+$/u);
    expect(stdout).toContain("- runtime.ts\n");
  });

  const removedFlags = [
    "--target",
    "--name",
    "-n",
    "--layout",
    "--group-by",
    "--no-format",
    "--format",
    "--quiet",
    "--verbose",
  ];

  it.each([
    { args: [], received: "no command" },
    { args: ["-p", "schema.json", "-o", "out"], received: '"-p"' },
    { args: ["-pschema.json"], received: '"-p"' },
    { args: ["--path=schema.json"], received: '"--path"' },
    { args: ["make", "-p", "schema.json"], received: '"make"' },
  ])(
    "explains how to generate when given $args",
    async ({ args, received }) => {
      await expect(runCli(process.cwd(), ...args)).rejects.toMatchObject({
        code: 1,
        stdout: "",
        stderr: `Expected command "generate", received ${received}. Use sta generate -p <spec> -o <directory>.\n`,
      });
    }
  );

  it("directs generate-templates users to plugins", async () => {
    const failed = runCli(process.cwd(), "generate-templates");
    await expect(failed).rejects.toMatchObject({ code: 1 });
    await expect(failed).rejects.toHaveProperty(
      "stderr",
      expect.stringContaining("TypeScript plugins")
    );
  });

  it("shows only supported flags in help", async () => {
    const { stdout } = await run(process.cwd(), "--help");

    expect(stdout).toContain("--no-client");
    expect(stdout).toContain("--enum-style");

    for (const flag of removedFlags) {
      expect(stdout.split(/[,=\s]+/u)).not.toContain(flag);
    }
  });

  it.each(removedFlags)("rejects removed flag %s", async (flag) => {
    const failed = run(process.cwd(), flag);
    await expect(failed).rejects.toMatchObject({ code: 1 });
    await expect(failed).rejects.toHaveProperty(
      "stderr",
      expect.stringContaining(`Unknown option '${flag}'`)
    );
  });

  it.each([
    ["target", "js"],
    ["name", "Old"],
    ["layout", "single"],
    ["groupBy", "tag"],
    ["format", false],
  ] as const)("rejects %s in configuration files", async (key, value) => {
    const cwd = await temporaryDirectory();
    await writeFile(
      join(cwd, "options.json"),
      JSON.stringify({
        source: { kind: "file", path: "pets.json" },
        [key]: value,
      })
    );

    const failed = run(cwd, "--config", "options.json");
    await expect(failed).rejects.toMatchObject({ code: 1 });
    await expect(failed).rejects.toHaveProperty(
      "stderr",
      expect.stringContaining(`Unknown generation option ${key}`)
    );
  });

  it.each([
    { args: ["--axios"] },
    { args: ["--http-client", "fetch"] },
    { args: ["--http-client", "axios"] },
    { args: ["--client"] },
  ])("rejects removed transport flags $args", async ({ args }) => {
    const failed = run(process.cwd(), ...args);
    await expect(failed).rejects.toMatchObject({ code: 1 });
    await expect(failed).rejects.toHaveProperty(
      "stderr",
      expect.stringContaining("Fetch is built in")
    );
  });
});
