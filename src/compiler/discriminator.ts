import { isRecord, isString, list } from "../input/values.ts";
import type { ApiModel, Graph, NodeRef } from "../ir.ts";
import { conjuncts } from "./composition.ts";
import { finite } from "./literals.ts";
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

const tagValue = (
  graph: Graph,
  source: NodeRef,
  property: string
): string | undefined => {
  for (const { node } of conjuncts(graph, source)) {
    const values = finite(
      graph,
      graph.child(node, "properties", property)
    )?.filter(({ value }) => value !== null);

    if (values?.length === 1 && isString(values[0]?.value)) {
      return values[0].value;
    }
  }

  return undefined;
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

  const add = (target: NodeRef, source = target): void => {
    if (!branches.has(target.id)) {
      branches.set(target.id, {
        node: target,
        tags: [tagValue(graph, source, property) ?? sourceName(target)],
      });
    }
  };

  for (const key of ["oneOf", "anyOf"]) {
    for (const index of list(schema[key]).keys()) {
      const source = graph.child(node, key, index);
      add(resolveBranch(graph, source), source);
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
