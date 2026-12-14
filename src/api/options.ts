import * as z from "zod";

import { entriesOf } from "../input/values.ts";
import { GenerationError } from "../ir.ts";
import type { Options } from "../ir.ts";
import type {
  GenerateOptions,
  SourceAccess,
  Source,
  Plugin,
} from "./contracts.ts";

export const referenceModes = [
  "same-source",
  "document",
  "allow-list",
] as const satisfies readonly GenerateOptions["references"][];

export const nonBlank = z.string().refine((text) => text.trim().length > 0);

const sourceSchema = z
  .discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("file"), path: nonBlank }),
    z.strictObject({
      kind: z.literal("url"),
      url: z.string().regex(/^https?:\/\//iu),
    }),
    z.strictObject({
      kind: z.literal("document"),
      value: z.unknown(),
      baseUri: z.string().optional(),
    }),
  ])
  .transform((source): Source => {
    if (source.kind !== "document") {
      return source;
    }

    const { kind, value, baseUri } = source;

    return baseUri === undefined ? { kind, value } : { kind, value, baseUri };
  });

const pluginMetadata = z.object({
  name: nonBlank,
  apiVersion: z.literal(1),
  transformOperation: z.function().optional(),
  mapScalar: z.function().optional(),
  proposeName: z.function().optional(),
  emitExtra: z.function().optional(),
});

// Validation must keep the plugin instance as the receiver of its hooks.
const plugin = z.transform((value: Plugin, ctx) => {
  const result = pluginMetadata.safeParse(value);

  if (result.success) {
    return value;
  }

  const key = result.error.issues[0]?.path[0];
  let message = "Every plugin needs a name.";

  if (key === "apiVersion") {
    message = `Plugin ${value.name} requires apiVersion 1.`;
  } else if (key !== undefined && key !== "name") {
    message = `Invalid ${String(key)} hook on plugin ${value.name}`;
  }

  ctx.addIssue(message);

  return z.NEVER;
});

const invalidSource =
  "Invalid source. Provide a file path, HTTP(S) URL or document value.";

const generation = z.strictObject(
  {
    source: sourceSchema,
    client: z.boolean("Expected a boolean for client").default(true),
    references: z
      .enum(
        referenceModes,
        `Expected references to be one of ${referenceModes.join(", ")}`
      )
      .default("same-source"),
    plugins: z.array(plugin, "Expected an array of plugins").default([]),
  },
  "Expected an object for generation"
);

const locations = z.array(z.string().min(1)).optional();

export const accessSchema = z.strictObject({
  roots: locations,
  origins: locations,
  signal: z.instanceof(AbortSignal).optional(),
  headers: z
    .union([
      z.instanceof(Headers),
      entriesOf(z.string()),
      z.array(z.tuple([z.string(), z.string()])),
    ])
    .optional(),
});

export const writeSchema = z.strictObject({
  directory: nonBlank,
  clean: z.boolean().default(false),
});

export function unknownOption(scope: string, key: string) {
  const hint = [
    "httpClientType",
    "axios",
    "httpClient",
    "--axios",
    "--http-client",
  ].includes(key)
    ? "Fetch is built in. Remove the transport selector."
    : "See the migration guide for the new API.";

  return `Unknown ${scope} option ${key}. ${hint}`;
}

function invalidOption(issue: z.core.$ZodIssue) {
  const [key = "generation"] = issue.path;

  if (issue.code === "unrecognized_keys") {
    return unknownOption(String(key), String(issue.keys[0]));
  }

  if (key === "source") {
    return issue.path.length === 1 && issue.code === "invalid_type"
      ? "Specify a source with kind file, url or document."
      : invalidSource;
  }

  return issue.message;
}

export function options(input: GenerateOptions, access: SourceAccess): Options {
  const parsed = generation.safeParse(input);

  if (!parsed.success) {
    const [first] = parsed.error.issues;

    const issue =
      parsed.error.issues.find(
        (item) => item.code === "unrecognized_keys" && item.path.length === 0
      ) ?? first;

    throw new GenerationError(
      "INVALID_OPTION",
      issue ? invalidOption(issue) : "Invalid generation options"
    );
  }

  if (
    parsed.data.source.kind === "document" &&
    !Object.hasOwn(input.source, "value")
  ) {
    throw new GenerationError("INVALID_OPTION", invalidSource);
  }

  const checked = accessSchema.safeParse(access);

  if (!checked.success) {
    const [issue] = checked.error.issues;

    if (issue?.code === "unrecognized_keys") {
      throw new GenerationError(
        "INVALID_OPTION",
        unknownOption("access", String(issue.keys[0]))
      );
    }

    const field = issue?.path[0];

    const message =
      field === "roots" || field === "origins"
        ? "Expected a list of roots or origins"
        : "Invalid source access options";

    throw new GenerationError("INVALID_OPTION", message);
  }

  return parsed.data;
}
