import { fields, schemaLayers } from "../dialects/positions.ts";
import {
  isNumber,
  isRecord,
  isString,
  list,
  strings,
} from "../input/values.ts";
import type { Direction, Graph, JsonValue, NodeRef, Raw } from "../ir.ts";
import type { TranslationContext } from "./containers.ts";
import { checkSchemaDepth } from "./limits.ts";
import type { TypeExpr } from "./types.ts";

// Only references and allOf constrain the same value unconditionally.
const conjuncts = (graph: Graph, root: NodeRef) =>
  schemaLayers(graph, root, "allOf");

export function hidden(node: NodeRef, graph: Graph, direction: Direction) {
  const key = direction === "input" ? "readOnly" : "writeOnly";

  if (isRecord(node.value) && node.value[key] === true) {
    return true;
  }

  for (const { schema } of conjuncts(graph, node)) {
    if (schema[key] === true) {
      return true;
    }
  }

  return false;
}

// A reference may supply the format while a sibling supplies the type.
export function int64Type(layers: Iterable<{ schema: Raw }>) {
  let integer = false;
  let format = false;

  for (const { schema } of layers) {
    const { type } = schema;
    integer ||= type === "integer" || strings(type).includes("integer");
    format ||= schema["format"] === "int64";

    if (integer && format) {
      return true;
    }
  }

  return false;
}

export const usesInt64 = (graph: Graph, root: NodeRef) =>
  int64Type(conjuncts(graph, root));

export function unicodePattern(pattern: string) {
  try {
    return new RegExp(pattern, "u");
  } catch {
    return null;
  }
}

export function propertyPatterns(graph: Graph, node: NodeRef) {
  const patterns = graph.child(node, "patternProperties");

  return Object.keys(fields(patterns))
    .toSorted()
    .map((key) => ({
      key,
      pattern: unicodePattern(key),
      child: graph.child(patterns, key),
    }));
}

export function containerHint(schema: Raw) {
  if (
    [
      "properties",
      "patternProperties",
      "unevaluatedProperties",
      "additionalProperties",
      "propertyNames",
    ].some((key) => schema[key] !== undefined) ||
    list(schema["required"]).length
  ) {
    return "object";
  }

  return schema["items"] !== undefined || schema["prefixItems"] !== undefined
    ? "array"
    : undefined;
}

export const remainingItems = Symbol("items");
export const matchingProperties = Symbol("patternProperties");
export const otherProperties = Symbol("additionalProperties");

type Position =
  | string
  | number
  | typeof remainingItems
  | typeof matchingProperties
  | typeof otherProperties;

export interface Composition {
  key: string;
  roots: NodeRef[];
  sharedTargets: Set<string>;
  literals: boolean;
  int64: boolean;
  sharedInt64Root?: string;
  projectKeys: boolean;
  container: "array" | "object" | "mixed" | undefined;
  declared: Set<string>;
  required: Set<string>;
  hidden: Set<string>;
  projections: Map<string, TypeExpr | undefined>;
  prefixLength: number;
  children: Map<Position, Composition>;
}

const restrictsKeys = (schema: Raw) =>
  schema["additionalProperties"] === false ||
  schema["propertyNames"] !== undefined;

const projectable = (value: JsonValue | undefined) =>
  isNumber(value) || isRecord(value) || Array.isArray(value);

const hasLiteral = (schema: Raw) =>
  projectable(schema["const"]) || list(schema["enum"]).some(projectable);

type LiteralMode = "unconditional" | "declarations";

export function literalLayers(
  graph: Graph,
  roots: NodeRef[],
  mode: LiteralMode
) {
  const layers = new Map<string, Layer>();
  const pending = [roots];

  for (const batch of pending) {
    for (const { node, schema } of schemaLayers(graph, batch, mode)) {
      if (layers.has(node.id)) {
        continue;
      }

      layers.set(node.id, { node, schema });

      if (
        isRecord(schema["if"]) &&
        (mode === "declarations" || schema["else"] === false)
      ) {
        pending.push([graph.child(node, "if")]);
      }
    }
  }

  return [...layers.values()];
}

const hasLiterals = (graph: Graph, roots: NodeRef[]) =>
  literalLayers(graph, roots, "declarations").some(({ schema }) =>
    hasLiteral(schema)
  );

function hasSiblings(graph: Graph, schema: Raw) {
  if (!graph.dialect.jsonSchema2020 || !isString(schema["$ref"])) {
    return false;
  }

  return (
    [
      "type",
      "format",
      "properties",
      "patternProperties",
      "unevaluatedProperties",
      "required",
      "prefixItems",
      "unevaluatedItems",
      "contains",
      "if",
      "dependentSchemas",
      "oneOf",
      "anyOf",
      "items",
      "additionalProperties",
    ].some((key) => schema[key] !== undefined) ||
    restrictsKeys(schema) ||
    hasLiteral(schema)
  );
}

