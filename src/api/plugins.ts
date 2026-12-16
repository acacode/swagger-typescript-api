import { isPromise } from "node:util/types";

import * as ts from "typescript/ast";
import * as z from "zod";

import { additionalMethodError } from "../dialects/methods.ts";
import { parameterIdentity, pathBindingError } from "../dialects/parameters.ts";
import type { Dialect } from "../dialects/positions.ts";
import { GenerationError } from "../ir.ts";
import type { ApiModel, Operation } from "../ir.ts";
import type {
  Plugin,
  SymbolView,
  OperationView,
  OperationPatch,
  GeneratedFile,
} from "./contracts.ts";
import { checkFiles, generatedFiles } from "./paths.ts";

export function callPlugin<T>(
  plugin: Plugin,
  run: () => T,
  source?: Operation["source"]
): T {
  try {
    return run();
  } catch (error) {
    throw new GenerationError(
      "PLUGIN_ERROR",
      `Plugin ${plugin.name} failed. ${error instanceof Error ? error.message : String(error)}`,
      source
    );
  }
}

export const validIdentifier =
  /^[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*$/u;

const proposedName = z.string().regex(validIdentifier);

function allowedName(name: string, role: SymbolView["role"]) {
  if (["arguments", "eval", "__proto__"].includes(name)) {
    return false;
  }

  const kind = ts
    .createScanner(false, ts.LanguageVariant.Standard, name)
    .scan();

  if (kind === ts.SyntaxKind.Identifier) {
    return true;
  }

  if (
    kind < ts.SyntaxKind.FirstContextualKeyword ||
    kind === ts.SyntaxKind.AwaitKeyword
  ) {
    return false;
  }

  const type = role === "model" || role === "input" || role === "result";

  return (
    !type ||
    !ts.isKeywordTypeKind(kind) ||
    kind === ts.SyntaxKind.IntrinsicKeyword
  );
}

export function proposeName(
  plugins: readonly Plugin[],
  symbol: SymbolView
): string {
  if (!plugins.length) {
    return symbol.suggested;
  }

  const view = Object.freeze({
    ...symbol,
    source: Object.freeze({ ...symbol.source }),
  });

  for (const plugin of plugins) {
    const name = callPlugin(plugin, () => plugin.proposeName?.(view));

    if (name === undefined) {
      continue;
    }

    const parsed = proposedName.safeParse(name);

    if (!parsed.success || !allowedName(parsed.data, symbol.role)) {
      throw new GenerationError(
        "PLUGIN_NAME",
        `Plugin ${plugin.name} proposed an invalid ${symbol.role} identifier`,
        symbol.source
      );
    }

    return parsed.data;
  }

  return symbol.suggested;
}

function operationView(
  op: Operation,
  tagDefinitions: OperationView["tagDefinitions"]
): OperationView {
  const view = {
    source: Object.freeze({ ...op.source }),
    tagDefinitions,
    ...(op.serverName !== undefined && { serverName: op.serverName }),
    method: op.method,
    wireMethod: op.wireMethod,
    path: op.path,
    deprecated: op.deprecated,
    extensions: op.extensions,
    tags: Object.freeze([...op.tags]),
    parameters: Object.freeze(
      op.parameters.map(({ name, in: location, required, encoding }) =>
        Object.freeze({
          name,
          in: location,
          required,
          ...(encoding && { encoding }),
        })
      )
    ),
  };

  return Object.freeze(
    op.operationId === undefined
      ? view
      : { ...view, operationId: op.operationId }
  );
}

const invalidRoute = "Invalid operation path or method";
const invalidMetadata = "Invalid operation ID or tags";
const invalidParameter = "Invalid parameter name or location";
const invalidTransformation = "Invalid parameter transformation";
const invalidView = "Invalid operation view";
const callable = z.function();

const transformedParameter = z.object(
  {
    name: z.string(invalidParameter).min(1, invalidParameter),
    in: z.enum(
      ["path", "query", "querystring", "header", "cookie"],
      invalidParameter
    ),
    required: z.boolean(invalidTransformation),
    encoding: z.literal("json", invalidTransformation).optional(),
  },
  invalidParameter
);

const transformedOperation = z
  .strictObject({
    path: z.string(invalidRoute).startsWith("/", invalidRoute),
    method: z.string(invalidRoute),
    operationId: z.string(invalidMetadata).nullable(),
    tags: z.array(z.string(invalidMetadata), invalidMetadata),
    parameters: z.array(transformedParameter, invalidView),
  })
  .partial();

function transformedMethod(op: Operation, method: string, dialect: Dialect) {
  if (method === op.method) {
    return op.wireMethod;
  }

  if (dialect.methods.includes(method)) {
    return method.toUpperCase();
  }

  const error = additionalMethodError(dialect, method);

  if (error !== null) {
    throw new Error(error);
  }

  return method;
}

function applyTransform(
  op: Operation,
  result: OperationPatch,
  dialect: Dialect
): Operation {
  if (
    isPromise(result) ||
    (Object(result) === result &&
      "then" in result &&
      callable.safeParse(result.then).success)
  ) {
    // Observe rejections from native promises and wrappers while reporting
    // the synchronous hook violation to the caller immediately.
    Promise.resolve(result).catch(() => null);

    const name = op.operationId ?? `${op.wireMethod} ${op.path}`;
    throw new TypeError(`transformOperation for ${name} must be synchronous.`);
  }

  const parsed = transformedOperation.safeParse(result);

  if (!parsed.success) {
    throw new Error(parsed.error.issues[0]?.message ?? invalidView);
  }

  const {
    operationId = op.operationId,
    method = op.method,
    path = op.path,
    tags = op.tags,
    parameters: edits = op.parameters,
  } = parsed.data;

  if (edits.length !== op.parameters.length) {
    throw new Error(invalidView);
  }

  const { operationId: _, ...rest } = op;

  const seen = new Set<string>();

  const parameters = op.parameters.map((param, index) => {
    const item = edits[index];

    if (item?.in !== param.in) {
      throw new Error(invalidParameter);
    }

    const { encoding, name, required } = item;
    const identity = parameterIdentity(item.in, name);

    if (seen.has(identity)) {
      throw new Error(`Duplicate ${item.in} parameter "${name}".`);
    }

    seen.add(identity);

    if (param.in === "querystring") {
      if (encoding !== param.encoding) {
        throw new Error(invalidTransformation);
      }

      return { ...param, name, required };
    }

    const { encoding: _encoding, ...base } = param;

    return { ...base, name, required, ...(encoding && { encoding }) };
  });

  const pathError = pathBindingError(dialect, path, parameters);

  if (pathError !== null) {
    throw new Error(pathError);
  }

  const updated: Operation = {
    ...rest,
    method,
    wireMethod: transformedMethod(op, method, dialect),
    path,
    tags,
    parameters,
  };

  if (operationId !== undefined && operationId !== null) {
    updated.operationId = operationId;
  }

  return updated;
}

export function transformOperations(
  { operations, tagDefinitions, graph: { dialect } }: ApiModel,
  plugins: readonly Plugin[]
): Operation[] {
  return operations.flatMap((operation) => {
    let op = operation;

    for (const plugin of plugins) {
      const transform = plugin.transformOperation?.bind(plugin);

      if (!transform) {
        continue;
      }

      const previous = op;

      const updated = callPlugin(
        plugin,
        () => {
          const result = transform(operationView(previous, tagDefinitions));

          return result === null
            ? null
            : applyTransform(previous, result, dialect);
        },
        previous.source
      );

      if (updated === null) {
        return [];
      }

      op = updated;
    }

    return [op];
  });
}

export function extendFiles(
  files: GeneratedFile[],
  names: string[],
  { operations, tagDefinitions }: ApiModel,
  plugins: readonly Plugin[]
) {
  const all = files.map((file) => Object.freeze(file));

  if (!plugins.length) {
    return all;
  }

  const view = Object.freeze({
    tagDefinitions,
    operations: Object.freeze(
      operations.map((op) => operationView(op, tagDefinitions))
    ),
    names: Object.freeze(names),
    files: Object.freeze([...all]),
  });

  for (const plugin of plugins) {
    if (!plugin.emitExtra) {
      continue;
    }

    callPlugin(plugin, () => {
      const extra = generatedFiles.safeParse(plugin.emitExtra?.(view));

      if (!extra.success) {
        throw new TypeError(
          extra.error.issues[0]?.path.length === 0
            ? "Expected an array of extra files"
            : "Expected a safe relative file path and text content"
        );
      }

      for (const file of extra.data) {
        all.push(file);
      }

      checkFiles(all);
    });
  }

  return all;
}
