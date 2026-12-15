import { isRecord, isString } from "../input/values.ts";
import type { Graph, NodeRef } from "../ir.ts";
import { GenerationError } from "../ir.ts";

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

export function constraintTarget(graph: Graph, start: NodeRef): NodeRef {
  let node = start;

  while (
    isRecord(node.value) &&
    isString(node.value["$ref"]) &&
    Object.keys(node.value).length === 1
  ) {
    node = graph.resolve(node, node.value["$ref"]);
  }

  return node;
}