interface Layer {
  node: NodeRef;
  schema: Raw;
}

function containerScope(
  graph: Graph,
  layers: Layer[]
): Composition["container"] {
  if (!graph.dialect.jsonSchema2020) {
    return undefined;
  }

  let container: Composition["container"];
  let untyped = 0;

  for (const { schema } of layers) {
    const { type } = schema;

    if (type === "object" || type === "array") {
      container = type;
    } else if (
      !container &&
      strings(type).some((name) => name === "object" || name === "array")
    ) {
      container = "mixed";
    } else if (type === undefined && containerHint(schema) !== undefined) {
      untyped += 1;
    }
  }

  if (!untyped) {
    return undefined;
  }

  if (container || untyped === 1) {
    return container;
  }

  const references = layers.flatMap(({ schema }) =>
    list(schema["allOf"]).filter(
      (part) => isRecord(part) && isString(part["$ref"])
    )
  );

  return references.length > 1 ? "mixed" : undefined;
}

function sharedTargets(graph: Graph, layers: Layer[]) {
  const seen = new Set<string>();
  const shared = new Set<string>();

  for (const { node, schema } of layers) {
    for (const index of list(schema["allOf"]).keys()) {
      let child = graph.child(node, "allOf", index);

      while (isRecord(child.value) && isString(child.value["$ref"])) {
        child = graph.resolve(child, child.value["$ref"]);

        if (seen.has(child.id)) {
          shared.add(child.id);
          break;
        }

        seen.add(child.id);
      }
    }
  }

  return shared;
}

function groupProperties(
  graph: Graph,
  layers: Layer[],
  properties: Map<string, NodeRef[]>
) {
  const extras: NodeRef[] = [];
  const dynamic: NodeRef[] = [];
  let dictionaries = 0;

  for (const { node, schema } of layers) {
    const patterns = propertyPatterns(graph, node).flatMap(
      ({ pattern, child }) => (pattern === null ? [] : [{ pattern, child }])
    );

    const extra = isRecord(schema["additionalProperties"])
      ? graph.child(node, "additionalProperties")
      : undefined;

    dynamic.push(...patterns.map(({ child }) => child));

    if (extra) {
      const group = patterns.length ? dynamic : extras;
      group.push(extra);
    }

    if (extra || patterns.length > 0) {
      dictionaries += 1;
      const local = fields(graph.child(node, "properties"));

      for (const [name, group] of properties) {
        const matches = patterns.flatMap(({ pattern, child }) =>
          pattern.test(name) ? [child] : []
        );

        if (extra && !matches.length && !Object.hasOwn(local, name)) {
          matches.push(extra);
        }

        group.push(...matches);
      }
    }
  }

  return { extras, dynamic, dictionaries };
}

function groupItems(graph: Graph, layers: Layer[], prefix: NodeRef[][]) {
  const items: NodeRef[] = [];

  for (const { node, schema } of layers) {
    const count = list(schema["prefixItems"]).length;

    for (const [index, group] of prefix.slice(0, count).entries()) {
      group.push(graph.child(node, "prefixItems", index));
    }
  }

  for (const { node, schema } of layers) {
    if (isRecord(schema["items"])) {
      const item = graph.child(node, "items");
      items.push(item);

      for (const group of prefix.slice(list(schema["prefixItems"]).length)) {
        group.push(item);
      }
    }
  }

  return items;
}

function literalPositions(
  graph: Graph,
  layers: Layer[],
  value: JsonValue[] | Raw,
  mode: LiteralMode
) {
  const groups = new Map<string, NodeRef[]>();

  if (Array.isArray(value)) {
    const items = value.map((): NodeRef[] => []);
    groupItems(graph, layers, items);

    for (const { node, schema } of layers) {
      const { contains } = schema;

      const alwaysMatches =
        contains === true ||
        (isRecord(contains) && Object.keys(contains).length === 0);

      const required = (schema["minContains"] ?? 1) === value.length;

      if (
        alwaysMatches ||
        (isRecord(contains) && (required || mode === "declarations"))
      ) {
        const child = graph.child(node, "contains");

        for (const group of items) {
          group.push(child);
        }
      }
    }

    for (const [index, group] of items.entries()) {
      groups.set(String(index), group);
    }
  } else {
    const applicable = layers.filter(({ schema }) =>
      strings(schema["required"]).every((name) => Object.hasOwn(value, name))
    );

    for (const name of Object.keys(value)) {
      groups.set(
        name,
        applicable.flatMap(({ node, schema }) => {
          const { properties } = schema;

          return isRecord(properties) && Object.hasOwn(properties, name)
            ? [graph.child(node, "properties", name)]
            : [];
        })
      );
    }

    groupProperties(graph, applicable, groups);
  }

  return groups;
}

