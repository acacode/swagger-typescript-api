import {
  fields,
  schemaLayers,
  supportsDefaultMapping,
} from "../dialects/positions.ts";
import { evaluateSchema } from "../dialects/predicate.ts";
import { isRecord, isString, list, strings } from "../input/values.ts";
import { GenerationError } from "../ir.ts";
import type { ApiModel, Graph, NodeRef, Raw, Report } from "../ir.ts";
import { constraintTarget, schemaAliasCycle } from "./limits.ts";
import type { DiscriminatorHint } from "./types.ts";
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

function* alternatives(graph: Graph, node: NodeRef) {
  const schema = fields(node);

  for (const key of ["oneOf", "anyOf"]) {
    for (const index of list(schema[key]).keys()) {
      yield graph.child(node, key, index);
    }
  }
}

// A $ref with sibling constraints describes a different alternative.
const annotations = new Set([
  "$ref",
  "$id",
  "$anchor",
  "$comment",
  "title",
  "description",
  "deprecated",
  "example",
  "examples",
  "default",
]);

function* aliases(graph: Graph, entry: NodeRef) {
  let node = entry;
  const seen = new Set<string>();

  for (;;) {
    if (seen.has(node.id)) {
      throw schemaAliasCycle(node);
    }

    seen.add(node.id);
    yield node;
    const schema = fields(node);
    const ref = schema["$ref"];

    if (
      !isString(ref) ||
      Object.keys(schema).some(
        (key) => !annotations.has(key) && !key.startsWith("x-")
      )
    ) {
      return;
    }

    node = graph.resolve(node, ref);
  }
}

export function discriminatorTarget(graph: Graph, entry: NodeRef) {
  let target = entry;

  for (const alias of aliases(graph, entry)) {
    target = alias;
  }

  return target;
}

export function discriminatorBranches(graph: Graph, node: NodeRef) {
  const branches = new Set<string>();

  if (fields(node)["discriminator"] !== undefined) {
    for (const source of alternatives(graph, node)) {
      const target = resolveBranch(graph, source);

      for (const branch of supportsDefaultMapping(graph, node)
        ? aliases(graph, target)
        : [target]) {
        branches.add(branch.id);
      }
    }
  }

  return branches;
}

function invalid(source: NodeRef, message: string): never {
  throw new GenerationError("INPUT_DISCRIMINATOR", message, source.location);
}

export function emptyObjectWitness(schema: Raw): boolean | null {
  if (schema["enum"] !== undefined || schema["const"] !== undefined) {
    return null;
  }

  const { type, minProperties, required } = schema;

  const permitsObjects =
    type === undefined || type === "object" || strings(type).includes("object");

  return (
    permitsObjects &&
    (minProperties === undefined || minProperties === 0) &&
    !list(required).length
  );
}

function checkDefault(
  graph: Graph,
  node: NodeRef,
  property: string,
  source: NodeRef,
  report: Report
) {
  const untagged = evaluateSchema(graph, node, (schema) =>
    strings(schema["required"]).includes(property) ? false : null
  );

  if (untagged === false) {
    return;
  }

  if (evaluateSchema(graph, node, emptyObjectWitness) === true) {
    invalid(
      source,
      "An optional discriminator property requires a defaultMapping."
    );
  }

  report({
    code: "INPUT_DISCRIMINATOR",
    severity: "warning",
    source: source.location,
    message:
      "Cannot determine whether the discriminator property is required. Add defaultMapping if it is optional.",
  });
}

function* parents(graph: Graph, entry: NodeRef) {
  const branches = list(fields(entry)["allOf"]).map((_, index) =>
    graph.child(entry, "allOf", index)
  );

  for (const { node, schema } of schemaLayers(
    graph,
    branches,
    "allOf",
    constraintTarget
  )) {
    if (schema["discriminator"] !== undefined) {
      yield node.id;
    }
  }
}

