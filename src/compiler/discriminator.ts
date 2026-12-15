import { fields, schemaLayers } from "../dialects/positions.ts";
import { evaluateSchema } from "../dialects/predicate.ts";
import { isRecord, isString, list, strings } from "../input/values.ts";
import { GenerationError } from "../ir.ts";
import type { ApiModel, Graph, NodeRef, Raw, Report } from "../ir.ts";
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

  for (;;) {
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

export function discriminatorBranches(graph: Graph, node: NodeRef) {
  const branches = new Set<string>();

  if (fields(node)["discriminator"] !== undefined) {
    for (const source of alternatives(graph, node)) {
      const target = resolveBranch(graph, source);

      for (const branch of graph.dialect.fields.discriminator.includes(
        "defaultMapping"
      )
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

// The empty object is a witness for an optional tag, not a way to decide
// every schema. Other required properties can make this test inconclusive.
function acceptsEmpty(schema: Raw) {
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

  if (evaluateSchema(graph, node, acceptsEmpty) === true) {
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

function inherits(graph: Graph, child: NodeRef, parent: NodeRef) {
  for (const entry of aliases(graph, child)) {
    for (const index of list(fields(entry)["allOf"]).keys()) {
      const branch = graph.child(entry, "allOf", index);

      for (const { node } of schemaLayers(graph, branch, "allOf")) {
        if (node.id === parent.id) {
          return true;
        }
      }
    }
  }

  return false;
}

const component = /^\/components\/schemas\/[^/]+$/u;

function candidates({ graph, schemas }: ApiModel, owner: NodeRef) {
  const adjacent = [...alternatives(graph, owner)];

  if (!adjacent.length) {
    const accepts = (node: NodeRef) => inherits(graph, node, owner);

    return { accepts, implicit: [...schemas.values()].filter(accepts) };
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
    [...aliases(graph, node)].some((target) => allowed.has(target.id));

  return { accepts, implicit };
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

  const resolve = (ref: string) => graph.resolve(node, ref, "discriminator");

  if (!graph.dialect.fields.discriminator.includes("defaultMapping")) {
    if (isRecord(mapping)) {
      for (const ref of Object.values(mapping)) {
        if (isString(ref)) {
          declare(resolve(ref));
        }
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

  if (mapping !== undefined && !isRecord(mapping)) {
    invalid(
      graph.child(source, "mapping"),
      "Expected a map of discriminator values."
    );
  }

  const { implicit, accepts } = candidates(model, node);

  function target(entry: NodeRef) {
    if (!isString(entry.value)) {
      invalid(entry, "Expected a schema name or URI reference.");
    }

    const resolved = resolve(entry.value);

    if (!accepts(resolved)) {
      invalid(
        entry,
        "The mapped schema must be a listed alternative or inherit the discriminator through allOf."
      );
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

  const fallback = graph.child(source, "defaultMapping");

  if (defaultMapping === undefined) {
    checkDefault(graph, node, propertyName, fallback, report);
  } else {
    hint.fallback = target(fallback);
  }

  return hint;
}
