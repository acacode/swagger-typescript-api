import {
  encoded,
  invalidMultipart as invalid,
  multipartEncoding,
} from "../dialects/encoding.ts";
import type { Part } from "../dialects/encoding.ts";
import { swaggerStyle } from "../dialects/parameters.ts";
import { fields, schemaLayers } from "../dialects/positions.ts";
import { isRecord } from "../input/values.ts";
import type { ApiModel, Graph, Media, NodeRef, Raw } from "../ir.ts";
import { isJsonMediaType, matchesPart, mediaType } from "../runtime/fetch.ts";
import type { MultipartPlan } from "../runtime/fetch.ts";
import { propertyPatterns } from "./composition.ts";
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

  if (
    path.startsWith("/properties/") ||
    path.startsWith("/patternProperties/") ||
    path === "/additionalProperties" ||
    path === "/unevaluatedProperties"
  ) {
    return wire === "form" ? "part" : "json";
  }

  return wire;
}

interface Layer {
  node: NodeRef;
  schema: Raw;
}

const layers = (graph: Graph, roots: NodeRef[]) => [
  ...schemaLayers(graph, roots, "alternatives"),
];

const explicitJson = Symbol("json");
const jsonTypes = new Set(["string", "number", "boolean", "object", "array"]);

function fieldType(entries: Layer[], json = false) {
  let type: string | typeof explicitJson | undefined;
  let nullable = false;

  for (const { node, schema } of entries) {
    for (const member of inferredType(schema)) {
      if (member === "null") {
        nullable = true;
        continue;
      }

      const typeName = member === "integer" ? "number" : member;
      const next = json && jsonTypes.has(typeName) ? explicitJson : typeName;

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

const binaryString = (graph: Graph, parts: Layer[]) =>
  graph.dialect !== "3.1" &&
  parts.some(({ schema }) => schema["format"] === "binary");

function partType(
  graph: Graph,
  items: Layer[],
  options: ReturnType<typeof multipartEncoding>
) {
  const contentType = options?.contentType;

  const json =
    contentType !== undefined &&
    isJsonMediaType(contentType) &&
    !binaryString(graph, items);

  return fieldType(items, json);
}

function representation(
  graph: Graph,
  parts: Layer[],
  type: ReturnType<typeof fieldType>,
  source: NodeRef
): Part["kind"] {
  switch (type) {
    case "number":
    case "boolean": {
      return type;
    }

    case explicitJson: {
      if (parts.some(({ schema }) => inferredType(schema).includes("string"))) {
        checkTransfer(graph, parts);
      }

      return "json";
    }

    case "object":
    case "array":
    case "null": {
      return "json";
    }

    case "string": {
      checkTransfer(graph, parts);

      return binaryString(graph, parts) ? "binary" : "string";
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
    if (!inferredType(schema).includes("array")) {
      return [];
    }

    if (schema["prefixItems"] !== undefined) {
      invalid(node, "Multipart arrays need a single item schema.");
    }

    return [graph.child(node, "items")];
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

// JSON Schema Core §10.3.2.3 excludes local declarations only. §11.3
// also excludes keys evaluated by references and allOf at this location.
function fallback(graph: Graph, layer: Layer) {
  const { node, schema } = layer;

  if (schema["additionalProperties"] !== undefined) {
    return isRecord(schema["additionalProperties"])
      ? { child: graph.child(node, "additionalProperties"), scope: [layer] }
      : null;
  }

  if (graph.dialect !== "3.1" || !isRecord(schema["unevaluatedProperties"])) {
    return null;
  }

  const scope = [...schemaLayers(graph, node, "allOf")];

  // A nested catch-all evaluates every remaining key, even if it is true.
  if (
    scope.some(
      ({ node: other, schema: value }) =>
        other.id !== node.id &&
        (value["additionalProperties"] !== undefined ||
          value["unevaluatedProperties"] !== undefined)
    )
  ) {
    return null;
  }

  return { child: graph.child(node, "unevaluatedProperties"), scope };
}

function dynamicFields(
  graph: Graph,
  declarations: Layer[],
  properties: Map<string, NodeRef[]>,
  field: (nodes: NodeRef[]) => Part
) {
  const patterns = (node: NodeRef) =>
    graph.dialect === "3.1"
      ? propertyPatterns(graph, node).flatMap(({ pattern, child }) =>
          pattern ? [{ pattern: pattern.source, child }] : []
        )
      : [];

  const additional: NodeRef[] = [];

  type Selector = Parameters<typeof matchesPart>[0];

  const rules: (Part & Selector)[] = [];

  function add(child: NodeRef, selector: Selector, names?: Set<string>) {
    // Fixed names can be resolved before applying their Encoding Objects.
    for (const [name, roots] of properties) {
      if (names?.has(name) !== true && matchesPart(selector, name)) {
        roots.push(child);
      }
    }

    if ("except" in selector && !selector.except.length) {
      additional.push(child);
    } else {
      rules.push({ ...selector, ...field([child]) });
    }
  }

  for (const layer of declarations) {
    const local = patterns(layer.node);

    for (const { pattern, child } of local) {
      if (isRecord(child.value)) {
        add(child, { pattern });
      }
    }

    const extra = fallback(graph, layer);

    if (extra) {
      const names = new Set(
        extra.scope.flatMap(({ node }) =>
          Object.keys(fields(graph.child(node, "properties")))
        )
      );

      const except = extra.scope.flatMap(({ node }) =>
        (node.id === layer.node.id ? local : patterns(node)).map(
          ({ pattern }) => pattern
        )
      );

      add(extra.child, { except }, names);
    }
  }

  return {
    ...(additional.length && { additional: field(additional) }),
    ...(rules.length && { rules }),
  };
}

export function multipartModels({ graph, operations }: ApiModel) {
  const plans = new Map<Media, MultipartPlan>();
  const binary = new Set<string>();
  const projected = new Set<string>();
  let usesMultipartParser = false;

  // A dictionary validator projects the same schema for every matching
  // key. It cannot demand a Blob where a named field needs another type.
  function requireTyped(nodes: NodeRef[]) {
    const conflict = nodes.find((node) => binary.has(node.id));

    if (conflict) {
      invalid(
        conflict,
        "A raw multipart dictionary also matches a typed field."
      );
    }
  }

  function plan(media: Media, root: NodeRef, request: boolean) {
    const form = layers(graph, [root]);
    const properties = new Map<string, NodeRef[]>();
    const { encoding } = media;

    if (fieldType(form) !== "object") {
      invalid(root, "A multipart form needs an object schema.");
    }

    const declarations =
      request && graph.dialect === "3.1"
        ? [...schemaLayers(graph, root, "declarations")]
        : form;

    for (const { node } of declarations) {
      const names = fields(graph.child(node, "properties"));

      for (const name of Object.keys(names)) {
        const nodes = properties.get(name) ?? [];
        nodes.push(graph.child(node, "properties", name));
        properties.set(name, nodes);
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
      const arrays = arrayItems(graph, fieldsOfValue);
      const repeated = arrays.length > 0;

      // All branches must agree on repetition before choosing a part encoding.
      if (repeated) {
        fieldType(fieldsOfValue);
        requireTyped(roots);
      }

      const values = repeated ? arrays : roots;
      const items = repeated ? layers(graph, values) : fieldsOfValue;
      const options = multipartEncoding(graph, entry);
      const type = partType(graph, items, options);
      const source = items[0]?.node ?? root;
      const kind = representation(graph, items, type, source);
      const part: Part = { kind, ...(repeated && { repeated }) };

      if (kind !== "binary") {
        requireTyped(values);
      } else if (graph.dialect === "3.1") {
        for (const { node } of [...declarations, ...fieldsOfValue, ...items]) {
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

      const result = encoded(options, part);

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

    // A conditional declaration may name an Encoding Object, but its
    // catch-all cannot be used for an unrelated submission.
    const dynamic = dynamicFields(graph, form, properties, field);

    const declared = [...properties].map(
      ([name, roots]) =>
        [name, field(roots, encoding && graph.child(encoding, name))] as const
    );

    plans.set(media, { fields: Object.fromEntries(declared), ...dynamic });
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
