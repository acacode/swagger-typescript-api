import { schemaLayers } from "../dialects/positions.ts";
import { integerDigits, isNumber, strings } from "../input/values.ts";
import type { Graph, JsonValue, NodeRef, Raw } from "../ir.ts";
import { GenerationError } from "../ir.ts";
import { constraintTarget } from "./limits.ts";
import type { NumberRule } from "./types.ts";

// A reference may supply the format while a sibling supplies the type.
export function integerDeclaration(layers: Iterable<{ schema: Raw }>) {
  let integer = false;
  let format = false;

  for (const { schema } of layers) {
    const { type } = schema;
    integer ||= type === "integer" || strings(type).includes("integer");
    format ||= schema["format"] === "int64";

    if (integer && format) {
      break;
    }
  }

  return { integer, format };
}

export function int64Type(layers: Iterable<{ schema: Raw }>) {
  const { integer, format } = integerDeclaration(layers);

  return integer && format;
}

export function numericChecks(schema: Raw): NumberRule[] {
  const checks: NumberRule[] = [];

  for (const [key, kind] of [
    ["minimum", schema["exclusiveMinimum"] === true ? "gt" : "gte"],
    ["maximum", schema["exclusiveMaximum"] === true ? "lt" : "lte"],
    ["exclusiveMinimum", "gt"],
    ["exclusiveMaximum", "lt"],
    ["multipleOf", "multipleOf"],
  ] as const) {
    const value = schema[key];

    if (isNumber(value) && (kind !== "multipleOf" || value > 0)) {
      const exact = integerDigits(schema, key);
      checks.push({ kind, value, ...(exact !== undefined && { exact }) });
    }
  }

  return checks;
}

export const unsafeInteger = (value: JsonValue | undefined) =>
  Number.isInteger(value) && !Number.isSafeInteger(value);

export const imprecise = ({ value, exact }: NumberRule) =>
  exact === undefined && unsafeInteger(value);

function impreciseBound(node: NodeRef) {
  return new GenerationError(
    "INPUT_SCHEMA",
    "An int64 constraint is outside the safe integer range of the input document. Supply decimal bounds in a JSON or YAML file.",
    node.location
  );
}

interface Layer {
  node: NodeRef;
  schema: Raw;
}

export function checkBound(graph: Graph, node: NodeRef, roots: NodeRef[]) {
  if (int64Type(schemaLayers(graph, roots, "declarations", constraintTarget))) {
    throw impreciseBound(node);
  }
}

function unsafeConstraint(graph: Graph, root: NodeRef) {
  return schemaLayers(graph, root, "declarations", constraintTarget).find(
    ({ schema }) => numericChecks(schema).some(imprecise)
  )?.node;
}

const preciseSubtrees = new WeakMap<Graph, Map<string, Raw>>();

export function hasUncertainBounds(graph: Graph, roots: NodeRef[]) {
  const known = preciseSubtrees.get(graph) ?? new Map<string, Raw>();
  const unchecked = roots.filter((root) => known.get(root.id) !== root.value);

  if (!unchecked.length) {
    return false;
  }

  const checked: Layer[] = [];

  for (const layer of schemaLayers(
    graph,
    unchecked,
    "validation",
    constraintTarget
  )) {
    if (numericChecks(layer.schema).some(imprecise)) {
      return true;
    }

    checked.push(layer);
  }

  for (const { node, schema } of checked) {
    known.set(node.id, schema);
  }

  preciseSubtrees.set(graph, known);

  return false;
}

export function checkSharedBounds(
  graph: Graph,
  layers: Layer[],
  roots: NodeRef[]
) {
  const invalid = layers.find(({ schema }) =>
    numericChecks(schema).some(imprecise)
  );

  if (invalid) {
    checkBound(graph, invalid.node, roots);
  }
}

export function predicateScope(graph: Graph) {
  const choices = new Map<string, string | undefined>();

  function associate(target: NodeRef, group: string | undefined) {
    const shared = choices.has(target.id) && choices.get(target.id) !== group;

    choices.set(target.id, shared ? undefined : group);

    return target;
  }

  const scope: Graph = {
    ...graph,
    child(parent, ...path) {
      const child = graph.child(parent, ...path);
      const [key] = path;
      const choice = key === "anyOf" || key === "oneOf" ? child.id : undefined;

      return associate(child, choices.get(parent.id) ?? choice);
    },
    resolve(node, ref, section) {
      return associate(graph.resolve(node, ref, section), choices.get(node.id));
    },
  };

  function check(layers: Layer[]) {
    for (const { node, schema } of layers) {
      if (!numericChecks(schema).some(imprecise)) {
        continue;
      }

      const choice = choices.get(node.id);

      const siblings =
        choice === undefined
          ? layers
          : layers.filter((other) => choices.get(other.node.id) !== choice);

      if (int64Type(siblings)) {
        throw impreciseBound(node);
      }
    }
  }

  return { graph: scope, check };
}

export interface PatternScope {
  child: NodeRef;
  pattern?: RegExp;
}

function literalPrefix(pattern: RegExp, limit: number) {
  if (pattern.source.includes("|")) {
    return "";
  }

  const start = /^\^[\w-]+/u.exec(pattern.source)?.[0];

  if (start === undefined) {
    return "";
  }

  const rest = pattern.source.slice(start.length);

  if (rest === "$") {
    return start.slice(1) + rest;
  }

  const minimum = /^\{(?<min>\d+)[,}]/u.exec(rest)?.groups?.["min"];

  if (minimum !== undefined) {
    const count = Math.min(Number(minimum), limit);

    return start.slice(1, -1) + start.slice(-1).repeat(count);
  }

  return /^[?*{]/u.test(rest) ? start.slice(1, -1) : start.slice(1);
}

export function canOverlap(a: RegExp | undefined, b: RegExp | undefined) {
  if (!a || !b) {
    return true;
  }

  const first = literalPrefix(a, b.source.length);
  const second = literalPrefix(b, a.source.length);

  if (first.endsWith("$")) {
    return b.test(first.slice(0, -1));
  }

  if (second.endsWith("$")) {
    return a.test(second.slice(0, -1));
  }

  return first.startsWith(second) || second.startsWith(first);
}

export function checkPatternBounds(graph: Graph, patterns: PatternScope[]) {
  for (const { child, pattern } of patterns) {
    const ambiguous = unsafeConstraint(graph, child);

    if (ambiguous) {
      const roots = patterns.flatMap((other) =>
        child !== other.child && canOverlap(pattern, other.pattern)
          ? [other.child]
          : []
      );

      checkBound(graph, ambiguous, roots);
    }
  }
}
