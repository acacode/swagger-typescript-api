import {
  isNumber,
  isRecord,
  isString,
  list,
  strings,
} from "../input/values.ts";
import type { Direction, Graph, JsonValue, NodeRef, Raw } from "../ir.ts";
import type { Composition } from "./composition.ts";
import {
  hidden,
  matchingProperties,
  otherProperties,
  propertyPatterns,
  remainingItems,
  sharedScope,
} from "./composition.ts";
import { finite } from "./literals.ts";
import { modelName, sortedEntries } from "./names.ts";
import type { ArrayBounds, ArrayExpr, Expr, Field } from "./types.ts";
import { annotation, intersect, tupleLength, union } from "./types.ts";

export interface Context {
  node: NodeRef;
  graph: Graph;
  schema: Raw;
  direction: Direction;
  rules: Composition | undefined;
  lower: (
    child: NodeRef,
    suffix: string,
    scope?: Composition | "allOf" | "dictionary"
  ) => Expr;
  warn: (message: string) => void;
}

const bound = (value: JsonValue | undefined, fallback: number): number =>
  isNumber(value) && Number.isSafeInteger(value) && value >= 0
    ? value
    : fallback;

function arrayBounds(schema: Raw): ArrayBounds {
  const min = bound(schema["minItems"], 0);
  const max = bound(schema["maxItems"], Infinity);

  return { kind: "array", min, ...(max !== Infinity && { max }) };
}

export function untypedArrayBounds(schema: Raw): Expr {
  const constraint = arrayBounds(schema);

  return constraint.min === 0 && constraint.max === undefined
    ? "unknown"
    : { kind: "checked", type: "unknown", constraint };
}

export const arrayType = ({
  schema,
  node,
  graph,
  rules,
  lower,
  warn,
}: Context): Expr => {
  const count = list(schema["prefixItems"]).length;
  const { min, max: upper } = arrayBounds(schema);

  let max = Math.min(
    upper ?? Infinity,
    schema["items"] === false ? count : Infinity
  );

  if (min > max) {
    return "never";
  }

  const prefix: Expr[] = [];

  const slots = isRecord(schema["items"]) && rules ? rules.prefixLength : count;

  for (let index = 0; index < slots && index < max; index += 1) {
    const element = lower(
      index < count
        ? graph.child(node, "prefixItems", index)
        : graph.child(node, "items"),
      `Item${index}`,
      rules?.children.get(index)
    );

    if (element === "never") {
      max = index;
      break;
    }

    prefix.push(element);
  }

  const item =
    max > prefix.length
      ? lower(
          graph.child(node, "items"),
          "Item",
          rules?.children.get(remainingItems)
        )
      : "never";

  if (item === "never") {
    max = prefix.length;
  }

  if (min > max) {
    return "never";
  }

  const array: ArrayExpr = {
    kind: "array",
    prefix,
    item,
    min,
    ...(max !== Infinity && { max }),
  };

  const length = tupleLength(array);

  if (min > length || (max !== Infinity && max > length)) {
    warn(
      "Large array bounds cannot be represented by a finite TypeScript tuple."
    );
  }

  return array;
};

function indexKey(type: Expr) {
  return JSON.stringify(type, (key, part: JsonValue) => {
    if (key === "value") {
      return JSON.stringify(part);
    }

    if (isRecord(part) && part["kind"] === "checked") {
      return part["type"];
    }

    return key === "docs" || key === "additional" || key === "patterns"
      ? undefined
      : part;
  });
}

const objectIndex = (
  fields: Field[],
  extra: Expr,
  warn: Context["warn"]
): Expr => {
  if (extra === "unknown") {
    return extra;
  }

  const types = new Map<string, Expr>([[indexKey(extra), extra]]);

  for (const field of fields) {
    if (field.type !== "never") {
      types.set(indexKey(field.type), field.type);
    }
  }

  if (types.size > 1) {
    warn(
      "The dictionary index also allows declared property types because TypeScript index signatures cover every key."
    );
  }

  return union([...types.values()]);
};

