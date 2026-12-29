import { isPromise } from "node:util/types";

import * as ts from "typescript/ast";
import * as z from "zod";

import { additionalMethodError } from "../dialects/methods.ts";
import {
  namedLocation,
  parameterIdentity,
  pathBindingError,
} from "../dialects/parameters.ts";
import type { Dialect } from "../dialects/positions.ts";
import { errorMessage, GenerationError } from "../ir.ts";
import type { ApiModel, Operation, Parameter } from "../ir.ts";
import { parameterEncoding } from "../runtime/representations.ts";
import type {
  Plugin,
  EnumStyle,
  EnumView,
  ProgramView,
  SymbolView,
  OperationView,
  OperationPatch,
  GeneratedFile,
} from "./contracts.ts";
import { enumStyles } from "./options.ts";
import { checkFiles, generatedFiles } from "./paths.ts";

type Hook = Exclude<keyof Plugin, "name">;

type HookResult = ReturnType<NonNullable<Plugin[Hook]>>;

const thenMethod = z.function({ input: [z.function(), z.function()] });
const ignore = () => null;

export function synchronous<T extends HookResult>(
  hook: Hook,
  result: T,
  operation?: Operation
): T {
  if (result === null || result === undefined) {
    return result;
  }

  if (isPromise(result)) {
    Promise.resolve(result).catch(ignore);
  } else {
    if (Object(result) !== result || !("then" in result)) {
      return result;
    }

    const then = thenMethod.safeParse(result.then);

    if (!then.success) {
      return result;
    }

    // Promise.resolve(result) would read a then getter a second time, leaving
    // the rejection from the first read unobserved.
    Promise.resolve()
      .then(() => then.data.call(result, ignore, ignore))
      .catch(ignore);
  }

  const name =
    operation &&
    (operation.operationId ?? `${operation.wireMethod} ${operation.path}`);

  const context = name === undefined ? "" : ` for ${name}`;
  throw new TypeError(`${hook}${context} must be synchronous.`);
}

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
      `Plugin ${plugin.name} failed. ${errorMessage(error)}`,
      source
    );
  }
}

export const identifier = z.string().refine(ts.isIdentifierText);

function allowedName(name: string, role: SymbolView["role"]) {
  if (["arguments", "eval", "__proto__"].includes(name)) {
    return false;
  }

  const kind = ts.stringToToken(name);

  if (kind === undefined) {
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
    (!ts.isKeywordTypeKind(kind) &&
      !["as", "infer", "keyof", "readonly", "unique"].includes(name))
  );
}

export function selectValidation(plugins: readonly Plugin[]) {
  for (const plugin of plugins) {
    const choice = callPlugin(plugin, () =>
      synchronous("selectValidation", plugin.selectValidation?.())
    );

    if (choice !== undefined) {
      if (choice !== "zod" && choice !== "none") {
        throw new GenerationError(
          "PLUGIN_VALIDATION",
          `Plugin ${plugin.name} must select none or zod.`
        );
      }

      return choice;
    }
  }

  return "none";
}

export function selectEnumStyle(
  plugins: readonly Plugin[],
  view: EnumView
): EnumStyle {
  const frozen = Object.freeze({
    ...view,
    source: Object.freeze({ ...view.source }),
  });

  for (const plugin of plugins) {
    const choice = callPlugin(
      plugin,
      () => synchronous("selectEnumStyle", plugin.selectEnumStyle?.(frozen)),
      view.source
    );

    if (choice === undefined) {
      continue;
    }

    if (!enumStyles.includes(choice)) {
      throw new GenerationError(
        "PLUGIN_ENUM_STYLE",
        `Plugin ${plugin.name} must select one of ${enumStyles.join(", ")}.`,
        view.source
      );
    }

    return choice;
  }

  return view.suggested;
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
    const name = callPlugin(
      plugin,
      () => synchronous("proposeName", plugin.proposeName?.(view)),
      symbol.source
    );

    if (name === undefined) {
      continue;
    }

    if (!identifier.validate(name) || !allowedName(name, symbol.role)) {
      throw new GenerationError(
        "PLUGIN_NAME",
        `Plugin ${plugin.name} proposed an invalid ${symbol.role} identifier`,
        symbol.source
      );
    }

    return name;
  }

  return symbol.suggested;
}

export function parameterView(
  parameter: Parameter
): OperationView["parameters"][number] {
  const { name, in: location, required } = parameter;

  return Object.freeze({
    name,
    in: location,
    required,
    ...(parameterEncoding(parameter) === "json" && {
      encoding: "json" as const,
    }),
  });
}

export function operationMetadata(
  op: Operation,
  tagDefinitions: OperationView["tagDefinitions"]
) {
  return {
    source: Object.freeze({ ...op.source }),
    tagDefinitions,
    ...(op.serverName !== undefined && { serverName: op.serverName }),
    method: op.method,
    wireMethod: op.wireMethod,
    path: op.path,
    deprecated: op.deprecated,
    extensions: op.extensions,
    tags: Object.freeze([...op.tags]),
    ...(op.operationId !== undefined && { operationId: op.operationId }),
  };
}

function operationView(
  op: Operation,
  tags: OperationView["tagDefinitions"]
): OperationView {
  return Object.freeze({
    ...operationMetadata(op, tags),
    parameters: Object.freeze(op.parameters.map(parameterView)),
  });
}

const invalidRoute = "Invalid operation path or method";
const invalidMetadata = "Invalid operation ID or tags";
const invalidParameter = "Invalid parameter name or location";
const invalidTransformation = "Invalid parameter transformation";
const invalidView = "Invalid operation view";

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
  const parsed = transformedOperation.safeParse(result);

  if (!parsed.success) {
    throw new Error(parsed.error.issues[0]?.message ?? invalidView);
  }

  const {
    operationId = op.operationId,
    method = op.method,
    path = op.path,
    tags = op.tags,
    parameters: edits,
  } = parsed.data;

  if (edits && edits.length !== op.parameters.length) {
    throw new Error(invalidView);
  }

  const { operationId: _, ...rest } = op;

  const pathError = pathBindingError(dialect, path, edits ?? op.parameters);

  if (pathError !== null) {
    throw new Error(pathError);
  }

  const seen = new Set<string>();

  const parameters = op.parameters.map<Parameter>((param, index) => {
    if (!edits) {
      return param;
    }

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
      if ((encoding === "json") !== (param.content === "json")) {
        throw new Error(invalidTransformation);
      }

      return { ...param, name, required };
    }

    const {
      in: location,
      required: _required,
      cookieStyle,
      schema,
      description,
      ...original
    } = param;

    const position = namedLocation(location, required, cookieStyle);

    const base = {
      ...position,
      schema,
      name,
      ...(description !== undefined && { description }),
    };

    if (encoding) {
      return { ...base, encoding };
    }

    return original.encoding === "json" ? base : { ...original, ...base };
  });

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
          const result = synchronous(
            "transformOperation",
            transform(operationView(previous, tagDefinitions)),
            previous
          );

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
  { names, operations, models, tagDefinitions }: ProgramView,
  plugins: readonly Plugin[]
) {
  const all = files.map((file) => Object.freeze(file));

  if (!plugins.length) {
    return all;
  }

  const view = Object.freeze({
    tagDefinitions,
    operations,
    models,
    names: Object.freeze(names),
    files: Object.freeze([...all]),
  });

  for (const plugin of plugins) {
    if (!plugin.emitExtra) {
      continue;
    }

    callPlugin(plugin, () => {
      const extra = generatedFiles.safeParse(
        synchronous("emitExtra", plugin.emitExtra?.(view))
      );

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
