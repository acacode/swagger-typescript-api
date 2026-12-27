import { copyFile, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import site from "../../docs/docs.json" with { type: "json" };
import type { FetchMode } from "../support.ts";
import { fetchModes } from "../support.ts";
import {
  temporaryClientDirectory,
  temporaryConfigDirectory,
  temporaryDirectory,
} from "../temporary.ts";
import { execute, runCli, runExample } from "./process.ts";

const page = async (name: string) =>
  await readFile(join("docs", `${name}.mdx`), "utf-8");

function snippet(source: string, fence: string) {
  const start = `\`\`\`${fence}\n`;
  const index = source.indexOf(start);
  const end = source.indexOf("\n```", index + start.length);

  if (index === -1 || end === -1) {
    throw new Error(`Missing example ${fence}`);
  }

  return source.slice(index + start.length, end);
}

const validationArgs = (mode: FetchMode) =>
  mode === "zod" ? ["--validation", mode] : [];

describe("Docs7 examples", () => {
  it.each(fetchModes)(
    "compiles and runs the README quickstart (%s)",
    { timeout: 30_000 },
    async (mode) => {
      const readme = await readFile("README.md", "utf-8");

      const cwd = await (mode === "zod"
        ? temporaryClientDirectory()
        : temporaryDirectory());

      const command = snippet(readme, "sh")
        .split("\n")
        .find((line) => line.startsWith("npx sta generate "));

      if (command === undefined) {
        throw new Error("Missing README generation command");
      }

      await writeFile(
        join(cwd, "openapi.yaml"),
        snippet(await page("index"), "yaml pets.yaml")
      );
      await runCli(
        cwd,
        ...command.split(" ").slice(2),
        ...validationArgs(mode)
      );
      const example = snippet(readme, "ts");

      const { stdout } = await runExample(
        cwd,
        `
      globalThis.fetch = async () => Response.json({id:42,name:"Tama"});
      ${example}
    `
      );

      expect(stdout.trim()).toBe("Tama");

      await writeFile(
        join(cwd, "responses.ts"),
        snippet(await page("responses"), "ts")
      );
      await writeFile(
        join(cwd, "quickstart.ts"),
        snippet(await page("index"), "ts demo.ts")
      );
      await execute(
        process.execPath,
        [
          resolve("node_modules/typescript/bin/tsc"),
          "--strict",
          "--noEmit",
          "--allowImportingTsExtensions",
          "demo.ts",
          "responses.ts",
          "quickstart.ts",
        ],
        { cwd }
      );
    }
  );

  it("documents every CLI option in the README and the linked guide (#1638)", async () => {
    const readme = await readFile("README.md", "utf-8");
    expect(readme).toContain("](docs/cli.mdx)");

    const { stdout } = await runCli(process.cwd(), "generate", "--help");
    const flags = stdout.match(/--[a-z-]+/gu) ?? [];
    expect(flags).toContain("--path");

    for (const guide of [readme, await page("cli")]) {
      const options = guide.match(/^\|[^|]+/gmu)?.join("\n");

      for (const flag of flags) {
        expect(options).toContain(`\`${flag}\``);
      }
    }
  });

  it("Docs7 lists each guide once and internal links resolve", async () => {
    const pages = site.navigation.groups.flatMap((group) => group.pages);
    const files = await readdir("docs");
    expect(pages.map((name) => `${name}.mdx`).toSorted()).toStrictEqual(
      files.filter((name) => name.endsWith(".mdx")).toSorted()
    );

    const targets = new Set<string>();
    const links = new Set<string>();

    for (const name of pages) {
      const route = name === "index" ? "/" : `/${name}`;
      const mdx = await page(name);
      const source = mdx.replaceAll(/^```.*?^```$/gmsu, "");
      expect(source).toMatch(/^---\ntitle: "[^"]+"/u);
      targets.add(route);

      for (const heading of source.match(/^#{1,6} .+$/gmu) ?? []) {
        const slug = heading
          .toLowerCase()
          .replaceAll(/[^\p{L}\p{N}\s_-]/gu, "")
          .trim()
          .replaceAll(/\s+/gu, "-");

        targets.add(`${route}#${slug}`);
      }

      const base = new URL(route, "https://docs.example");

      for (const link of source.match(/(?<=\]\()[^)]*/gu) ?? []) {
        const target = new URL(link, base);

        if (target.origin === base.origin) {
          links.add(decodeURI(target.pathname + target.hash));
        }
      }
    }

    expect([...links].filter((link) => !targets.has(link))).toStrictEqual([]);
  });

  it("validates the documented object keys and array items", async () => {
    const guide = await page("cli");

    const schema = (heading: string) =>
      snippet(guide.slice(guide.indexOf(heading)), "yaml").replaceAll(
        /^/gmu,
        "      "
      );

    const cwd = await temporaryClientDirectory();
    await writeFile(
      join(cwd, "keys.yaml"),
      `
openapi: 3.1.2
info: { title: Counters, version: "1" }
paths: {}
components:
  schemas:
    Counters:
${schema("### Validate object keys")}
    Values:
${schema("### Validate array items")}
`
    );
    await runCli(cwd, "generate", "-p", "keys.yaml", "--validation", "zod");

    const { stdout } = await runExample(
      cwd,
      `
      import { CountersSchema, ValuesSchema } from "./generated/index.ts";
      const examples = [
        { label: "Pets", "x-count": 2 },
        { "x-count": -1 },
        { "x-count": "two" },
        { colour: "red" },
      ];
      const arrays = [[1, "a", 2], [1, false], [1, 1], [1, 2, 3], ["a"]];
      console.log(JSON.stringify({
        keys: examples.map(value => CountersSchema.safeParse(value).success),
        items: arrays.map(value => ValuesSchema.safeParse(value).success),
      }));
      `
    );

    expect(JSON.parse(stdout)).toStrictEqual({
      keys: [true, false, false, false],
      items: [true, false, false, false, false],
    });
  });

  it("groups the event stream by its parent tag and sends the whole query", async () => {
    const requests = await page("requests");
    const responses = await page("responses");

    const query = snippet(requests, "yaml querystring").replaceAll(
      /^/gmu,
      "      "
    );

    const events = snippet(responses, "yaml events");
    const plugin = snippet(await page("plugins"), "ts by-parent.ts");
    const cwd = await temporaryConfigDirectory();
    await writeFile(
      join(cwd, "swagger-typescript-api.config.ts"),
      `
import { defineConfig } from "swagger-typescript-api";
${plugin}
export default defineConfig({
  source: { kind: "file", path: "events.yaml" },
  plugins: [byParent],
});
`
    );
    await writeFile(
      join(cwd, "events.yaml"),
      `
openapi: 3.2.1
info: { title: Updates, version: "1" }
tags:
  - name: updates
    kind: nav
  - name: logs
    parent: updates
paths:
  /logs:
    get:
      operationId: watch
      tags: [logs]
${query}
      responses:
        "200":
          description: Updates
          content:
            text/event-stream:
              $ref: '#/components/mediaTypes/Updates'
${events}
`
    );

    await runCli(cwd, "generate");

    const { stdout } = await runExample(
      cwd,
      `
      import { createClient } from "./generated/index.ts";
      const client = createClient({
        baseUrl: "https://example.test",
        fetch: async request => {
          console.log(request.url);
          return new Response('id: 3\\nevent: update\\ndata: {"id":1}\\nretry: 1000\\n\\n', {
            headers: { "Content-Type": "text/event-stream" },
          });
        },
      });
      ${snippet(responses, "ts watch.ts")}
      `
    );

    expect(stdout.trim().split("\n")).toStrictEqual([
      "https://example.test/logs?topic=red+fox",
      '3 update {"id":1} 1000n',
    ]);
  });

  it("distinguishes a single tag from a one-element list in both response formats", async () => {
    const schema = snippet(await page("responses"), "yaml alternatives");
    const cwd = await temporaryClientDirectory();
    await writeFile(
      join(cwd, "tags.yaml"),
      `
openapi: 3.2.1
info: { title: Tags, version: "1" }
components:
  schemas:
    Tags:
${schema.replaceAll(/^/gmu, "      ")}
paths:
  /tags:
    get:
      operationId: read
      responses:
        "200":
          description: Tags
          content:
            application/x-www-form-urlencoded:
              schema: { $ref: '#/components/schemas/Tags' }
            multipart/form-data:
              schema: { $ref: '#/components/schemas/Tags' }
`
    );

    await runCli(cwd, "generate", "-p", "tags.yaml");

    const { stdout } = await runExample(
      cwd,
      `
      import { createClient } from "./generated/index.ts";
      const results = [];
      for (const form of [FormData, URLSearchParams]) {
        for (const kind of ["single", "many"]) {
          const fields = new form();
          fields.append("tags", "red");
          fields.append("kind", kind);
          const { tags } = createClient({
            baseUrl: "https://example.test",
            fetch: async () => new Response(fields),
          });
          const { body } = await tags.read();
          if (body.kind !== "decoded") throw new Error(body.kind);
          results.push(body.data);
        }
      }
      console.log(JSON.stringify(results));
      `
    );

    const replies = [
      { kind: "single", tags: "red" },
      { kind: "many", tags: ["red"] },
    ];

    expect(JSON.parse(stdout)).toStrictEqual([...replies, ...replies]);
  });

  it("runs the documented multipart upload", async () => {
    const requests = await page("requests");
    const section = requests.slice(requests.indexOf("## Upload files"));
    const body = snippet(section, "yaml").replaceAll(/^/gmu, "      ");
    const cwd = await temporaryClientDirectory();
    await writeFile(
      join(cwd, "upload.yaml"),
      `
openapi: 3.1.2
info: { title: Upload, version: "1" }
paths:
  /files:
    post:
      operationId: upload
${body}
      responses:
        "204": { description: Uploaded }
`
    );
    await runCli(cwd, "generate", "-p", "upload.yaml");

    const { stdout } = await runExample(
      cwd,
      `
      import {createClient} from "./generated/index.ts";
      const front = new File(["front"],"front.png");
      const back = new File(["back"],"back.png");
      const client = createClient({baseUrl:"https://example.test",fetch:async request=>{
        const fields=await request.formData();
        const files=fields.getAll("images").map(f=>[f.name,f.type]);
        const data=await new Response(fields.get("metadata")).json();
        console.log(JSON.stringify({files,data}));
        return new Response(null,{status:204});
      }});
      ${snippet(section, "ts")}
    `
    );

    expect(JSON.parse(stdout)).toStrictEqual({
      files: [
        ["front.png", "image/png"],
        ["back.png", "image/png"],
      ],
      data: { caption: "Cover" },
    });
  });

  it("sends and reads the guide's ordered gallery through one reusable media type", async () => {
    const guide = await page("requests");
    const cwd = await temporaryClientDirectory();
    await writeFile(
      join(cwd, "gallery.yaml"),
      `
openapi: 3.2.1
info: { title: Gallery, version: "1" }
paths:
  /files:
    post:
      operationId: upload
      requestBody:
        required: true
        content:
          multipart/mixed: { $ref: "#/components/mediaTypes/Gallery" }
      responses:
        "200":
          description: Gallery
          content:
            multipart/mixed: { $ref: "#/components/mediaTypes/Gallery" }
${snippet(guide, "yaml ordered")}
`
    );
    await runCli(cwd, "generate", "-p", "gallery.yaml");

    const { stdout } = await runExample(
      cwd,
      `
      import { createClient } from "./generated/index.ts";
      const front = new Blob(["front"]);
      const back = new Blob(["back"]);
      const client = createClient({
        baseUrl: "https://example.test",
        fetch: request => Promise.resolve(new Response(request.body, { headers: request.headers })),
      });
      const reply = ${snippet(guide, "ts ordered.ts")}
      const [meta, ...images] = reply.body.data;
      console.log(JSON.stringify([meta, ...await Promise.all(images.map(async image => [image.type, await image.text()]))]));
      `
    );

    expect(JSON.parse(stdout)).toStrictEqual([
      { title: "Cover" },
      ["image/png", "front"],
      ["image/png", "back"],
    ]);
  });

  it("the Docs7 quickstart generates a runnable client", async () => {
    const guide = await page("index");

    const command = guide
      .split("\n")
      .find((line) => line.startsWith("npx sta generate "));

    if (command === undefined) {
      throw new Error("Missing quickstart command");
    }

    const args = command.split(" ").slice(2);
    const cwd = await temporaryClientDirectory();

    await writeFile(join(cwd, "pets.yaml"), snippet(guide, "yaml pets.yaml"));
    await runCli(cwd, ...args);

    const { stdout: output } = await runExample(
      cwd,
      snippet(guide, "ts demo.ts")
    );

    expect(output.trim()).toBe(snippet(guide, "text"));

    await runCli(cwd, ...args, "--validation", "zod");

    const checked = await runExample(cwd, snippet(guide, "ts demo.ts"));
    expect(checked.stdout.trim()).toBe(snippet(guide, "text"));

    const validation = await runExample(
      cwd,
      snippet(await page("cli"), "ts validate.ts")
    );

    expect(validation.stdout.trim()).toBe("Tama\nfalse");

    const contracts = await readFile(
      join(cwd, "generated/contracts.ts"),
      "utf-8"
    );

    expect(contracts).toContain("GetPetInput");
    expect(contracts).toContain("GetPetResult");
  });

  it.each(fetchModes)(
    "the migration example distinguishes parsing and validation (%s)",
    { timeout: 30_000 },
    async (mode) => {
      const guide = await page("migration");
      const cwd = await temporaryClientDirectory();

      await writeFile(
        join(cwd, "pets.yaml"),
        snippet(await page("index"), "yaml pets.yaml")
      );
      await runCli(
        cwd,
        ...snippet(guide, "sh").split(" ").slice(2),
        ...validationArgs(mode)
      );

      const request = async (
        status: number,
        contentType: string,
        payload = "{"
      ) => {
        const { stderr } = await runExample(
          cwd,
          `
        globalThis.fetch = async () => new Response(${JSON.stringify(payload)}, {
          status: ${status}, headers: { "Content-Type": "${contentType}" }
        });
        ${snippet(guide, "ts call.ts")}
        `
        );

        return stderr;
      };

      const mismatch = await request(200, "application/json", '{"id":42}');
      expect(mismatch.includes("Invalid response (HTTP 200)")).toBe(
        mode === "zod"
      );

      const invalid = await request(200, "application/json");
      expect(invalid).toContain("Invalid response (HTTP 200)");
      expect(invalid).toContain("SyntaxError");
      await expect(request(200, "text/plain")).resolves.toContain(
        "Untyped response (HTTP 200)"
      );
      await expect(request(201, "application/json")).resolves.toContain(
        "Untyped response (HTTP 201)"
      );
    }
  );

  it("groups operations with a configurable plugin imported from a TypeScript module", async () => {
    const cwd = await temporaryConfigDirectory();
    await writeFile(
      join(cwd, "by-path-segment.ts"),
      snippet(await page("plugins"), "ts by-path-segment.ts")
    );
    await writeFile(
      join(cwd, "swagger-typescript-api.config.ts"),
      `import { defineConfig } from "swagger-typescript-api";
import { byPathSegment } from "./by-path-segment.ts";
export default defineConfig({ plugins: [byPathSegment(1)] });`
    );
    await writeFile(
      join(cwd, "pets.yaml"),
      snippet(await page("index"), "yaml pets.yaml")
        .replace("/pets/{id}", "/v1/pets/{id}")
        .replace("tags: [pets]", "tags: [legacy]")
    );
    await runCli(cwd, "generate", "-p", "pets.yaml");

    const { stdout } = await runExample(
      cwd,
      `import { createClient } from "./generated/index.ts";
const client = createClient({ baseUrl: "https://pets.example.com" });
console.log(Object.keys(client.pets).join(","));`
    );

    expect(stdout.trim()).toBe("getPet");
  });

  it("enables Zod with the documented validation config and command", async () => {
    const cwd = await temporaryConfigDirectory();
    const guide = await page("plugins");
    const section = guide.slice(guide.indexOf("## Enable Zod validation"));
    const file = "validation.config.ts";

    await writeFile(
      join(cwd, "pets.yaml"),
      snippet(await page("index"), "yaml pets.yaml")
    );
    await writeFile(join(cwd, file), snippet(section, `ts ${file}`));
    await runCli(cwd, ...snippet(section, "sh").split(" ").slice(2));

    const output = await readFile(join(cwd, "generated/index.ts"), "utf-8");
    expect(output).toContain("PetSchema");
  });

  it("loads the documented TypeScript configs for plugins and cleanup", async () => {
    const cwd = await temporaryConfigDirectory();
    const file = "swagger-typescript-api.config.ts";

    const saveConfig = async (guide: string) => {
      await writeFile(
        join(cwd, file),
        snippet(await page(guide), `ts ${file}`)
      );
    };

    await writeFile(
      join(cwd, "pets.yaml"),
      snippet(await page("index"), "yaml pets.yaml")
    );
    await saveConfig("plugins");
    await runCli(cwd, "generate");

    const routes = await readFile(join(cwd, "generated/routes.json"), "utf-8");

    expect(JSON.parse(routes)).toStrictEqual([
      { method: "get", path: "/pets/{id}" },
    ]);

    await saveConfig("cli");
    const { stdout } = await runCli(cwd, "generate", "--no-client");
    expect(stdout).toContain("- runtime.ts\n");
  });
});

async function generateFromGuide(
  cwd: string,
  name: string,
  mode: FetchMode = "default"
) {
  const guide = await readFile(join("pages", name), "utf-8");

  const command = guide
    .split("\n")
    .find((line) => line.startsWith("npx sta generate "));

  if (command === undefined) {
    throw new Error(`Missing generation command in ${name}`);
  }

  await copyFile("pages/public/pets.yaml", join(cwd, "pets.yaml"));
  await runCli(cwd, ...command.split(" ").slice(2), ...validationArgs(mode));

  return snippet(guide, "ts");
}

describe("GitHub Pages guides", () => {
  it("runs the quickstart and regenerates the client from the saved config", async () => {
    const cwd = await temporaryConfigDirectory();
    const example = await generateFromGuide(cwd, "index.md");
    const first = await runExample(cwd, example);
    expect(first.stdout.trim()).toBe("Tama");

    const config = await readFile("pages/config.md", "utf-8");
    await writeFile(
      join(cwd, "swagger-typescript-api.config.ts"),
      snippet(config, "ts")
    );
    await runCli(cwd, ...snippet(config, "sh").split(" ").slice(2));
    const second = await runExample(cwd, example);
    expect(second.stdout.trim()).toBe("Tama");
  });

  it.each(fetchModes)(
    "runs the request and error examples against the sample API (%s)",
    async (mode) => {
      const cwd = await temporaryClientDirectory();
      const quickstart = await generateFromGuide(cwd, "index.md", mode);
      const demo = await runExample(cwd, quickstart);
      expect(demo.stdout.trim()).toBe("Tama");

      const requests = await readFile("pages/requests.md", "utf-8");
      const list = await runExample(cwd, snippet(requests, "ts"));
      expect(list.stdout.trim()).toBe(
        "https://pets.example.com/pets?limit=5\nTama"
      );

      const create = await runExample(
        cwd,
        snippet(requests.slice(requests.indexOf("## Create a pet")), "ts")
      );

      expect(create.stdout.trim()).toBe("43 Milo");

      const errors = await readFile("pages/errors.md", "utf-8");
      const result = await runExample(cwd, snippet(errors, "ts"));
      expect(result.stdout.trim()).toBe("Pet not found\nInvalid JSON\nOffline");
    }
  );

  it("runs the same example with the plugin, CLI override and explicit Zod flag", async () => {
    const cwd = await temporaryConfigDirectory();
    const example = await generateFromGuide(cwd, "validation.md");

    const result = async () => {
      const { stdout } = await runExample(cwd, example);

      return stdout.trim();
    };

    await expect(result()).resolves.toBe("invalid");

    const guide = await readFile("pages/validation.md", "utf-8");
    await writeFile(
      join(cwd, "swagger-typescript-api.config.ts"),
      snippet(guide.slice(guide.indexOf("## Save the plugin")), "ts")
    );
    await runCli(cwd, "generate", "--validation", "none");
    await expect(result()).resolves.toBe("decoded");
    await runCli(cwd, "generate");
    await expect(result()).resolves.toBe("invalid");
    await expect(
      runCli(cwd, "generate", "--validation", "other")
    ).rejects.toHaveProperty(
      "stderr",
      expect.stringContaining("[INVALID_OPTION] Expected validation")
    );
  });

  it("type-checks the standalone example without Zod", async () => {
    const cwd = await temporaryDirectory();
    const example = await generateFromGuide(cwd, "types.md");
    await writeFile(join(cwd, "demo.ts"), example);

    const { stdout } = await execute(
      process.execPath,
      [
        resolve("node_modules/typescript/bin/tsc"),
        "--noEmit",
        "--allowImportingTsExtensions",
        "demo.ts",
      ],
      { cwd }
    );

    expect(stdout).toBe("");
  });
});