// Only the last alias can carry allOf. Share its parents with every alias,
// including those with annotation siblings such as a description.
function indexInheritance({ graph, schemas }: ApiModel) {
  const ancestors = new Map<string, Set<string>>();
  const children = new Map<string, NodeRef[]>();

  function ancestorsOf(child: NodeRef) {
    const chain: string[] = [];
    let target = child;

    for (const entry of aliases(graph, child)) {
      target = entry;

      if (ancestors.has(entry.id)) {
        break;
      }

      chain.push(entry.id);
    }

    const ids = ancestors.get(target.id) ?? new Set(parents(graph, target));

    for (const id of chain) {
      ancestors.set(id, ids);
    }

    return ids;
  }

  for (const child of schemas.values()) {
    for (const id of ancestorsOf(child)) {
      const group = children.get(id) ?? [];
      group.push(child);
      children.set(id, group);
    }
  }

  return { ancestorsOf, children };
}

const inheritance = new WeakMap<
  ApiModel,
  ReturnType<typeof indexInheritance>
>();

const component = /^\/components\/schemas\/[^/]+$/u;

function candidates(model: ApiModel, owner: NodeRef) {
  const { graph } = model;
  const adjacent = [...alternatives(graph, owner)];

  if (!adjacent.length) {
    const index = inheritance.get(model) ?? indexInheritance(model);
    inheritance.set(model, index);

    return {
      accepts: (node: NodeRef) => index.ancestorsOf(node).has(owner.id),
      implicit: index.children.get(owner.id) ?? [],
      message:
        "The mapped schema must inherit the discriminator through allOf.",
    };
  }

  const allowed = discriminatorBranches(graph, owner);
  const implicit: NodeRef[] = [];

  for (const branch of adjacent) {
    allowed.add(branch.id);

    const target = resolveBranch(graph, branch);

    if (component.test(target.location.pointer)) {
      implicit.push(target);
    }
  }

  const accepts = (node: NodeRef) =>
    aliases(graph, node).some((target) => allowed.has(target.id));

  return {
    accepts,
    implicit,
    message: "The mapped schema must be a listed oneOf or anyOf alternative.",
  };
}

export function discriminatorHint(
  model: ApiModel,
  node: NodeRef,
  declare: (target: NodeRef) => string,
  report: Report
): DiscriminatorHint | undefined {
  const { graph } = model;
  const source = graph.child(node, "discriminator");
  const { propertyName, mapping, defaultMapping } = fields(source);

  const defaults = supportsDefaultMapping(graph, node);

  if (mapping !== undefined && !isRecord(mapping)) {
    invalid(
      graph.child(source, "mapping"),
      "Expected a map of discriminator values."
    );
  }

  function resolve(entry: NodeRef) {
    if (!isString(entry.value)) {
      invalid(entry, "Expected a schema name or URI reference.");
    }

    return graph.resolve(node, entry.value, "discriminator");
  }

  if (!defaults && (graph.dialect.swagger || !isString(propertyName))) {
    // Swagger's non-standard object form can mix references with inline
    // schemas. Only the references introduce named models.
    for (const [key, value] of Object.entries(mapping ?? {})) {
      if (!graph.dialect.swagger || isString(value)) {
        declare(resolve(graph.child(source, "mapping", key)));
      }
    }

    return undefined;
  }

  if (!isRecord(source.value)) {
    invalid(source, "Expected a Discriminator Object.");
  }

  if (!isString(propertyName)) {
    invalid(
      graph.child(source, "propertyName"),
      "Expected a discriminator property name."
    );
  }

  const { implicit, accepts, message } = candidates(model, node);

  function target(entry: NodeRef) {
    const resolved = resolve(entry);

    if (defaults && !accepts(resolved)) {
      invalid(entry, message);
    }

    return declare(resolved);
  }

  const hint: DiscriminatorHint = {
    property: propertyName,
    mapping: new Map(implicit.map((item) => [sourceName(item), declare(item)])),
  };

  for (const key of Object.keys(mapping ?? {})) {
    hint.mapping.set(key, target(graph.child(source, "mapping", key)));
  }

  if (!defaults) {
    return hint.mapping.size ? hint : undefined;
  }

  const fallback = graph.child(source, "defaultMapping");

  if (defaultMapping === undefined) {
    checkDefault(graph, node, propertyName, fallback, report);
  } else {
    hint.fallback = target(fallback);
  }

  return hint;
}
