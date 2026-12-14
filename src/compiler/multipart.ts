import { encoded, invalidMultipart as invalid } from "../dialects/encoding.ts";
import type { Part } from "../dialects/encoding.ts";
import { swaggerStyle } from "../dialects/parameters.ts";
import { fields } from "../dialects/positions.ts";
import { isRecord, list } from "../input/values.ts";
import type { ApiModel, Graph, Media, NodeRef, Raw } from "../ir.ts";
import { mediaType } from "../runtime/fetch.ts";
import type { MultipartPlan } from "../runtime/fetch.ts";
import { conjuncts } from "./composition.ts";
import { inferredType } from "./literals.ts";

export type Wire = "form" | "part" | "json" | "binary" | "opaque";

export function childWire(wire: Wire, parent: NodeRef, child: NodeRef): Wire {
  if (wire === "json") {
    return wire;
  }

  const path = child.location.pointer.slice(parent.location.pointer.length);

  if (
    wire === "binary" &&
    (path.startsWith("/prefixItems/") || path === "/items")
  ) {
    return "json";
  }

  if (path.startsWith("/properties/") || path === "/additionalProperties") {
    return wire === "form" ? "part" : "json";
  }

  return wire;
}

interface Layer {
  node: NodeRef;
  schema: Raw;
}

function layers(graph: Graph, roots: NodeRef[]) {
  const queue = [...roots];
  const result = new Map<string, Layer>();

  for (const root of queue) {
    for (const layer of conjuncts(graph, root)) {
      const { node, schema } = layer;

      if (result.has(node.id)) {
        continue;
      }

      result.set(node.id, layer);

      for (const key of ["oneOf", "anyOf"]) {
        for (const index of list(schema[key]).keys()) {
          queue.push(graph.child(node, key, index));
        }
      }
    }
  }

  return [...result.values()];
}

function fieldType(entries: Layer[]) {
  let type: string | undefined;
  let nullable = false;

  for (const { node, schema } of entries) {
    for (const member of inferredType(schema)) {
      if (member === "null") {
        nullable = true;
        continue;
      }

      const next = member === "integer" ? "number" : member;

      if (type !== undefined && type !== next) {
        invalid(
          node,
          "Multipart alternatives must share one field representation."
        );
      }

      type = next;
    }
  }

  return type ?? (nullable ? "null" : undefined);
}

function checkTransfer(graph: Graph, items: Layer[]) {
  for (const { node, schema } of items) {
    if (
      graph.dialect === "3.1"
        ? schema["contentEncoding"] !== undefined
        : schema["format"] === "byte"
    ) {
      invalid(
        node,
        "Content-Transfer-Encoding is unsupported. Use a raw file part or a string inside JSON."
      );
    }
  }
}

function representation(
  graph: Graph,
  parts: Layer[],
  type: string | undefined,
  source: NodeRef
): Part["kind"] {
  switch (type) {
    case "number":
    case "boolean": {
      return type;
    }

    case "object":
    case "array":
    case "null": {
      return "json";
    }

    case "string": {
      checkTransfer(graph, parts);

      return graph.dialect !== "3.1" &&
        parts.some(({ schema }) => schema["format"] === "binary")
        ? "binary"
        : "string";
    }

    case undefined: {
      if (graph.dialect === "3.1") {
        return "binary";
      }

      return invalid(
        source,
        "Declare a multipart field type in Swagger 2.0 and OpenAPI 3.0."
      );
    }

    default: {
      return invalid(
        source,
        "Expected a standard multipart field type for this OpenAPI version."
      );
    }
  }
}

function arrayItems(graph: Graph, entries: Layer[]) {
  return entries.flatMap(({ node, schema }) => {
    if (schema["prefixItems"] !== undefined) {
      invalid(node, "Multipart arrays need a single item schema.");
    }

    return inferredType(schema).includes("array")
      ? [graph.child(node, "items")]
      : [];
  });
}

function swaggerArray(graph: Graph, node: NodeRef, part: Part): Part {
  const encoding = swaggerStyle(graph, node);

  if (encoding.explode) {
    return {
      ...part,
      ...(encoding.itemStyles && { itemStyles: encoding.itemStyles }),
    };
  }

  return { ...part, ...encoding };
}

export function multipartModels({ graph, operations }: ApiModel) {
  const plans = new Map<Media, MultipartPlan>();
  const binary = new Set<string>();
  const projected = new Set<string>();
  let usesMultipartParser = false;

  function plan(media: Media, root: NodeRef, request: boolean) {
    const form = layers(graph, [root]);
    const properties = new Map<string, NodeRef[]>();
    const additional: NodeRef[] = [];
    const { encoding } = media;

    if (fieldType(form) !== "object") {
      invalid(root, "A multipart form needs an object schema.");
    }

    for (const { node, schema } of form) {
      const names = fields(graph.child(node, "properties"));

      for (const name of Object.keys(names)) {
        const nodes = properties.get(name) ?? [];
        nodes.push(graph.child(node, "properties", name));
        properties.set(name, nodes);
      }

      if (isRecord(schema["additionalProperties"])) {
        additional.push(graph.child(node, "additionalProperties"));
      }
    }

    if (encoding && encoding.value !== undefined) {
      if (!isRecord(encoding.value)) {
        invalid(encoding, "Expected a map of multipart encodings.");
      }

      for (const key of Object.keys(fields(encoding))) {
        if (!properties.has(key)) {
          invalid(
            graph.child(encoding, key),
            "A multipart encoding must name a declared property."
          );
        }
      }
    }

    function field(roots: NodeRef[], entry?: NodeRef): Part {
      const fieldsOfValue = layers(graph, roots);
      const repeated = fieldType(fieldsOfValue) === "array";
      const values = repeated ? arrayItems(graph, fieldsOfValue) : roots;
      const items = repeated ? layers(graph, values) : fieldsOfValue;
      const type = fieldType(items);
      const source = items[0]?.node ?? root;
      const kind = representation(graph, items, type, source);
      const part: Part = { kind, ...(repeated && { repeated }) };

      if (graph.dialect === "3.1" && kind === "binary") {
        for (const { node } of [...form, ...fieldsOfValue, ...items]) {
          projected.add(node.id);
        }

        for (const node of values) {
          binary.add(node.id);
        }
      }

      if (graph.dialect === "2.0" && repeated) {
        return request
          ? swaggerArray(graph, fieldsOfValue[0]?.node ?? root, part)
          : part;
      }

      const result = entry ? encoded(graph, entry, part) : part;

      if (
        request &&
        (type === "array" || type === "null") &&
        result.contentTypes === undefined
      ) {
        invalid(
          source,
          "Declare application/json for a null-only field or a nested array."
        );
      }

      return result;
    }

    const declared = [...properties].map(
      ([name, roots]) =>
        [name, field(roots, encoding && graph.child(encoding, name))] as const
    );

    plans.set(media, {
      fields: Object.fromEntries(declared),
      ...(additional.length && { additional: field(additional) }),
    });
  }

  for (const op of operations) {
    for (const media of op.body?.content ?? []) {
      if (media.schema && mediaType(media.type) === "multipart/form-data") {
        plan(media, media.schema, true);
      }
    }

    for (const response of op.responses) {
      for (const media of response.content) {
        if (media.schema && mediaType(media.type) === "multipart/form-data") {
          plan(media, media.schema, false);
          usesMultipartParser = true;
        }
      }
    }
  }

  return { plans, binary, projected, usesMultipartParser };
}