export function literalChildren(
  graph: Graph,
  roots: NodeRef[],
  value: JsonValue[] | Raw,
  mode: LiteralMode
) {
  const layers = literalLayers(graph, roots, mode);
  const groups = literalPositions(graph, layers, value, mode);

  const keyword = Array.isArray(value)
    ? "unevaluatedItems"
    : "unevaluatedProperties";

  const fallback = Array.isArray(value) ? "items" : "additionalProperties";

  const coverage = mode === "unconditional" ? "declarations" : "unconditional";

  for (const { node } of layers.filter(({ schema }) =>
    isRecord(schema[keyword])
  )) {
    const scope = literalLayers(graph, [node], coverage);

    if (
      scope.some(
        (layer) =>
          layer.schema[fallback] !== undefined ||
          (layer.node.id !== node.id && layer.schema[keyword] !== undefined)
      )
    ) {
      continue;
    }

    const evaluated = literalPositions(graph, scope, value, coverage);
    const child = graph.child(node, keyword);

    for (const [name, group] of groups) {
      if (evaluated.get(name)?.length === 0) {
        group.push(child);
      }
    }
  }

  return groups;
}

function* childGroups(
  graph: Graph,
  layers: Layer[],
  properties: Map<string, NodeRef[]>,
  prefix: NodeRef[][]
): Generator<[Position, NodeRef[]]> {
  const { extras, dynamic, dictionaries } = groupProperties(
    graph,
    layers,
    properties
  );

  yield* properties;

  // Only catchalls without patterns are shared unconditionally. Other
  // overlaps depend on the key and must be resolved during validation.
  if (dynamic.length && dictionaries > 1) {
    yield [matchingProperties, [...dynamic, ...extras]];
  }

  yield [otherProperties, extras];
  const items = groupItems(graph, layers, prefix);
  yield* prefix.entries();
  yield [remainingItems, items];
}

function collect(graph: Graph, layers: Layer[], direction: Direction) {
  const properties = new Map<string, NodeRef[]>();
  let prefixLength = 0;
  const required = new Set<string>();
  const excluded = new Set<string>();
  const shared = new Set<string>();
  let restricted = false;

  for (const { node, schema: part } of layers) {
    restricted ||= restrictsKeys(part);

    const names = Object.keys(fields(graph.child(node, "properties")));
    const local = strings(part["required"]);

    for (const name of [...local, ...names]) {
      if (properties.has(name) || required.has(name)) {
        shared.add(name);
      }
    }

    for (const name of local) {
      required.add(name);
    }

    for (const name of names) {
      const child = graph.child(node, "properties", name);
      const siblings = properties.get(name) ?? [];
      siblings.push(child);
      properties.set(name, siblings);

      if (hidden(child, graph, direction)) {
        excluded.add(name);
      }
    }

    prefixLength = Math.max(prefixLength, list(part["prefixItems"]).length);
  }

  const overlap = [...required, ...excluded].some((name) => shared.has(name));

  const projectKeys = overlap || (restricted && required.size > 0);

  for (const name of excluded) {
    required.delete(name);
  }

  const declared = new Set(properties.keys());

  for (const name of required) {
    if (!properties.has(name)) {
      properties.set(name, []);
    }
  }

  return {
    rules: {
      sharedTargets: sharedTargets(graph, layers),
      int64: int64Type(layers),
      projectKeys,
      container: containerScope(graph, layers),
      declared,
      prefixLength,
      required,
      hidden: excluded,
    },
    groups: childGroups(
      graph,
      layers,
      properties,
      Array.from({ length: prefixLength }, () => [])
    ),
  };
}

