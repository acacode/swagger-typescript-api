import * as z from "zod/mini";

import {
  isBoolean,
  isNumber,
  isRecord,
  isString,
  strings,
} from "../input/values.ts";
import type { Graph, JsonValue, NodeRef, Raw } from "../ir.ts";

// For a set of instances, true means all match, false means none match,
// and null means the set is mixed or the result is not known.
type Verdict = boolean | null;

export type Predicate<T> = (value: T) => Verdict;

export const legacyNullable = (graph: Graph, schema: Raw): boolean =>
  !graph.dialect.jsonSchema2020 &&
  (schema["nullable"] === true || schema["x-nullable"] === true);

const nullableSchema = (graph: Graph, schema: Raw) =>
  legacyNullable(graph, schema) &&
  (graph.dialect.swagger || schema["x-nullable"] === true);

export const typesOf = ({ type }: Raw) =>
  isString(type) ? [type] : strings(type);

export const valueMatches = (value: JsonValue, type: string) =>
  type === "integer"
    ? Number.isInteger(value)
    : z.util.getParsedType(value) === type;

function legacyReference<T>(
  graph: Graph,
  schema: Raw,
  target: Predicate<T>
): Predicate<T> {
  return legacyNullable(graph, schema)
    ? (value) => value === null || target(value)
    : target;
}

