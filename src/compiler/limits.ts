import { isRecord, isString } from "../input/values.ts";
import type { Graph, NodeRef } from "../ir.ts";
import { GenerationError } from "../ir.ts";

export function schemaAliasCycle(node: NodeRef) {
  return new GenerationError(
    "SCHEMA_ALIAS_CYCLE",
    "Schema aliases form a cycle with no enclosing object or array.",
    node.location
  );
}

export function checkSchemaDepth(node: NodeRef, depth: number) {
  if (depth > 512) {
    throw new GenerationError(
      "SCHEMA_DEPTH",
      "Schema expansion exceeds 512 nested steps.",
      node.location
    );
  }
}

export function compilerGraph(graph: Graph): Graph {
  let visits = 0;

  function count(node: NodeRef) {
    visits += 1;

    if (visits > 1_000_000) {
      throw new GenerationError(
        "SCHEMA_EXPANSION",
        "Schema analysis exceeds 1000000 graph operations.",
        node.location
      );
    }
  }

  return {
    ...graph,
    child(node, ...path) {
      count(node);

      return graph.child(node, ...path);
    },
    resolve(node, ref, section) {
      count(node);

      return graph.resolve(node, ref, section);
    },
  };
}

// The input graph has already rejected alias cycles. Compress only pure
// references, keyed by the scoped node id so dynamic bindings stay distinct.
const targets = new WeakMap<Graph, Map<string, NodeRef>>();

export function constraintTarget(graph: Graph, start: NodeRef): NodeRef {
  let node = start;
  const path: string[] = [];
  const cache = targets.get(graph);

  while (
    isRecord(node.value) &&
    isString(node.value["$ref"]) &&
    Object.keys(node.value).length === 1
  ) {
    const known = cache?.get(node.id);

    if (known) {
      node = known;
      break;
    }

    path.push(node.id);
    node = graph.resolve(node, node.value["$ref"]);
  }

  if (path.length) {
    const resolved = cache ?? new Map<string, NodeRef>();

    for (const id of path) {
      resolved.set(id, node);
    }

    targets.set(graph, resolved);
  }

  return node;
}
