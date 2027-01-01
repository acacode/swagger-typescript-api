import { bound, schemaLayers } from "../dialects/positions.ts";
import { constantMatch, kindAnalysis, typesOf } from "../dialects/predicate.ts";
import { isRecord, list } from "../input/values.ts";
import type { Graph, NodeRef, Raw } from "../ir.ts";
import type { TranslationContext } from "./containers.ts";
import { constraintTarget } from "./limits.ts";
import { typeProductLimit } from "./type-products.ts";
import type { TypeExpr } from "./types.ts";
import { arrayOrOther, literal, union, untypedArrayBounds } from "./types.ts";

// An if guard can mark a slot without converting it. An overlapping branch
// can also select bigint for the same integer. Keep both representations.
const domains = new Map<string, TypeExpr>([
  ["string", "string"],
  ["number", union(["number", "int64"])],
  ["boolean", "boolean"],
  ["null", literal(null)],
  ["array", { kind: "array", min: 0, prefix: [], item: "unknown" }],
  ["object", arrayOrOther("unknown").object],
]);

const kindType = (kind: string): TypeExpr =>
  domains.get(kind === "integer" ? "number" : kind) ?? "unknown";

function domain(graph: Graph, node: NodeRef): TypeExpr {
  const { value } = constraintTarget(graph, node);

  if (!isRecord(value)) {
    return value === false ? "never" : "unknown";
  }

  const constant = value["const"];

  if (
    constant !== undefined &&
    !isRecord(constant) &&
    !Array.isArray(constant)
  ) {
    return Number.isInteger(constant)
      ? { kind: "literal", value: constant, int64: "conditional" }
      : literal(constant);
  }

  const types = typesOf(value);

  return types.length ? union(types.map(kindType)) : "unknown";
}

function itemKinds(schema: Raw) {
  const kinds = new Set<string>();

  for (const item of [schema["items"], ...list(schema["prefixItems"])]) {
    if (item === false) {
      continue;
    }

    const types = isRecord(item) ? typesOf(item) : [];

    if (!types.length) {
      return domains.keys().toArray();
    }

    for (const type of types) {
      kinds.add(type);
    }
  }

  return [...kinds];
}

// An item requires the predicate when assuming it failed rules out
// every way to satisfy the item. Evaluate only the same JSON value.
function requiresMatch(
  graph: Graph,
  node: NodeRef,
  schema: Raw,
  predicate: NodeRef
) {
  const prefix = list(schema["prefixItems"]);

  if (
    !isRecord(predicate.value) ||
    !isRecord(prefix.length ? prefix[0] : schema["items"])
  ) {
    return false;
  }

  const first = prefix.length
    ? graph.child(node, "prefixItems", 0)
    : graph.child(node, "items");

  const target = constraintTarget(graph, predicate);

  return constantMatch(graph, first, new Map([[target.id, false]])) === false;
}

export function containsBounds(
  { graph, node, schema }: TranslationContext,
  child: NodeRef,
  min: number,
  max: number
) {
  const match = constantMatch(graph, child);

  if (match === false || min > max) {
    return untypedArrayBounds(min, min === 0 ? Infinity : 0);
  }

  if (match === true || max === Infinity) {
    return untypedArrayBounds(min, max);
  }

  const required = requiresMatch(graph, node, schema, child);

  if (required && (!list(schema["prefixItems"]).length || max === 0)) {
    // All items count, or the first item alone would exceed the limit.
    // Keep one array arm instead of distributing a check over item choices.
    return arrayOrOther({
      kind: "array",
      prefix: [],
      item: "unknown",
      min,
      max,
    });
  }

  const kinds = itemKinds(schema);

  const rest = kinds.filter(
    (kind) => kindAnalysis(graph, kind).evaluate(child) !== true
  );

  if (!rest.length) {
    return untypedArrayBounds(min, max);
  }

  if (rest.length === kinds.length || max > 1) {
    return untypedArrayBounds(min, Infinity);
  }

  const other = union(rest.map(kindType));

  if (required && max === 1) {
    return arrayOrOther({
      kind: "array",
      prefix: ["unknown"],
      item: other,
      min,
    });
  }

  // With at most one match, at least one of the first two slots (if
  // present) must have a kind for which the predicate can fail.
  return arrayOrOther(
    max === 0
      ? { kind: "array", prefix: [], item: other, min }
      : union([
          { kind: "array", prefix: [other], item: "unknown", min },
          { kind: "array", prefix: ["unknown", other], item: "unknown", min },
        ])
  );
}

function* tails(graph: Graph, node: NodeRef, schema: Raw) {
  for (const key of ["items", "unevaluatedItems", "contains"]) {
    if (schema[key] === undefined || schema[key] === false) {
      continue;
    }

    const child = graph.child(node, key);

    let max =
      key === "contains" ? bound(schema["maxContains"], Infinity) : Infinity;

    if (
      max > 0 &&
      max !== Infinity &&
      list(schema["prefixItems"]).length &&
      requiresMatch(graph, node, schema, child)
    ) {
      max -= 1;
    }

    if (max > 0) {
      yield { node: child, max };
    }
  }
}

// One successful prefix covers every slot up to its end. Beyond the longest
// successful prefix each item needs a matching tail or contains annotation.
export function evaluatedItems({
  graph,
  node: root,
  native,
}: TranslationContext): { max: number; array?: TypeExpr } | undefined {
  const arrays = kindAnalysis(graph, "array");

  const layers = schemaLayers(
    graph,
    root,
    "itemAnnotations",
    constraintTarget,
    arrays.evaluate
  );

  const prefixes = new Map<number, NodeRef[]>();
  const matches = new Set<TypeExpr>();
  let length: number | undefined;
  let extra = 0;
  let size = 0;
  let conditional = false;

  for (const { schema, node } of layers) {
    conditional ||= ["anyOf", "oneOf", "if"].some(
      (key) => schema[key] !== undefined
    );

    for (const tail of tails(graph, node, schema)) {
      extra += tail.max;
      matches.add(native ? domain(graph, tail.node) : "unknown");
      size += 1;
    }

    if (extra === Infinity && matches.has("unknown")) {
      return undefined;
    }

    const count = list(schema["prefixItems"]).length;
    length = Math.max(length ?? 0, count);
    size += count;

    if (count > 0) {
      const group = prefixes.get(count) ?? [];
      group.push(node);
      prefixes.set(count, group);
    }
  }

  if (length === undefined) {
    return undefined;
  }

  if (extra > 0) {
    prefixes.set(0, []);
  }

  const max = length + extra;
  const simple = max === 0 || (!conditional && extra === 0);

  if (simple || !native || size * prefixes.size > typeProductLimit) {
    return max === Infinity ? undefined : { max };
  }

  const item = extra === 0 ? "unknown" : union([...matches]);

  const candidates = prefixes.entries().map(([count, group]): TypeExpr => ({
    kind: "array",
    min: 0,
    ...(extra !== Infinity && { max: count + extra }),
    prefix: Array.from({ length: count }, (_, index) => {
      const options = group.map((node) =>
        domain(graph, graph.child(node, "prefixItems", index))
      );

      return union([...new Set(options)]);
    }),
    item,
  }));

  return { max, array: union(candidates.toArray()) };
}
