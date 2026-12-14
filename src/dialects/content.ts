import { isNumber, isString, list, strings } from "../input/values.ts";
import { GenerationError } from "../ir.ts";
import type {
  Graph,
  Media,
  NodeRef,
  Operation,
  Raw,
  Report,
  ResponseInfo,
} from "../ir.ts";
import {
  isBinaryMediaType,
  isJsonMediaType,
  mediaType,
} from "../runtime/fetch.ts";
import { formEncodings } from "./encoding.ts";
import { fields, isResponseKey, schemaLayers } from "./positions.ts";
import { schemaPredicate } from "./predicate.ts";
import type { Predicate } from "./predicate.ts";

export const description = ({ description: text }: Raw) =>
  isString(text) ? { description: text } : {};

export const follow = (graph: Graph, entry: NodeRef, section: string) => {
  let node = entry;
  let data = fields(node);
  let local: Raw | undefined;

  while (isString(data["$ref"])) {
    if (graph.dialect === "3.1" && isString(data["description"])) {
      local ??= data;
    }

    node = graph.resolve(node, data["$ref"], section);
    data = fields(node);
  }

  return { node, ...description(local ?? data) };
};

export const mediaTypes = (
  graph: Graph,
  operation: NodeRef,
  key: "consumes" | "produces",
  fallback: string
) => {
  const choices = strings(fields(operation)[key] ?? fields(graph.root)[key]);

  return choices.length > 0 ? choices : [fallback];
};

const hasBinaryFormat = (schema: Raw) =>
  schema["type"] === "file" ||
  schema["format"] === "binary" ||
  schema["format"] === "file";

const jsonKeywords = [
  "properties",
  "patternProperties",
  "unevaluatedProperties",
  "additionalProperties",
  "dependentSchemas",
  "propertyNames",
  "required",
  "minProperties",
  "maxProperties",
  "items",
  "prefixItems",
  "minItems",
  "maxItems",
  "minimum",
  "maximum",
  "multipleOf",
];

const declaresJson = (schema: Raw) => {
  const { type, const: value } = schema;
  const types = isString(type) ? [type] : strings(type);

  if (types.length) {
    return types.some((name) => name !== "string");
  }

  if (
    isNumber(schema["exclusiveMinimum"]) ||
    isNumber(schema["exclusiveMaximum"])
  ) {
    return true;
  }

  return (
    (value !== undefined && !isString(value)) ||
    list(schema["enum"]).some((member) => !isString(member)) ||
    jsonKeywords.some((key) => schema[key] !== undefined)
  );
};

function matchesSchema(
  graph: Graph,
  schema: NodeRef,
  matches: (keywords: Raw, node: NodeRef) => boolean
) {
  const queue = [schema];
  const seen = new Set<string>();

  for (const node of queue) {
    if (seen.has(node.id)) {
      continue;
    }

    seen.add(node.id);
    const data = fields(node);
    const ref = data["$ref"];

    if (isString(ref)) {
      queue.push(graph.resolve(node, ref));
    }

    const keywords = graph.dialect === "3.1" || !isString(ref) ? data : {};

    if (matches(keywords, node)) {
      return true;
    }

    for (const key of ["allOf", "anyOf", "oneOf"]) {
      for (const index of list(keywords[key]).keys()) {
        queue.push(graph.child(node, key, index));
      }
    }
  }

  return false;
}

export const isOpaqueBinary = (graph: Graph, schema: NodeRef) =>
  !matchesSchema(
    graph,
    schema,
    (data, node) =>
      node.value === false ||
      hasBinaryFormat(data) ||
      data["not"] !== undefined ||
      list(data["oneOf"]).length > 1
  );

export const media = (graph: Graph, type: string, schema: NodeRef): Media => {
  if (graph.dialect !== "3.1" && isBinaryMediaType(type)) {
    return { type, schema, binary: true };
  }

  if (schema.value === undefined) {
    return { type };
  }

  const binary =
    graph.dialect === "3.1"
      ? !isJsonMediaType(type) && matchesSchema(graph, schema, hasBinaryFormat)
      : hasBinaryFormat(fields(follow(graph, schema, "schemas").node));

  return { type, schema, ...(binary && { binary }) };
};

const assertionKeywords = [
  ...jsonKeywords,
  "type",
  "enum",
  "const",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minLength",
  "maxLength",
  "pattern",
  "dependentRequired",
  "uniqueItems",
  "contains",
  "unevaluatedItems",
  "$dynamicRef",
];

function eventCondition(
  graph: Graph,
  root: NodeRef,
  results: Map<string, boolean | null>
) {
  const pending: { node: NodeRef; check?: Predicate<undefined> }[] = [
    { node: root },
  ];

  for (let frame = pending.pop(); frame; frame = pending.pop()) {
    const { node, check } = frame;

    if (results.has(node.id)) {
      if (check) {
        results.set(node.id, check(undefined));
      }

      continue;
    }

    // Back edges see an undecided result until all children have been evaluated.
    results.set(node.id, null);
    pending.push(frame);
    frame.check = schemaPredicate(
      graph,
      node,
      (schema) => () =>
        assertionKeywords.some((key) => schema[key] !== undefined)
          ? null
          : true,
      (child) => {
        pending.push({ node: child });

        return () => results.get(child.id) ?? null;
      }
    );
  }

  return results.get(root.id) ?? null;
}

