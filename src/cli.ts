#!/usr/bin/env node
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { defineCommand, renderUsage } from "citty";
import * as z from "zod";

import {
  accessSchema,
  enumStyles,
  filePath,
  referenceModes,
} from "./api/options.ts";
import { packageVersion } from "./assets.ts" with { type: "macro" };
import * as Sta from "./index.ts";
import { errorMessage } from "./ir.ts";

const version = packageVersion();

const flags = {
  path: {
    type: "string",
    short: "p",
    description: "OpenAPI document path or HTTP(S) URL",
  },
  output: {
    type: "string",
    short: "o",
    description: "Output directory (default ./generated)",
  },
  references: { type: "string", description: referenceModes.join(", ") },
  "enum-style": {
    type: "string",
    description: `${enumStyles.join(", ")} (default const)`,
  },
  config: { type: "string", description: "TypeScript or JSON configuration" },
  validation: {
    type: "string",
    description: "Client schema validation: none (default) or zod",
  },
  client: {
    type: "boolean",
    description: "Generate contracts only",
  },
  clean: {
    type: "boolean",
    description: "Remove obsolete, unchanged generated files",
  },
} as const;

const command = defineCommand({
  meta: {
    name: "sta generate",
    version,
    description:
      "Generate TypeScript Fetch clients and contracts from Swagger or OpenAPI",
  },
  args: Object.fromEntries(
    Object.entries(flags).map(([key, flag]) => [
      key === "client" ? "no-client" : key,
      "short" in flag ? { ...flag, alias: flag.short } : flag,
    ])
  ),
});

// Validate only what the CLI reads before command-line overrides take effect.
const configSchema = z.looseObject({
  access: accessSchema.exactOptional(),
  output: z.looseObject({}).exactOptional(),
});

const configModule = z
  .object({ default: configSchema })
  .transform((mod) => mod.default);

// Leave malformed paths for the API to diagnose, instead of resolving them to cwd.
const configPath = (cwd: string, path: string) =>
  filePath.validate(path) ? resolve(cwd, path) : path;

async function readJsonConfig(file: string) {
  const bytes = await readFile(file);
  let value: unknown;

  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    value = JSON.parse(text);
  } catch (error) {
    throw new SyntaxError(`Invalid JSON in ${file}`, { cause: error });
  }

  return configSchema.safeParse(value);
}

async function configuration(
  specified?: string
): Promise<{ config: Sta.CliConfig; cwd: string }> {
  const file =
    specified ??
    [
      "swagger-typescript-api.config.ts",
      "swagger-typescript-api.config.json",
    ].find((path) => existsSync(path));

  if (file === undefined) {
    return { config: {}, cwd: process.cwd() };
  }

  if (!/\.(?:ts|json)$/u.test(file) || !existsSync(file)) {
    throw new Error("Expected an existing .ts or .json configuration");
  }

  const json = file.endsWith(".json");

  const loaded = json
    ? await readJsonConfig(file)
    : configModule.safeParse(await import(pathToFileURL(file).href));

  if (!loaded.success) {
    const field = loaded.error.issues[0]?.path[json ? 0 : 1];

    if (field !== undefined) {
      throw new Error(`Invalid ${String(field)} configuration in ${file}.`);
    }

    const hint = json
      ? "Expected a JSON object."
      : "Export a configuration object with export default defineConfig(...).";

    throw new Error(`Invalid configuration in ${file}. ${hint}`);
  }

  const config: Sta.CliConfig = loaded.data;

  if (json && (config.plugins?.length ?? 0) > 0) {
    throw new Error("Plugins require a trusted TypeScript configuration");
  }

  return { config, cwd: dirname(resolve(file)) };
}

function getSource(
  path: string | undefined,
  configured: Sta.Source | undefined,
  cwd: string
): Sta.Source {
  if (path !== undefined) {
    return /^https?:\/\//iu.test(path)
      ? { kind: "url", url: path }
      : { kind: "file", path: configPath(process.cwd(), path) };
  }

  if (!configured) {
    throw new Error("Supply --path or a source in the configuration.");
  }

  if (configured.kind === "file") {
    return { ...configured, path: configPath(cwd, configured.path) };
  }

  return configured;
}

async function generate(args: string[]) {
  const { values } = parseArgs({
    args,
    options: flags,
    allowNegative: true,
    strict: true,
  });

  const { cwd, config } = await configuration(values.config);
  const { output, access, ...options } = config;
  const source = getSource(values.path, options.source, cwd);

  const overrides = {
    client: values.client,
    validation: values.validation,
    enumStyle: values["enum-style"],
    references: values.references,
  };

  const input = {
    ...options,
    source,
    ...Object.fromEntries(
      Object.entries(overrides).filter(([, value]) => value !== undefined)
    ),
  };

  const resolvedAccess = access?.roots
    ? { ...access, roots: access.roots.map((root) => resolve(cwd, root)) }
    : access;

  const result = await Sta.generate(input, resolvedAccess);

  for (const d of result.diagnostics) {
    console.error(
      `[${d.code}]`,
      d.message,
      d.source ? `${d.source.uri}#${d.source.pointer}` : ""
    );
  }

  if (!result.ok) {
    process.exitCode = 1;

    return;
  }

  const directory =
    values.output ??
    (output?.directory === undefined
      ? "./generated"
      : configPath(cwd, output.directory));

  const resultFiles = await Sta.write(result, {
    ...output,
    directory,
    clean: values.clean ?? output?.clean ?? false,
  });

  for (const path of resultFiles.written) {
    console.log("+", path);
  }

  for (const path of resultFiles.removed) {
    console.log("-", path);
  }
}

async function main([action, ...args]: string[]) {
  if (action === "--version" || action === "-v" || args.includes("--version")) {
    console.log(version);

    return;
  }

  if (
    action === "--help" ||
    action === "-h" ||
    args.includes("--help") ||
    args.includes("-h")
  ) {
    console.log(await renderUsage(command));

    return;
  }

  if (action === "generate-templates") {
    throw new Error(
      "Use sta generate --help. Template generation has been replaced by TypeScript plugins."
    );
  }

  if (action !== "generate") {
    let received = action;

    if (action?.startsWith("-") === true) {
      received = action.startsWith("--")
        ? action.split("=", 1)[0]
        : action.slice(0, 2);
    }

    const name =
      received === undefined ? "no command" : JSON.stringify(received);

    throw new Error(
      `Expected command "generate", received ${name}. Use sta generate -p <spec> -o <directory>.`
    );
  }

  if (
    args.some(
      (arg) =>
        /^--(?:no-)?(?:axios|http-client|client)(?:=|$)/u.test(arg) &&
        arg !== "--no-client"
    )
  ) {
    throw new Error(
      "Fetch is built in. Remove transport selectors. Use --no-client for contracts only."
    );
  }

  await generate(args);
}

async function run() {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(errorMessage(error, "Generation failed"));
    process.exitCode = 1;
  }
}

void run();
