import { fields } from "../dialects/positions.ts";
import { isRecord, isString, list, strings } from "../input/values.ts";
import type { Direction, Graph, NodeRef, Raw } from "../ir.ts";
import type { Expr } from "./types.ts";

// Only references and allOf constrain the same value unconditionally.
export function* conjuncts(graph: Graph, root: NodeRef) {
  const queue = [root];
  const seen = new Set<string>();

  for (const node of queue) {
    const schema = node.value;

    if (!isRecord(schema) || seen.has(node.id)) {
      continue;
    }

    seen.add(node.id);
    const ref = schema["$ref"];

    if (isString(ref)) {
      queue.push(graph.resolve(node, ref));
    }

    if (graph.dialect === "3.1" || !isString(ref)) {
      yield { node, schema };

      for (const index of list(schema["allOf"]).keys()) {
        queue.push(graph.child(node, "allOf", index));
      }
    }
  }
}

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
export function usesInt64(graph: Graph, root: NodeRef) {
  let integer = false;
  let format = false;

  for (const { schema } of conjuncts(graph, root)) {
    const { type } = schema;
    integer ||= type === "integer" || strings(type).includes("integer");
    format ||= schema["format"] === "int64";

    if (integer && format) {
      return true;
    }
  }

  return false;
}

export interface Composition {
  int64: boolean;
  declared: Set<string>;
  required: Set<string>;
  hidden: Set<string>;
  projections: Map<string, Expr>;
}

const restrictsKeys = (schema: Raw) =>
  schema["additionalProperties"] === false ||
  schema["propertyNames"] !== undefined;

function hasSiblings(graph: Graph, schema: Raw) {
  if (graph.dialect !== "3.1" || !isString(schema["$ref"])) {
    return false;
  }

  return (
    ["type", "format", "properties", "required"].some(
      (key) => schema[key] !== undefined
    ) || restrictsKeys(schema)
  );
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

  const declared = new Set<string>();
  const required = new Set<string>();
  const excluded = new Set<string>();
  const shared = new Set<string>();
  let restricted = false;

  for (const { node, schema: part } of conjuncts(graph, root)) {
    restricted ||= restrictsKeys(part);

    const names = Object.keys(fields(graph.child(node, "properties")));
    const local = strings(part["required"]);

    for (const name of [...local, ...names]) {
      if (declared.has(name) || required.has(name)) {
        shared.add(name);
      }
    }

    for (const name of local) {
      required.add(name);
    }

    for (const name of names) {
      declared.add(name);

      if (hidden(graph.child(node, "properties", name), graph, direction)) {
        excluded.add(name);
      }
    }
  }

  const overlap = [...required, ...excluded].some((name) => shared.has(name));

  const int64 = usesInt64(graph, root);

  if (!int64 && !overlap && !(restricted && required.size)) {
    return undefined;
  }

  for (const name of excluded) {
    required.delete(name);
  }

  return {
    int64,
    declared,
    required,
    hidden: excluded,
    projections: new Map(),
  };
}
