import * as z from "zod/mini";

import { isRecord, isString, strings } from "../input/values.ts";
import type { Graph, JsonValue, NodeRef, Raw } from "../ir.ts";

// A null result leaves the match undecided.
export type Predicate<T> = (value: T) => boolean | null;

export const typesOf = ({ type }: Raw) =>
  isString(type) ? [type] : strings(type);

export const valueMatches = (value: JsonValue, type: string) =>
  type === "integer"
    ? Number.isInteger(value)
    : z.util.getParsedType(value) === type;

export function schemaPredicate<T extends JsonValue | undefined>(
  graph: Graph,
  node: NodeRef,
  local: (schema: Raw) => Predicate<T>,
  visit: (child: NodeRef) => Predicate<T>
): Predicate<T> {
  const schema = node.value;

  if (!isRecord(schema)) {
    return () => schema !== false;
  }

  const checks: Predicate<T>[] = [];
  const ref = schema["$ref"];

  if (isString(ref)) {
    const inherited = visit(graph.resolve(node, ref));

    if (!graph.dialect.jsonSchema2020) {
      return inherited;
    }

    checks.push(inherited);
  }

  checks.push(local(schema));

  for (const key of ["allOf", "anyOf", "oneOf"]) {
    if (!Array.isArray(schema[key])) {
      continue;
    }

    const options = schema[key].map((_, index) =>
      visit(graph.child(node, key, index))
    );

    if (key === "allOf") {
      checks.push(...options);
    } else if (key === "anyOf") {
      checks.push((value) => {
        const results = new Set(options.map((match) => match(value)));

        return results.has(true) || (results.has(null) ? null : false);
      });
    } else {
      checks.push((value) => {
        const results = options.map((match) => match(value));
        const count = results.filter((result) => result === true).length;

        return count <= 1 && results.includes(null) ? null : count === 1;
      });
    }
  }

  if (schema["if"] !== undefined) {
    const condition = visit(graph.child(node, "if"));
    const then = visit(graph.child(node, "then"));
    const otherwise = visit(graph.child(node, "else"));

    checks.push((value) => {
      const matches = condition(value);

      if (matches !== null) {
        return matches ? then(value) : otherwise(value);
      }

      // An undecidable literal check can signal an invalid pattern.
      if (value !== undefined) {
        return null;
      }

      const consequent = then(value);

      return consequent === otherwise(value) ? consequent : null;
    });
  }

  if (schema["not"] !== undefined) {
    const excluded = visit(graph.child(node, "not"));
    checks.push((value) => {
      const result = excluded(value);

      return result === null ? null : !result;
    });
  }

  return (value) => {
    let accepted = true;

    for (const check of checks) {
      const result = check(value);

      if (result === false) {
        return false;
      }

      if (result === null) {
        accepted = false;
      }
    }

    return accepted ? true : null;
  };
}

export function evaluateSchema(
  graph: Graph,
  root: NodeRef,
  local: (schema: Raw, node: NodeRef) => boolean | null,
  results = new Map<string, boolean | null>()
) {
  const pending: { node: NodeRef; check?: Predicate<undefined> }[] = [
    { node: root },
  ];

  for (let frame = pending.pop(); frame; frame = pending.pop()) {
    const { node, check } = frame;

    if (results.has(node.id)) {
      if (check) {
        results.set(node.id, check(undefined));
      }

      continue;
    }

    // Back edges see an undecided result until all children have been evaluated.
    results.set(node.id, null);
    pending.push(frame);
    frame.check = schemaPredicate(
      graph,
      node,
      (schema) => () => local(schema, node),
      (child) => {
        pending.push({ node: child });

        return () => results.get(child.id) ?? null;
      }
    );
  }

  return results.get(root.id) ?? null;
}

export const jsonKeywords = [
  "properties",
  "patternProperties",
  "unevaluatedProperties",
  "additionalProperties",
  "dependentRequired",
  "dependentSchemas",
  "propertyNames",
  "required",
  "minProperties",
  "maxProperties",
  "items",
  "prefixItems",
  "uniqueItems",
  "contains",
  "unevaluatedItems",
  "minItems",
  "maxItems",
  "minimum",
  "maximum",
  "multipleOf",
];

const assertionKeywords = [
  ...jsonKeywords,
  "type",
  "enum",
  "const",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minLength",
  "maxLength",
  "pattern",
];

// Test a whole JSON kind. A matching constant, range or format may still
// reject other values of that kind, so leave it undecided.
export function matchKind(schema: Raw, kind: string) {
  const types = typesOf(schema);
  const someIntegers = kind === "number" && types.includes("integer");

  const matches =
    types.includes(kind) || (kind === "integer" && types.includes("number"));

  if (types.length && !matches && !someIntegers) {
    return false;
  }

  const { const: constant, enum: values } = schema;

  if (constant !== undefined && !valueMatches(constant, kind)) {
    return false;
  }

  if (
    Array.isArray(values) &&
    !values.some((value) => valueMatches(value, kind))
  ) {
    return false;
  }

  if (
    (!matches && someIntegers) ||
    schema["format"] !== undefined ||
    assertionKeywords.some((key) => key !== "type" && schema[key] !== undefined)
  ) {
    return null;
  }

  return true;
}

// JSON Schema Core §10.2.2. Only an adjacent if can activate a branch.
// When its result depends on the instance, either branch may apply.
export function* conditionalBranches(
  graph: Graph,
  node: NodeRef,
  schema: Raw,
  conditions: Map<string, boolean | null>,
  required = false
) {
  if (schema["if"] === undefined) {
    return;
  }

  const condition = evaluateSchema(
    graph,
    graph.child(node, "if"),
    (data) =>
      assertionKeywords.some((key) => data[key] !== undefined) ? null : true,
    conditions
  );

  if (required && condition === null) {
    return;
  }

  if (condition !== false && schema["then"] !== undefined) {
    yield graph.child(node, "then");
  }

  if (condition !== true && schema["else"] !== undefined) {
    yield graph.child(node, "else");
  }
}
