import { isNumber, isString, list, strings } from "../input/values.ts";
import { GenerationError } from "../ir.ts";
import type {
  Direction,
  Graph,
  InputMedia,
  Media,
  NodeRef,
  Operation,
  OutputMedia,
  Raw,
  Report,
  ResponseInfo,
} from "../ir.ts";
import {
  binaryRange,
  isBinaryMediaType,
  isJsonMediaType,
  mediaType,
  multipart,
} from "../runtime/media.ts";
import { encodingMode, formEncodings } from "./encoding.ts";
import { fields, isResponseKey, schemaLayers } from "./positions.ts";
import {
  conditionalBranches,
  jsonKeywords,
  possibleType,
} from "./predicate.ts";

export const description = ({ description: text }: Raw) =>
  isString(text) ? { description: text } : {};

export const follow = (graph: Graph, entry: NodeRef, section: string) => {
  let node = entry;
  let local: Raw | undefined;
  let summary: string | undefined;

  const response =
    section === "responses" &&
    graph.dialect.fields.response.includes("summary");

  for (;;) {
    const data = fields(node);

    if (response && isString(data["summary"])) {
      summary ??= data["summary"];
    }

    if (!isString(data["$ref"])) {
      return {
        node,
        ...description(local ?? data),
        ...(summary !== undefined && { summary }),
      };
    }

    if (graph.dialect.referenceDescriptions && isString(data["description"])) {
      local ??= data;
    }

    node = graph.resolve(node, data["$ref"], section);
  }
};

export function mediaEntry(
  graph: Graph,
  entry: NodeRef,
  usage: "body" | "parameter"
) {
  if (!graph.dialect.sections.includes("mediaTypes")) {
    return entry;
  }

  const { node } = follow(graph, entry, "mediaTypes");

  if (usage === "parameter" && fields(node)["itemSchema"] !== undefined) {
    throw new GenerationError(
      "INPUT_ITEM_SCHEMA",
      "The client supports itemSchema only in request and response bodies.",
      graph.child(node, "itemSchema").location
    );
  }

  return node;
}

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

    const keywords = graph.dialect.jsonSchema2020 || !isString(ref) ? data : {};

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

// OAS 3.1 §4.4.2 omits type and contentEncoding for raw binary data.
// A type tested by not or if does not declare the representation.
function rawFile(graph: Graph, root: NodeRef, direction: Direction) {
  let constrained = false;

  for (const { schema } of schemaLayers(graph, root, "declarations")) {
    const explicit = ["type", "contentEncoding", "enum", "const"].some(
      (key) => schema[key] !== undefined
    );

    if (explicit) {
      return false;
    }

    const conditional =
      schema["if"] !== undefined &&
      (schema["then"] !== undefined || schema["else"] !== undefined);

    constrained ||=
      isNumber(schema["maxLength"]) ||
      schema["not"] !== undefined ||
      conditional;
  }

  // Uploads need a Blob check even without a size limit. Downloads
  // already arrive as Blobs and can stay opaque unless constrained.
  return direction === "input" || constrained;
}

const binaryEncoding = ({ schema }: { schema: Raw }) =>
  schema["contentEncoding"] === "binary";

export const binaryTextConstraints = [
  "enum",
  "const",
  "pattern",
  "minLength",
] as const;

export function binaryUpload(graph: Graph, root: NodeRef) {
  if (!schemaLayers(graph, root, "declarations").some(binaryEncoding)) {
    if (matchesSchema(graph, root, hasBinaryFormat)) {
      return "binary";
    }

    return rawFile(graph, root, "input") ? "mixed" : "json";
  }

  const required = schemaLayers(graph, root, "unconditional").some(
    binaryEncoding
  );

  if (required && !possibleType(graph, root, "string")) {
    return "json";
  }

  const scope = required ? "predicates" : "unconditional";

  for (const { node, schema } of schemaLayers(graph, root, scope)) {
    const key = binaryTextConstraints.find(
      (name) => schema[name] !== undefined
    );

    if (key && possibleType(graph, node, "string")) {
      throw new GenerationError(
        "INPUT_SCHEMA",
        `A binary upload cannot enforce ${key}. Remove the text constraint or send a JSON string.`,
        graph.child(node, key).location
      );
    }
  }

  return required ? "binary" : "mixed";
}

