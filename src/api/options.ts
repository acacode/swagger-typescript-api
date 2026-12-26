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

export const enumStyles = [
  "const",
  "enum",
  "const-enum",
  "union",
] as const satisfies readonly GenerateOptions["enumStyle"][];

const nonBlank = z.string().refine((text) => text.trim().length > 0);
export const filePath = nonBlank.refine((path) => path.isWellFormed());

const sourceSchema = z
  .discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("file"), path: filePath }),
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
  selectValidation: z.function().optional(),
  transformOperation: z.function().optional(),
  mapSchema: z.function().optional(),
  mapScalar: z.function().optional(),
  selectEnumStyle: z.function().optional(),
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

  ctx.addIssue(
    key === undefined || key === "name"
      ? "Every plugin needs a name."
      : `Invalid ${String(key)} hook on plugin ${value.name}`
  );

  return z.NEVER;
});

const invalidSource =
  "Invalid source. Provide a file path, HTTP(S) URL or document value.";

const generation = z.strictObject(
  {
    source: z.preprocess((value, ctx) => {
      // Check ownership before parsing, without re-reading input.source.
      if (
        z.util.isObject(value) &&
        !Object.hasOwn(value, "value") &&
        value["kind"] === "document"
      ) {
        ctx.addIssue(invalidSource);

        return z.NEVER;
      }

      return value;
    }, sourceSchema),
    validation: z
      .enum(["none", "zod"], "Expected validation to be none or zod")
      .exactOptional(),
    client: z.boolean("Expected a boolean for client").default(true),
    enumStyle: z
      .enum(
        enumStyles,
        `Expected enumStyle to be one of ${enumStyles.join(", ")}`
      )
      .default("const"),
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
const invalidHeaders = "Invalid source headers";
const invalidAccess = "Invalid source access options";

const headers = z
  .union([
    z.instanceof(Headers),
    entriesOf(z.string()),
    z.array(z.tuple([z.string(), z.string()])),
  ])
  .transform((value, ctx) => {
    try {
      return new Headers(value);
    } catch {
      ctx.addIssue(invalidHeaders);

      return z.NEVER;
    }
  });

export const accessSchema = z
  .strictObject({
    roots: locations,
    origins: locations,
    signal: z.instanceof(AbortSignal).optional(),
    headers: headers.optional(),
  })
  .transform((access): SourceAccess => ({
    ...(access.roots && { roots: access.roots }),
    ...(access.origins && { origins: access.origins }),
    ...(access.signal && { signal: access.signal }),
    ...(access.headers && { headers: access.headers }),
  }));

export const writeSchema = z.strictObject({
  directory: filePath,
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

const aborted = Object.getOwnPropertyDescriptor(
  AbortSignal.prototype,
  "aborted"
);

export function isAborted(signal?: AbortSignal) {
  return signal !== undefined && aborted?.get?.call(signal) === true;
}

function validateSignal(signal: AbortSignal) {
  try {
    // The native getter throws for objects that merely inherit AbortSignal.prototype.
    isAborted(signal);

    return signal;
  } catch {
    throw new GenerationError("INVALID_OPTION", invalidAccess);
  }
}

export function captureAccess(access: SourceAccess) {
  if (!z.util.isObject(access)) {
    return { access };
  }

  const { signal } = access;

  return {
    signal: signal instanceof AbortSignal ? validateSignal(signal) : undefined,
    access: new Proxy(access, {
      get(target, key) {
        return key === "signal" ? signal : target[key];
      },
    }),
  };
}

interface ValidatedOptions {
  config: Options;
  access: SourceAccess;
}

export function options(
  input: GenerateOptions,
  access: SourceAccess
): ValidatedOptions {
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

    if (field === "headers") {
      throw new GenerationError("INVALID_OPTION", invalidHeaders);
    }

    const message =
      field === "roots" || field === "origins"
        ? "Expected a list of roots or origins"
        : invalidAccess;

    throw new GenerationError("INVALID_OPTION", message);
  }

  return { config: parsed.data, access: checked.data };
}
