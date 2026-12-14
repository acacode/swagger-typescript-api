import { isRecord, isString, list } from "../input/values.ts";
import type { Graph, NodeRef } from "../ir.ts";
import { getString } from "./types.ts";

export const sourceName = (node: NodeRef): string => {
  const { pointer, uri } = node.location;

  if (pointer) {
    return (pointer.split("/").at(-1) ?? "")
      .replaceAll("~1", "/")
      .replaceAll("~0", "~");
  }

  const title = isRecord(node.value) ? getString(node.value["title"]) : "";

  return (
    title ||
    (uri.split("?")[0]?.split("/").at(-1) ?? "Model").replace(/\.[^.]*$/u, "")
  );
};

const resolveBranch = (graph: Graph, child: NodeRef): NodeRef => {
  const { value } = child;

  return isRecord(value) && isString(value["$ref"])
    ? graph.resolve(child, value["$ref"])
    : child;
};

// A derived allOf can refer back to the union that lists it. Inherit only
// the base constraints there, so the branch does not validate itself.
export function discriminatorBranches(graph: Graph, node: NodeRef) {
  const branches = new Set<string>();
  const schema = node.value;

  if (!isRecord(schema) || schema["discriminator"] === undefined) {
    return branches;
  }

  for (const key of ["oneOf", "anyOf"]) {
    for (const index of list(schema[key]).keys()) {
      const source = graph.child(node, key, index);
      branches.add(resolveBranch(graph, source).id);
    }
  }

  return branches;
}
