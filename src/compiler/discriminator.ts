import { isRecord, isString, list } from "../input/values.ts";
import type { ApiModel, Graph, NodeRef } from "../ir.ts";
import type { Expr } from "./types.ts";
import { getString, literal, union } from "./types.ts";

interface Branch {
  node: NodeRef;
  tags: string[];
}

export interface Discriminator {
  property: string;
  branches: Map<string, Branch>;
}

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

const tagValue = (target: NodeRef, property: string): string => {
  const props = isRecord(target.value) && target.value["properties"];
  const field = isRecord(props) && props[property];

  if (isRecord(field)) {
    const values = list(field["enum"]);

    const value =
      getString(field["const"]) ||
      (values.length === 1 ? getString(values[0]) : "");

    if (value) {
      return value;
    }
  }

  return sourceName(target);
};

const inferSubclasses = (
  { graph, schemas }: ApiModel,
  node: NodeRef,
  add: (target: NodeRef) => void
): void => {
  for (const target of schemas.values()) {
    const allOf = isRecord(target.value) && target.value["allOf"];

    for (const index of list(allOf).keys()) {
      if (
        resolveBranch(graph, graph.child(target, "allOf", index)).id === node.id
      ) {
        add(target);
      }
    }
  }
};

export const discriminator = (
  model: ApiModel,
  node: NodeRef
): Discriminator | undefined => {
  if (!isRecord(node.value)) {
    return undefined;
  }

  const { graph } = model;
  const schema = node.value;
  const spec = schema["discriminator"];

  const property = isRecord(spec)
    ? getString(spec["propertyName"])
    : getString(spec);

  if (!property) {
    return undefined;
  }

  const branches = new Map<string, Branch>();
  const mapping = isRecord(spec) && spec["mapping"];

  if (isRecord(mapping)) {
    for (const [tag, value] of Object.entries(mapping)) {
      const target = isString(value)
        ? graph.resolve(node, value, "discriminator")
        : graph.child(node, "discriminator", "mapping", tag);

      const branch = branches.get(target.id) ?? { node: target, tags: [] };
      branch.tags.push(tag);
      branches.set(target.id, branch);
    }
  }

  const add = (target: NodeRef): void => {
    if (!branches.has(target.id)) {
      branches.set(target.id, {
        node: target,
        tags: [tagValue(target, property)],
      });
    }
  };

  for (const key of ["oneOf", "anyOf"]) {
    for (const index of list(schema[key]).keys()) {
      add(resolveBranch(graph, graph.child(node, key, index)));
    }
  }

  if (branches.size === 0) {
    inferSubclasses(model, node, add);
  }

  return branches.size > 0 ? { property, branches } : undefined;
};

export const tagged = (property: string, tags: string[]): Expr => ({
  kind: "object",
  fields: [{ name: property, required: true, type: union(tags.map(literal)) }],
});