export function binaryProjection(
  graph: Graph,
  root: NodeRef,
  direction: Direction
) {
  if (graph.dialect.jsonSchema2020) {
    if (rawFile(graph, root, direction)) {
      return "raw";
    }

    // A binary response is opaque even if its schema describes a JSON
    // value. An explicitly typed upload must still satisfy that schema.
    if (direction === "input") {
      return binaryUpload(graph, root);
    }
  }

  const checked = matchesSchema(
    graph,
    root,
    (data, node) =>
      node.value === false ||
      hasBinaryFormat(data) ||
      data["not"] !== undefined ||
      list(data["oneOf"]).length > 1
  );

  return checked ? "binary" : "opaque";
}

// OAS 3.1, Considerations for File Uploads. Format cannot select an
// encoding. Keep the explicit Blob representation for images (including
// SVG) and ranges that can carry files, without overriding JSON or text.
function supportsFileHint(type: string) {
  const mime = mediaType(type);

  if (mime.endsWith("/*")) {
    return !mime.startsWith("text/");
  }

  return mime.startsWith("image/") && !isJsonMediaType(mime);
}

function* schemaBranches(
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

  yield* conditionalBranches(graph, node, schema, conditions);
}

function hasNonStringSchema(graph: Graph, root: NodeRef) {
  if (!graph.dialect.jsonSchema2020) {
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

      for (const branch of schemaBranches(graph, node, schema, conditions)) {
        queue.set(branch.id, branch);
      }
    }
  }

  return false;
}

type SharedMedia = Exclude<InputMedia, { kind: "urlEncodedRequest" }>;

export const media = (
  graph: Graph,
  type: string,
  schema: NodeRef
): SharedMedia => {
  if (isBinaryMediaType(type)) {
    return { type, schema, kind: "binary" };
  }

  if (schema.value === undefined) {
    return { type, kind: "value" };
  }

  const mime = mediaType(type);

  if (mime === multipart) {
    return { type, schema, kind: "multipart" };
  }

  const binary = graph.dialect.jsonSchema2020
    ? supportsFileHint(type) && matchesSchema(graph, schema, hasBinaryFormat)
    : hasBinaryFormat(fields(follow(graph, schema, "schemas").node));

  if (binary) {
    return { type, schema, kind: "binary" };
  }

  if (
    (/^(?:application|text)\/(?:x-)?yaml$/u.test(mime) ||
      mime.endsWith("+yaml")) &&
    hasNonStringSchema(graph, schema)
  ) {
    return { type, schema, kind: "yaml" };
  }

  return { type, schema, kind: "value" };
};

const responseMedia = (graph: Graph, item: OutputMedia): OutputMedia => {
  if (item.kind === "value" && item.schema && binaryRange(item.type)) {
    return {
      ...item,
      binaryVariant: { kind: "binary", type: item.type, schema: item.schema },
    };
  }

  if (
    item.kind === "sequence" ||
    mediaType(item.type) !== "text/event-stream"
  ) {
    return item;
  }

  const { type, schema } = item;

  if (!schema || item.kind === "binary") {
    return { type, kind: "events", events: "text" };
  }

  if (schema.value !== false && !Object.keys(fields(schema)).length) {
    return { type, kind: "events", events: "text" };
  }

  return {
    type,
    kind: "events",
    schema,
    events: hasNonStringSchema(graph, schema) ? "json" : "text",
  };
};

const sequenceFormats = new Map<string, Media["sequence"]>([
  ["text/event-stream", "sse"],
  ["application/x-ndjson", "ndjson"],
  ["application/ndjson", "ndjson"],
  ["application/jsonl", "jsonl"],
  ["application/json-seq", "json-seq"],
]);

function sequenceFields(graph: Graph, entry: NodeRef, mime: string) {
  if (
    !graph.dialect.positions.mediaTypes.some(([key]) => key === "itemSchema")
  ) {
    return null;
  }

  const sequence = mime.endsWith("+json-seq")
    ? "json-seq"
    : sequenceFormats.get(mime);

  const itemSchema = graph.child(entry, "itemSchema");

  if (itemSchema.value !== undefined && !sequence) {
    throw new GenerationError(
      "INPUT_ITEM_SCHEMA",
      `Cannot apply itemSchema to ${mime}. Choose a supported sequential media type.`,
      itemSchema.location
    );
  }

  if (!sequence) {
    return null;
  }

  return {
    sequence,
    ...(itemSchema.value !== undefined && { itemSchema }),
  };
}