function* eventBranches(
  graph: Graph,
  node: NodeRef,
  schema: Raw,
  conditions: Map<string, boolean | null>
) {
  for (const key of ["anyOf", "oneOf"]) {
    for (const index of list(schema[key]).keys()) {
      yield graph.child(node, key, index);
    }
  }

  if (schema["if"] === undefined) {
    return;
  }

  const condition = eventCondition(graph, graph.child(node, "if"), conditions);

  if (condition !== false && schema["then"] !== undefined) {
    yield graph.child(node, "then");
  }

  if (condition !== true && schema["else"] !== undefined) {
    yield graph.child(node, "else");
  }
}

function jsonEvents(graph: Graph, root: NodeRef) {
  if (graph.dialect !== "3.1") {
    return matchesSchema(graph, root, declaresJson);
  }

  const conditions = new Map<string, boolean | null>();
  const queue = new Map([[root.id, root]]);

  for (const entry of queue.values()) {
    const layers = [...schemaLayers(graph, entry, "allOf")];

    if (
      layers.some(
        ({ schema }) => schema["type"] !== undefined && !declaresJson(schema)
      )
    ) {
      continue;
    }

    for (const { node, schema } of layers) {
      if (declaresJson(schema)) {
        return true;
      }

      for (const branch of eventBranches(graph, node, schema, conditions)) {
        queue.set(branch.id, branch);
      }
    }
  }

  return false;
}

const responseMedia = (graph: Graph, item: Media): Media => {
  if (mediaType(item.type) !== "text/event-stream") {
    return isBinaryMediaType(item.type) ? { ...item, binary: true } : item;
  }

  const { type, schema } = item;

  if (!schema || item.binary === true) {
    return { type, events: "text" };
  }

  if (schema.value !== false && !Object.keys(fields(schema)).length) {
    return { type, events: "text" };
  }

  return {
    type,
    schema,
    events: jsonEvents(graph, schema) ? "json" : "text",
  };
};

const contentOf = (graph: Graph, node: NodeRef, request = false) => {
  const content = graph.child(node, "content");

  return Object.keys(fields(content)).map((type) => {
    const entry = graph.child(content, type);
    const schema = graph.child(entry, "schema");

    if (request && mediaType(type) === "multipart/form-data") {
      if (schema.value === undefined) {
        throw new GenerationError(
          "INPUT_MULTIPART",
          "A multipart request needs an object schema.",
          entry.location
        );
      }

      return { type, schema, encoding: graph.child(entry, "encoding") };
    }

    const item = media(graph, type, schema);

    if (
      request &&
      mediaType(type) === "application/x-www-form-urlencoded" &&
      fields(entry)["encoding"] !== undefined
    ) {
      item.urlEncoded = formEncodings(graph, graph.child(entry, "encoding"));
    }

    return item;
  });
};

export const requestBody = (
  graph: Graph,
  operation: NodeRef
): Operation["body"] => {
  const request = graph.child(operation, "requestBody");

  if (request.value === undefined) {
    return undefined;
  }

  const { node, ...docs } = follow(graph, request, "requestBodies");
  const content = contentOf(graph, node, true);

  if (!content.length) {
    throw new GenerationError(
      "INPUT_BODY",
      "A request body needs at least one media type.",
      node.location
    );
  }

  return {
    required: fields(node)["required"] === true,
    content,
    ...docs,
  };
};

const swaggerResponse = (graph: Graph, operation: NodeRef, node: NodeRef) => {
  const schema = graph.child(node, "schema");

  if (schema.value === undefined) {
    return [];
  }

  const data = fields(follow(graph, schema, "schemas").node);

  const fallback = hasBinaryFormat(data)
    ? "application/octet-stream"
    : "application/json";

  return mediaTypes(graph, operation, "produces", fallback).map((type) =>
    media(graph, type, schema)
  );
};

const responseContent = (
  graph: Graph,
  operation: NodeRef,
  node: NodeRef,
  report: Report
) => {
  const { schema, content } = fields(node);

  if (
    schema !== undefined &&
    (content !== undefined || graph.dialect !== "2.0")
  ) {
    throw new GenerationError(
      "INPUT_MIXED",
      "A Swagger response schema conflicts with the OpenAPI response definition.",
      node.location
    );
  }

  if (graph.dialect === "2.0") {
    if (content === undefined) {
      return swaggerResponse(graph, operation, node);
    }

    report({
      code: "INPUT_LEGACY",
      severity: "warning",
      message: "Using OpenAPI response content in a Swagger document.",
      source: node.location,
    });
  }

  return contentOf(graph, node);
};

export const responses = (
  graph: Graph,
  operation: NodeRef,
  report: Report
): ResponseInfo[] => {
  const group = graph.child(operation, "responses");

  const result: ResponseInfo[] = [];

  for (const status of Object.keys(fields(group))) {
    if (status.startsWith("x-")) {
      continue;
    }

    const entry = graph.child(group, status);

    if (!isResponseKey(status)) {
      throw new GenerationError(
        "INPUT_STATUS",
        "Expected an HTTP status, status range or default.",
        entry.location
      );
    }

    const { node, ...docs } = follow(graph, entry, "responses");
    const links = Object.keys(fields(graph.child(node, "links")));

    result.push({
      status,
      ...docs,
      content: responseContent(graph, operation, node, report).map((item) =>
        responseMedia(graph, item)
      ),
      ...(links.length && { links }),
    });
  }

  return result;
};