export function sharedScope(
  graph: Graph,
  roots: NodeRef[],
  direction: Direction,
  mode: "composition" | "sequence" = "composition"
) {
  const scopes = new Map<string, Composition>();

  const parents = new Map<
    Composition,
    { parent: Composition; position: Position }[]
  >();

  const needed = new Set<Composition>();

  function project(nodes: NodeRef[], depth = 0): Composition {
    if (nodes[0]) {
      checkSchemaDepth(nodes[0], depth);
    }

    const layers = new Map<string, Layer>();

    for (const node of nodes) {
      for (const layer of conjuncts(graph, node)) {
        // A bare reference contributes no constraints of its own to this scope.
        if (
          isString(layer.schema["$ref"]) &&
          Object.keys(layer.schema).length === 1
        ) {
          continue;
        }

        layers.set(layer.node.id, layer);
      }
    }

    const key = JSON.stringify([...layers.keys()].toSorted());
    const known = scopes.get(key);

    if (known) {
      for (const id of layers.keys()) {
        known.sharedTargets.add(id);
      }

      return known;
    }

    const { rules, groups } = collect(graph, [...layers.values()], direction);

    const result: Composition = {
      ...rules,
      roots: nodes,
      literals: layers.size > 1 && hasLiterals(graph, nodes),
      key,
      children: new Map(),
      projections: new Map(),
    };

    scopes.set(key, result);

    if (
      result.literals ||
      rules.int64 ||
      rules.projectKeys ||
      rules.container !== undefined
    ) {
      needed.add(result);
    }

    for (const [position, siblings] of groups) {
      if (siblings.length < 2) {
        continue;
      }

      const child = project(siblings, depth + 1);
      const links = parents.get(child) ?? [];
      links.push({ parent: result, position });
      parents.set(child, links);
    }

    return result;
  }

  const initial = project(roots);
  const numeric = new Set([...needed].filter((scope) => scope.int64));

  for (const scope of numeric) {
    for (const { parent } of parents.get(scope) ?? []) {
      numeric.add(parent);
    }
  }

  // Walk back from shared fields so recursive paths are retained only when needed.
  for (const child of needed) {
    for (const { parent, position } of parents.get(child) ?? []) {
      if (position === matchingProperties) {
        if (!numeric.has(child) || !roots[0]) {
          continue;
        }

        initial.sharedInt64Root = roots[0].id;
      }

      parent.children.set(position, child);
      needed.add(parent);
    }
  }

  // A literal may occur at any shared position, including a field of an item.
  // Leave unrelated constraints to the per-item validator for local diagnostics.
  const selected =
    mode === "sequence" && ![...needed].some((scope) => scope.literals)
      ? numeric
      : needed;

  return selected.has(initial) ? initial : undefined;
}

export function branchScope(
  { graph, node, schema, rules, direction }: TranslationContext,
  branch: NodeRef,
  keyword: string
): Composition | undefined {
  if (!isRecord(branch.value)) {
    return undefined;
  }

  const exact = rules?.int64 === true || int64Type([{ schema }]);
  const roots = rules && (rules.int64 || rules.literals) ? rules.roots : [];

  const own = Object.fromEntries(
    Object.entries(schema).filter(
      ([key]) =>
        key !== keyword &&
        !(key === "if" && (keyword === "then" || keyword === "else"))
    )
  );

  const inherited = roots.filter((root) => root.id !== node.id);

  if (keyword === "then" && isRecord(schema["if"])) {
    inherited.push(graph.child(node, "if"));
  }

  if (
    (!inherited.length && !Object.keys(own).length) ||
    (!exact && !hasLiterals(graph, [branch]))
  ) {
    return undefined;
  }

  return sharedScope(
    graph,
    [{ ...node, value: own }, ...inherited, branch],
    direction
  );
}

const aliasMetadata = new Set([
  "$schema",
  "$defs",
  "$id",
  "$anchor",
  "$dynamicAnchor",
  "$comment",
  "title",
  "description",
  "default",
  "deprecated",
  "readOnly",
  "writeOnly",
  "example",
  "examples",
]);

function singleReference(graph: Graph, schema: Raw) {
  const { jsonSchema2020 } = graph.dialect;

  const metadata = (key: string) =>
    aliasMetadata.has(key) || (jsonSchema2020 && key.startsWith("x-"));

  if (Object.keys(schema).some((key) => key !== "allOf" && !metadata(key))) {
    return false;
  }

  let found = false;

  for (const part of list(schema["allOf"])) {
    if (jsonSchema2020 && part === true) {
      continue;
    }

    if (
      found ||
      !isRecord(part) ||
      !isString(part["$ref"]) ||
      Object.keys(part).some((key) => key !== "$ref" && !metadata(key))
    ) {
      return false;
    }

    found = true;
  }

  return found;
}

export function composition(
  graph: Graph,
  root: NodeRef,
  schema: Raw,
  direction: Direction
): Composition | undefined {
  const overlap =
    schema["patternProperties"] !== undefined &&
    (schema["properties"] !== undefined || schema["required"] !== undefined);

  if (
    !overlap &&
    !hasSiblings(graph, schema) &&
    (!Array.isArray(schema["allOf"]) || singleReference(graph, schema))
  ) {
    return undefined;
  }

  return sharedScope(graph, [root], direction);
}