function compilePatterns({
  graph,
  node,
  rules,
  lower,
  warn,
  direction,
}: Context) {
  const expressions = propertyPatterns(graph, node).flatMap(
    ({ key, pattern, child }, index) => {
      if (pattern === null) {
        warn(
          `The patternProperties key ${JSON.stringify(key)} is not a valid Unicode regular expression. Runtime validation skips it.`
        );

        return [];
      }

      const suffix = `Pattern${index}`;

      return [
        { pattern, child, type: lower(child, suffix, "dictionary"), suffix },
      ];
    }
  );

  const patterns = expressions.map(({ pattern, type }) => ({
    source: pattern.source,
    type,
  }));

  const matches = (name: string) =>
    expressions.some(({ pattern }) => pattern.test(name));

  const types = (name: string) => {
    const matched = expressions.filter(({ pattern }) => pattern.test(name));

    const scope =
      rules?.children.get(name) ??
      (matched.length > 1
        ? sharedScope(
            graph,
            matched.map(({ child }) => child),
            direction
          )
        : undefined);

    return matched.map(({ child, type, suffix }) =>
      scope ? lower(child, suffix, scope) : type
    );
  };

  const index = (extra: Expr, fallback: string) => {
    const values = [extra, ...patterns.map(({ type }) => type)];
    const scope = rules?.children.get(matchingProperties);

    if (!scope || values.includes("unknown")) {
      return union(values);
    }

    // An index signature covers both isolated keys and overlapping keys.
    for (const { child, suffix } of expressions) {
      values.push(lower(child, suffix, scope));
    }

    if (extra !== "never") {
      values.push(lower(graph.child(node, fallback), "Value", scope));
    }

    return union([
      ...new Map(values.map((value) => [indexKey(value), value])).values(),
    ]);
  };

  return { patterns, matches, types, index };
}

// Without an in-place applicator, both keywords check the same remaining keys.
export function fallbackKeyword(schema: Raw) {
  const composed = [
    "$ref",
    "$dynamicRef",
    "allOf",
    "anyOf",
    "oneOf",
    "if",
    "dependentSchemas",
  ].some((key) => schema[key] !== undefined);

  return !composed &&
    schema["additionalProperties"] === undefined &&
    schema["unevaluatedProperties"] !== undefined
    ? "unevaluatedProperties"
    : "additionalProperties";
}

export function remainingProperties(
  base: Expr,
  context: Context,
  branches?: ReadonlyMap<string, string>
): Expr {
  const { schema, graph, node } = context;

  const type: Expr =
    context.rules?.sharedInt64Root === node.id
      ? {
          kind: "checked",
          type: base,
          constraint: { kind: "shareRequiredInt64" },
        }
      : base;

  if (
    schema["unevaluatedProperties"] === undefined ||
    schema["additionalProperties"] !== undefined ||
    fallbackKeyword(schema) === "unevaluatedProperties"
  ) {
    return type;
  }

  const child = graph.child(node, "unevaluatedProperties");
  const id = branches?.get(child.id);

  return {
    kind: "checked",
    type,
    constraint: {
      kind: "unevaluatedProperties",
      schema: context.lower(child, "Remaining"),
      ...(id !== undefined && { id }),
    },
  };
}

export function objectChecks({ schema, node, graph, lower }: Context): Expr[] {
  const parts: Expr[] = [];
  const min = bound(schema["minProperties"], 0);
  const max = bound(schema["maxProperties"], Infinity);

  if (min || max !== Infinity || schema["propertyNames"] !== undefined) {
    const item = lower(graph.child(node, "propertyNames"), "Key");

    parts.push({
      kind: "checked",
      type: "unknown",
      constraint: {
        kind: "propertyNames",
        schema: {
          kind: "array",
          prefix: [],
          min,
          ...(max !== Infinity && { max }),
          item,
        },
      },
    });
  }

  const dependencies = schema["dependentSchemas"];

  if (isRecord(dependencies)) {
    for (const [name] of sortedEntries(dependencies)) {
      const child = graph.child(node, "dependentSchemas", name);
      parts.push({
        kind: "checked",
        type: "unknown",
        constraint: {
          kind: "dependent",
          name,
          schema: lower(child, modelName(name)),
        },
      });
    }
  }

  return parts;
}