export function schemaPredicate<T extends JsonValue | undefined>(
  graph: Graph,
  node: NodeRef,
  local: (schema: Raw) => Predicate<T>,
  visit: (child: NodeRef) => Predicate<T>,
  test = visit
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
      return legacyReference(graph, schema, inherited);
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

  const guard = schema["if"];

  if (isBoolean(guard)) {
    // As in translation, an unselected branch cannot introduce a dependency.
    const selected = guard ? "then" : "else";

    if (schema[selected] !== undefined) {
      checks.push(visit(graph.child(node, selected)));
    }
  } else if (guard !== undefined) {
    const condition = test(graph.child(node, "if"));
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
    const excluded = test(graph.child(node, "not"));
    checks.push((value) => {
      const result = excluded(value);

      return result === null ? null : !result;
    });
  }

  const nullable = nullableSchema(graph, schema);

  return (value) => {
    if (nullable && value === null) {
      return true;
    }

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

interface Evaluation {
  node: NodeRef;
  check?: Predicate<undefined>;
}

export function evaluateSchema(
  graph: Graph,
  root: NodeRef,
  local: (schema: Raw, node: NodeRef) => Verdict,
  results = new Map<string, Verdict>(),
  { test, kind }: { test?: Predicate<NodeRef>; kind?: string } = {}
) {
  const known = results.get(root.id);

  if (known !== undefined) {
    return known;
  }

  const pending: Evaluation[] = [{ node: root }];
  const visited = new Set<string>();
  const waiting = new Map<string, Set<Evaluation>>();

  function expand(parent: Evaluation) {
    const { node } = parent;
    visited.add(node.id);
    pending.push(parent);

    if (
      kind === "null" &&
      isRecord(node.value) &&
      nullableSchema(graph, node.value)
    ) {
      parent.check = () => true;

      return;
    }

    parent.check = schemaPredicate(
      graph,
      node,
      (schema) => () => local(schema, node),
      (child) => {
        pending.push({ node: child });

        return () => {
          const value = results.get(child.id);

          if (value !== undefined) {
            return value;
          }

          const dependents = waiting.get(child.id) ?? new Set<Evaluation>();
          dependents.add(parent);
          waiting.set(child.id, dependents);

          return null;
        };
      },
      test && ((child) => () => test(child))
    );
  }

  for (let frame = pending.pop(); frame; frame = pending.pop()) {
    const { node, check } = frame;

    if (results.has(node.id)) {
      continue;
    }

    if (check) {
      const result = check(undefined);

      // Each fact can refine unknown to a Boolean only once. Revisit just
      // the predicates that read it while its value was undecided.
      if (result !== null) {
        results.set(node.id, result);

        for (const dependent of waiting.get(node.id) ?? []) {
          pending.push(dependent);
        }
      }
    } else if (!visited.has(node.id)) {
      expand(frame);
    }
  }

  // Only now is an undecided result stable across visits to the same graph.
  for (const id of visited) {
    if (!results.has(id)) {
      results.set(id, null);
    }
  }

  return results.get(root.id) ?? null;
}

const objectKeywords = [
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
];

const arrayKeywords = [
  "items",
  "prefixItems",
  "uniqueItems",
  "contains",
  "unevaluatedItems",
  "minItems",
  "maxItems",
];

const bounds = ["minimum", "maximum", "multipleOf"];
const numericKeywords = [...bounds, "exclusiveMinimum", "exclusiveMaximum"];
const stringKeywords = ["minLength", "maxLength", "pattern"];

// Exclusive bounds can also be boolean modifiers in earlier dialects.
export const jsonKeywords = [...objectKeywords, ...arrayKeywords, ...bounds];

const assertionKeywords = [
  ...objectKeywords,
  ...arrayKeywords,
  ...numericKeywords,
  ...stringKeywords,
  "type",
  "enum",
  "const",
  "format",
  "contentEncoding",
  "contentMediaType",
];

// Test the whole domain when a caller needs to know whether a subschema
// imposes any restriction. Preserve the applicators and reference scope.
export function constantMatch(
  graph: Graph,
  node: NodeRef,
  results?: Map<string, Verdict>
) {
  return evaluateSchema(
    graph,
    node,
    (data) =>
      assertionKeywords.some((key) => data[key] !== undefined) ? null : true,
    results
  );
}

// Keep disjoint classes through every applicator. Joining the numeric
// classes before not or oneOf would lose the overlap of integer and number.
type Atom =
  | "string"
  | "object"
  | "array"
  | "integer"
  | "fraction"
  | boolean
  | null;

const partitions = new Map<string, readonly Atom[]>([
  ["object", ["object"]],
  ["array", ["array"]],
  ["string", ["string"]],
  ["integer", ["integer"]],
  ["number", ["integer", "fraction"]],
  ["boolean", [true, false]],
  ["null", [null]],
]);

const numericAssertions = [...numericKeywords, "format"];

const applicable = {
  string: [...stringKeywords, "format"],
  object: objectKeywords,
  array: arrayKeywords,
  integer: numericAssertions,
  fraction: numericAssertions,
};

function matchAtom(graph: Graph, schema: Raw, atom: Atom): Verdict {
  if (atom === null && legacyNullable(graph, schema)) {
    return true;
  }

  const types = typesOf(schema);

  if (
    types.length &&
    !types.some((type) => partitions.get(type)?.includes(atom) === true)
  ) {
    return false;
  }

  const { const: constant, enum: values } = schema;

  if (atom === null || isBoolean(atom)) {
    return (
      (constant === undefined || constant === atom) &&
      (!Array.isArray(values) || values.includes(atom))
    );
  }

  const member = (value: JsonValue) =>
    atom === "fraction"
      ? isNumber(value) && !Number.isInteger(value)
      : valueMatches(value, atom);

  if (
    (constant !== undefined && !member(constant)) ||
    (Array.isArray(values) && !values.some(member))
  ) {
    return false;
  }

  if (constant !== undefined || Array.isArray(values)) {
    return null;
  }

  return applicable[atom].some((key) => schema[key] !== undefined)
    ? null
    : true;
}

export function excludesFractions(graph: Graph, node: NodeRef) {
  return (
    evaluateSchema(graph, node, (schema) =>
      matchAtom(graph, schema, "fraction")
    ) === false
  );
}

export function kindAnalysis(graph: Graph, kind: string) {
  const classes = (partitions.get(kind) ?? []).map((atom) => ({
    local: (schema: Raw) => matchAtom(graph, schema, atom),
    results: new Map<string, Verdict>(),
  }));

  function join(test: (entry: (typeof classes)[number]) => Verdict): Verdict {
    const [first, ...rest] = classes;

    if (!first) {
      return null;
    }

    const result = test(first);

    return rest.every((entry) => test(entry) === result) ? result : null;
  }

  return {
    local: (schema: Raw) => join(({ local }) => local(schema)),
    evaluate: (node: NodeRef) =>
      join(({ local, results }) =>
        evaluateSchema(graph, node, local, results, { kind })
      ),
  };
}

// Undecided alternatives must remain available to the generated validator.
export const possibleType = (graph: Graph, node: NodeRef, kind: string) =>
  kindAnalysis(graph, kind).evaluate(node) !== false;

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

  const condition = constantMatch(graph, graph.child(node, "if"), conditions);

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
