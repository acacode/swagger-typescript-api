#!/usr/bin/env node
import { existsSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { parseArgs } from "node:util";

import { loadConfig } from "c12";
import { defineCommand, renderUsage } from "citty";
import * as z from "zod";

import { accessSchema, nonBlank, referenceModes } from "./api/options.ts";
import { packageVersion } from "./assets.ts" with { type: "macro" };
import { generateApi, writeFiles } from "./index.ts";
import type {
  GenerateOptions,
  SourceAccess,
  Source,
  WriteOptions,
} from "./index.ts";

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
  config: { type: "string", description: "TypeScript or JSON configuration" },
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

type Config = Partial<GenerateOptions> & {
  access?: SourceAccess;
  write?: Partial<WriteOptions>;
};

// Validate only what the CLI reads before command-line overrides take effect.
const configSchema = z.looseObject({
  access: accessSchema.optional(),
  write: z.looseObject({}).optional(),
});

// Leave malformed paths for the API to diagnose, instead of resolving them to cwd.
const configPath = (cwd: string, path: string) =>
  nonBlank.safeParse(path).success ? resolve(cwd, path) : path;

async function configuration(
  specified?: string
): Promise<{ config: Config; cwd: string }> {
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

  const cwd = dirname(resolve(file));

  const { config } = await loadConfig<Config>({
    cwd,
    configFile: basename(file),
    configFileRequired: true,
    rcFile: false,
    globalRc: false,
    packageJson: false,
    giget: false,
    dotenv: false,
    envName: false,
    extend: false,
  });

  if (!configSchema.safeParse(config).success) {
    throw new Error("Invalid configuration");
  }

  if (file.endsWith(".json") && (config.plugins?.length ?? 0) > 0) {
    throw new Error("Plugins require a trusted TypeScript configuration");
  }

  return { config, cwd };
}

function getSource(
  path: string | undefined,
  configured: Source | undefined,
  cwd: string
): Source {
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
  const { write, access, ...options } = config;
  const source = getSource(values.path, options.source, cwd);

  const overrides = {
    client: values.client,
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

  const result = await generateApi(input, resolvedAccess);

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
    (write?.directory === undefined
      ? "./generated"
      : configPath(cwd, write.directory));

  const resultFiles = await writeFiles(result, {
    ...write,
    directory,
    clean: values.clean ?? write?.clean ?? false,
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

  if (action !== "generate") {
    throw new Error(
      "Use sta generate --help. Template generation has been replaced by TypeScript plugins."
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
    console.error(error instanceof Error ? error.message : "Generation failed");
    process.exitCode = 1;
  }
}

void run();
