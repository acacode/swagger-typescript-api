import { fields, schemaLayers } from "../dialects/positions.ts";
import { isRecord, isString, strings } from "../input/values.ts";
import type { Direction, Graph, NodeRef, Raw } from "../ir.ts";
import type { Expr } from "./types.ts";

// Only references and allOf constrain the same value unconditionally.
export const conjuncts = (graph: Graph, root: NodeRef) =>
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
function int64Type(layers: Iterable<{ schema: Raw }>) {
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

export interface Composition {
  int64: boolean;
  declared: Set<string>;
  required: Set<string>;
  hidden: Set<string>;
  projections: Map<string, Expr>;
  children: Map<string, Composition>;
}

const restrictsKeys = (schema: Raw) =>
  schema["additionalProperties"] === false ||
  schema["propertyNames"] !== undefined;

function hasSiblings(graph: Graph, schema: Raw) {
  if (graph.dialect !== "3.1" || !isString(schema["$ref"])) {
    return false;
  }

  return (
    [
      "type",
      "format",
      "properties",
      "required",
      "items",
      "additionalProperties",
    ].some((key) => schema[key] !== undefined) || restrictsKeys(schema)
  );
}

function collect(
  graph: Graph,
  layers: { node: NodeRef; schema: Raw }[],
  direction: Direction
) {
  const properties = new Map<string, NodeRef[]>();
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
  }

  const group = (key: string) =>
    layers.flatMap(({ node, schema }) =>
      isRecord(schema[key]) ? [graph.child(node, key)] : []
    );

  const overlap = [...required, ...excluded].some((name) => shared.has(name));

  const projectKeys = overlap || (restricted && required.size > 0);

  for (const name of excluded) {
    required.delete(name);
  }

  return {
    rules: {
      int64: int64Type(layers),
      declared: new Set(properties.keys()),
      required,
      hidden: excluded,
    },
    groups: [
      ...properties.values(),
      group("items"),
      group("additionalProperties"),
    ],
    projectKeys,
  };
}

export function composition(
  graph: Graph,
  root: NodeRef,
  schema: Raw,
  direction: Direction
): Composition | undefined {
  if (!hasSiblings(graph, schema) && !Array.isArray(schema["allOf"])) {
    return undefined;
  }

  const scopes = new Map<string, Composition | undefined>();

  function project(nodes: NodeRef[]): Composition | undefined {
    const layers = new Map<string, { node: NodeRef; schema: Raw }>();

    for (const node of nodes) {
      for (const layer of conjuncts(graph, node)) {
        layers.set(layer.node.id, layer);
      }
    }

    const key = JSON.stringify([...layers.keys()]);

    if (scopes.has(key)) {
      return scopes.get(key);
    }

    scopes.set(key, undefined);

    const { rules, groups, projectKeys } = collect(
      graph,
      [...layers.values()],
      direction
    );

    const children = new Map<string, Composition>();

    for (const siblings of groups) {
      if (siblings.length < 2) {
        continue;
      }

      const child = project(siblings);

      if (child && (child.int64 || child.children.size)) {
        for (const sibling of siblings) {
          children.set(sibling.id, child);
        }
      }
    }

    if (!rules.int64 && !projectKeys && !children.size) {
      return undefined;
    }

    const result = {
      ...rules,
      children,
      projections: new Map<string, Expr>(),
    };

    scopes.set(key, result);

    return result;
  }

  return project([root]);
}