const objectKeys = (context: Context) => {
  const { graph, node, schema, rules } = context;
  const properties = isRecord(schema["properties"]) ? schema["properties"] : {};
  const { patterns, matches, types, index } = compilePatterns(context);

  const required = rules?.required ?? new Set(strings(schema["required"]));

  const fallback = fallbackKeyword(schema);
  const additional = schema[fallback];
  const keys = finite(graph, graph.child(node, "propertyNames"));

  const allowed = keys
    ? new Set(keys.map(({ value }) => value).filter(isString))
    : undefined;

  const missing = [...required].filter(
    (name) => !Object.hasOwn(properties, name)
  );

  const extraNames = missing.filter(
    (name) => rules?.declared.has(name) !== true
  );

  const closed = additional === false && !patterns.length;

  const catchall =
    patterns.length > 0 || (additional !== undefined && additional !== false);

  const projected = new Set<string>();

  if (rules) {
    for (const name of rules.declared) {
      if (Object.hasOwn(properties, name)) {
        continue;
      }

      if (matches(name)) {
        if (rules.children.has(name)) {
          extraNames.push(name);
        }
      } else if (
        isRecord(additional) &&
        (rules.children.has(name) || rules.children.has(otherProperties))
      ) {
        projected.add(name);
      }
    }
  }

  return {
    properties,
    patterns,
    index,
    types,
    required,
    allowed,
    additional,
    fallback,
    closed,
    catchall,
    impossible: additional === false && missing.some((name) => !matches(name)),
    extras: [...extraNames, ...(allowed ?? [])].filter(
      (name) => additional !== false || matches(name)
    ),
    projected,
  };
};

const propertyFields = (
  context: Context,
  keys: ReturnType<typeof objectKeys>,
  extra: Expr
): Field[] | undefined => {
  const { graph, node, direction, lower, rules } = context;
  const { properties, required, allowed, additional } = keys;
  const fields: Field[] = [];

  const names = new Set([
    ...Object.keys(properties),
    ...keys.projected,
    ...keys.extras,
  ]);

  for (const name of [...names].toSorted()) {
    const child = keys.projected.has(name)
      ? graph.child(node, keys.fallback)
      : graph.child(node, "properties", name);

    const excluded = rules?.hidden.has(name) ?? hidden(child, graph, direction);

    if (excluded || (allowed && !allowed.has(name))) {
      if (keys.catchall) {
        fields.push({ name, type: "never", required: false });
      }

      continue;
    }

    const matched = keys.types(name);

    if (child.value !== undefined) {
      matched.unshift(lower(child, modelName(name), rules?.children.get(name)));
    }

    const type = matched.length ? intersect(matched) : extra;

    if (type === "never" && required.has(name)) {
      return undefined;
    }

    fields.push({
      name,
      type,
      required: required.has(name),
      ...(!matched.length && additional === undefined && { evaluated: false }),
      docs: annotation(child.value),
    });
  }

  if (fields.length === 0 && additional === undefined && !allowed) {
    // All fields are hidden in this direction. Other allOf branches may add keys.
    return Object.keys(properties)
      .toSorted()
      .map((name) => ({ name, type: "never", required: false }));
  }

  return fields;
};

export const objectType = (context: Context): Expr => {
  const { graph, node, lower, warn, rules } = context;
  const keys = objectKeys(context);
  const { properties, required, allowed, additional, patterns } = keys;

  if (
    keys.impossible ||
    (allowed && [...required].some((name) => !allowed.has(name)))
  ) {
    return "never";
  }

  const extra =
    additional === false
      ? "never"
      : lower(
          graph.child(node, keys.fallback),
          "Value",
          keys.fallback === "unevaluatedProperties"
            ? "dictionary"
            : rules?.children.get(otherProperties)
        );

  const fields = propertyFields(context, keys, extra);

  if (!fields) {
    return "never";
  }

  if (allowed || keys.closed) {
    return fields.length
      ? { kind: "object", fields, additional: "never" }
      : { fields, kind: "object", index: "never", additional: "never" };
  }

  if (!keys.catchall && (rules || Object.keys(properties).length)) {
    if (fields.length) {
      return { kind: "object", fields };
    }

    if (rules?.container === "object" && rules.declared.size) {
      return "unknown";
    }
  }

  return {
    fields,
    kind: "object",
    index: objectIndex(fields, keys.index(extra, keys.fallback), warn),
    ...(patterns.length && { patterns }),
    ...(additional !== undefined && { additional: extra }),
  };
};
