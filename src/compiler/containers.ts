import {
  isNumber,
  isRecord,
  isString,
  list,
  strings,
} from "../input/values.ts";
import type { Direction, Graph, JsonValue, NodeRef, Raw } from "../ir.ts";
import type { Composition } from "./composition.ts";
import { hidden, otherProperties, remainingItems } from "./composition.ts";
import { finite } from "./literals.ts";
import { modelName } from "./names.ts";
import type { ArrayBounds, ArrayExpr, Expr, Field } from "./types.ts";
import { annotation, tupleLength, union } from "./types.ts";

export interface Context {
  node: NodeRef;
  graph: Graph;
  schema: Raw;
  direction: Direction;
  rules: Composition | undefined;
  lower: (
    child: NodeRef,
    suffix: string,
    scope?: Composition | "allOf"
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

    return key === "docs" || key === "additional" ? undefined : part;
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

const objectKeys = ({ graph, node, schema, rules }: Context) => {
  const properties = isRecord(schema["properties"]) ? schema["properties"] : {};

  const required = rules?.required ?? new Set(strings(schema["required"]));

  const additional = schema["additionalProperties"];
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

  const projected = new Set<string>();

  if (rules && isRecord(additional)) {
    for (const name of rules.declared) {
      if (
        !Object.hasOwn(properties, name) &&
        (rules.children.has(name) || rules.children.has(otherProperties))
      ) {
        projected.add(name);
      }
    }
  }

  return {
    properties,
    required,
    allowed,
    additional,
    missing,
    extraNames,
    projected,
  };
};

const propertyFields = (
  context: Context,
  keys: ReturnType<typeof objectKeys>,
  extra: Expr
): Field[] | undefined => {
  const { graph, node, direction, lower, rules } = context;
  const { properties, required, allowed, additional, extraNames } = keys;
  const fields: Field[] = [];

  const extras = extra === "never" ? [] : [...extraNames, ...(allowed ?? [])];

  const names = new Set([
    ...Object.keys(properties),
    ...keys.projected,
    ...extras,
  ]);

  for (const name of [...names].toSorted()) {
    const child = keys.projected.has(name)
      ? graph.child(node, "additionalProperties")
      : graph.child(node, "properties", name);

    const excluded = rules?.hidden.has(name) ?? hidden(child, graph, direction);

    if (excluded || (allowed && !allowed.has(name))) {
      if (additional !== undefined && additional !== false) {
        fields.push({ name, type: "never", required: false });
      }

      continue;
    }

    const type =
      child.value === undefined
        ? extra
        : lower(child, modelName(name), rules?.children.get(name));

    if (type === "never" && required.has(name)) {
      return undefined;
    }

    fields.push({
      name,
      type,
      required: required.has(name),
      docs: annotation(child.value),
    });
  }

  if (fields.length === 0 && additional === undefined && !allowed) {
    // All fields are hidden in this direction. Other allOf branches may add keys.
    for (const name of Object.keys(properties).toSorted()) {
      fields.push({ name, type: "never", required: false });
    }
  }

  return fields;
};

export const objectType = (context: Context): Expr => {
  const { graph, node, lower, warn, rules } = context;
  const keys = objectKeys(context);
  const { properties, required, allowed, additional, missing } = keys;

  if (
    (additional === false && missing.length > 0) ||
    (allowed && [...required].some((name) => !allowed.has(name)))
  ) {
    return "never";
  }

  const extra =
    additional === false
      ? "never"
      : lower(
          graph.child(node, "additionalProperties"),
          "Value",
          rules?.children.get(otherProperties)
        );

  const fields = propertyFields(context, keys, extra);

  if (!fields) {
    return "never";
  }

  if (allowed || additional === false) {
    return fields.length
      ? { kind: "object", fields, additional: "never" }
      : { fields, kind: "object", index: "never", additional: "never" };
  }

  if (additional === undefined && (rules || Object.keys(properties).length)) {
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
    index: objectIndex(fields, extra, warn),
    additional: extra,
  };
};