function multipartContent(
  graph: Graph,
  entry: NodeRef,
  type: string,
  request: boolean
): SharedMedia {
  const schema = graph.child(entry, "schema");
  const itemSchema = graph.child(entry, "itemSchema");
  const explicit = encodingMode(graph, entry);

  if (
    schema.value === undefined &&
    itemSchema.value === undefined &&
    mediaType(type) === multipart
  ) {
    if (request || explicit) {
      throw new GenerationError(
        "INPUT_MULTIPART",
        "Declare a schema or itemSchema for multipart form data.",
        (explicit ?? entry).location
      );
    }

    return { type, kind: "value" };
  }

  return {
    type,
    kind: "multipart",
    ...(itemSchema.value !== undefined && { itemSchema }),
    entry,
    encoding: graph.child(entry, "encoding"),
    ...(schema.value !== undefined && { schema }),
  };
}

function contentOf<T extends Media>(
  graph: Graph,
  node: NodeRef,
  read: (entry: NodeRef, type: string) => T
) {
  const content = graph.child(node, "content");

  return Object.keys(fields(content)).map((type) =>
    read(mediaEntry(graph, graph.child(content, type), "body"), type)
  );
}

function bodyMedia(
  graph: Graph,
  entry: NodeRef,
  type: string,
  direction: Direction
): SharedMedia {
  const schema = graph.child(entry, "schema");
  const mime = mediaType(type);

  if (
    graph.dialect.positions.mediaTypes.some(
      ([key]) => key === "itemEncoding"
    ) &&
    mime.startsWith("multipart/")
  ) {
    return multipartContent(graph, entry, type, direction === "input");
  }

  const stream = sequenceFields(graph, entry, mime);

  if (stream) {
    return {
      type,
      kind: "sequence",
      ...stream,
      ...(schema.value !== undefined && { schema }),
    };
  }

  if (direction === "input" && mime === multipart) {
    if (schema.value === undefined) {
      throw new GenerationError(
        "INPUT_MULTIPART",
        "A multipart request needs an object schema.",
        entry.location
      );
    }

    return {
      type,
      kind: "multipart",
      schema,
      encoding: graph.child(entry, "encoding"),
    };
  }

  return media(graph, type, schema);
}

export const requestBody = (
  graph: Graph,
  operation: NodeRef
): Operation["body"] => {
  const request = graph.child(operation, "requestBody");

  if (request.value === undefined) {
    return undefined;
  }

  const { node, ...docs } = follow(graph, request, "requestBodies");

  const content = contentOf<InputMedia>(graph, node, (entry, type) => {
    const item = bodyMedia(graph, entry, type, "input");

    if (mediaType(type) !== "application/x-www-form-urlencoded") {
      return item;
    }

    const encoding = graph.child(entry, "encoding");

    return encoding.value === undefined
      ? item
      : {
          type,
          kind: "urlEncodedRequest",
          ...(item.schema && { schema: item.schema }),
          urlEncoded: formEncodings(
            graph,
            encoding,
            graph.child(entry, "schema")
          ),
        };
  });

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
    (content !== undefined || !graph.dialect.swagger)
  ) {
    throw new GenerationError(
      "INPUT_MIXED",
      "A Swagger response schema conflicts with the OpenAPI response definition.",
      node.location
    );
  }

  if (graph.dialect.swagger) {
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

  return contentOf<OutputMedia>(graph, node, (entry, type) => {
    const item = bodyMedia(graph, entry, type, "output");

    if (
      !graph.dialect.swagger &&
      item.kind === "value" &&
      item.schema &&
      mediaType(type) === "application/x-www-form-urlencoded"
    ) {
      return {
        type,
        kind: "urlEncodedResponse",
        schema: item.schema,
        encoding: graph.child(entry, "encoding"),
      };
    }

    return item;
  });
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

    if (!isResponseKey(graph, status)) {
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
