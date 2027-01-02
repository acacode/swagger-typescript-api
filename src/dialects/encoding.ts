import { MIMEType } from "node:util";

import * as z from "zod";

import { isBoolean, isRecord, isString, strings } from "../input/values.ts";
import { GenerationError } from "../ir.ts";
import type { Graph, JsonValue, NodeRef, Raw } from "../ir.ts";
import {
  isJsonMediaType,
  isTextPart,
  mediaParameters,
  mediaType,
} from "../runtime/media.ts";
import type { FormEncodings, MultipartDescriptor } from "../runtime/types.ts";
import {
  arrayPositions,
  encodingDefinitions,
  fields,
  schemaLayers,
} from "./positions.ts";
import type { Dialect, Position } from "./positions.ts";
import { evaluateSchema } from "./predicate.ts";

export type Part = MultipartDescriptor["fields"][string];

const validators = new Map<Dialect["encoding"], z.ZodType>(
  encodingDefinitions.map((schema) => [schema, z.fromJSONSchema(schema)])
);

export function invalidMultipart(node: NodeRef, message: string): never {
  throw new GenerationError("INPUT_MULTIPART", message, node.location);
}

function checkedEncoding(
  graph: Graph,
  node: NodeRef,
  kind: "multipart" | "URL-encoded" | "media",
  value = node.value
) {
  if (
    kind !== "media" &&
    graph.dialect.positions.mediaTypes.some(
      ([, target]) => target === "encoding"
    )
  ) {
    return fields(node);
  }

  const definition = graph.dialect.encoding;
  const encoding = validators.get(definition);

  if (!encoding) {
    throw new Error("Missing Encoding Object rules.");
  }

  const result = encoding.safeParse(value);
  const code = kind === "URL-encoded" ? "INPUT_BODY" : "INPUT_MULTIPART";

  if (!result.success) {
    const key = result.error.issues[0]?.path[0];
    const source = isString(key) ? graph.child(node, key) : node;
    throw new GenerationError(
      code,
      kind === "media"
        ? "Invalid encoding declaration."
        : `Invalid ${kind} Encoding Object.`,
      source.location
    );
  }

  const data = isRecord(value) ? value : {};

  for (const key of Object.keys(data)) {
    if (!key.startsWith("x-") && !Object.hasOwn(definition.properties, key)) {
      throw new GenerationError(
        code,
        `Unknown ${kind} encoding field.`,
        graph.child(node, key).location
      );
    }
  }

  return data;
}

function encodingSettings(graph: Graph, node: NodeRef) {
  const data = fields(node);

  return graph.dialect.positions.mediaTypes.flatMap(([key, target]) => {
    const value = data[key];

    return target === "encoding" && value !== undefined
      ? [[key, value] as const]
      : [];
  });
}

// The declaration rules apply even when the media type ignores encoding settings.
export function checkMediaDeclaration(graph: Graph, { kind, node }: Position) {
  if (kind !== "mediaTypes" && kind !== "encoding") {
    return;
  }

  let { value } = node;

  if (kind === "mediaTypes") {
    if (!isRecord(value)) {
      throw new GenerationError(
        "INPUT_MEDIA",
        "Expected a Media Type Object or a Reference Object.",
        node.location
      );
    }

    if (Object.hasOwn(value, "$ref")) {
      return;
    }

    const settings = encodingSettings(graph, node);

    if (!settings.length) {
      return;
    }

    value = Object.fromEntries(settings);
  }

  const { encoding, prefixEncoding, itemEncoding } = checkedEncoding(
    graph,
    node,
    "media",
    value
  );

  if (
    encoding !== undefined &&
    (prefixEncoding !== undefined || itemEncoding !== undefined)
  ) {
    invalidMultipart(
      graph.child(
        node,
        prefixEncoding === undefined ? "itemEncoding" : "prefixEncoding"
      ),
      "Use either named or positional encodings."
    );
  }
}

export const parameterStyle = ({ style, explode, allowReserved }: Raw) => ({
  ...(isString(style) && { style }),
  ...(isBoolean(explode) && { explode }),
  ...(isBoolean(allowReserved) && { allowReserved }),
});

export function concreteParameters(
  source: NodeRef,
  value: string,
  kind: "parameter" | "URL-encoded field"
) {
  try {
    return mediaParameters(value, "request");
  } catch {
    throw new GenerationError(
      kind === "parameter" ? "INPUT_PARAMETER" : "INPUT_BODY",
      kind === "parameter"
        ? "A parameter needs one concrete content type."
        : "Each URL-encoded field choice must be a concrete content type.",
      source.location
    );
  }
}

function definedStyle(style: string, explode: boolean, type?: string) {
  if (style === "deepObject") {
    return explode && (type === undefined || type === "object");
  }

  if (style === "spaceDelimited" || style === "pipeDelimited") {
    return (
      !explode && (type === undefined || type === "array" || type === "object")
    );
  }

  return style === "form";
}

export function supportsQueryStyle(
  graph: Graph,
  schema: NodeRef,
  {
    style = "form",
    explode: declared = style === "form",
  }: ReturnType<typeof parameterStyle>,
  property?: string
) {
  if (style === "form") {
    return true;
  }

  const explode = graph.dialect.ignoreExplode === style || declared;

  if (!definedStyle(style, explode)) {
    return false;
  }

  const byItem = property !== undefined && graph.dialect.form.byItem;

  function literal(value: JsonValue, position: "parameter" | "field" | "item") {
    if (!Array.isArray(value) && !isRecord(value)) {
      return false;
    }

    if (
      !definedStyle(style, explode, Array.isArray(value) ? "array" : "object")
    ) {
      return false;
    }

    if (position === "parameter") {
      return true;
    }

    const members = Object.values(value);

    // Empty fields can be omitted. Dropping one item would shorten its array.
    if (position === "item" && members.length === 0) {
      return false;
    }

    return members.every(
      (item) => item !== null && !Array.isArray(item) && !isRecord(item)
    );
  }

  function checkLiterals(
    { const: value, enum: values }: Raw,
    accepts: (value: JsonValue) => boolean
  ) {
    if (
      graph.dialect.jsonSchema2020 &&
      value !== undefined &&
      !accepts(value)
    ) {
      return false;
    }

    if (Array.isArray(values) && !values.some(accepts)) {
      return false;
    }

    // A compatible type alone cannot prove a match, especially inside oneOf.
    return null;
  }

  function check(declaration: Raw) {
    const { type } = declaration;
    const types = isString(type) ? [type] : strings(type);

    if (
      types.length &&
      types.every((name) => !definedStyle(style, explode, name))
    ) {
      return false;
    }

    return checkLiterals(declaration, (value) =>
      literal(value, byItem ? "item" : "parameter")
    );
  }

  if (property === undefined) {
    return evaluateSchema(graph, schema, check) !== false;
  }

  const itemChecks = new Map<string, boolean | null>();

  function checkField(declaration: Raw, target: NodeRef) {
    if (!byItem) {
      return check(declaration);
    }

    const { type, const: value, enum: values } = declaration;
    const types = isString(type) ? [type] : strings(type);
    const permits = (name: string) => !types.length || types.includes(name);
    const object = permits("object");
    const array = style !== "deepObject" && permits("array");

    if (!object && !array) {
      return false;
    }

    const { at, count, min, max } = arrayPositions(graph, target, declaration);

    function fits(length: number) {
      if (!array || length < min || length > max) {
        return false;
      }

      // Every position after the prefix uses the same items schema.
      const slots = Math.min(length, count + 1);

      for (let index = 0; index < slots; index += 1) {
        if (evaluateSchema(graph, at(index), check, itemChecks) === false) {
          return false;
        }
      }

      return true;
    }

    if (value === undefined && !Array.isArray(values)) {
      const shortest = max === 0 ? 0 : Math.max(1, min);

      return object || fits(shortest) ? null : false;
    }

    return checkLiterals(declaration, (candidate) =>
      Array.isArray(candidate)
        ? fits(candidate.length) &&
          candidate.every((item) => literal(item, "item"))
        : object && literal(candidate, "field")
    );
  }

  const result = evaluateSchema(graph, schema, ({ properties }, node) => {
    if (!isRecord(properties) || !Object.hasOwn(properties, property)) {
      return null;
    }

    const field = graph.child(node, "properties", property);

    return evaluateSchema(graph, field, checkField) === false ? false : null;
  });

  return result !== false;
}

function* mediaChoices(value: string) {
  let start = 0;

  for (const match of value.matchAll(/"(?:[^"\\]|\\.)*"|,|$/gu)) {
    if (match[0].startsWith('"')) {
      continue;
    }

    // Only HTTP optional whitespace may surround a list separator.
    yield value
      .slice(start, match.index)
      .replaceAll(/^[ \t]+|(?<![ \t])[ \t]+$/gu, "");
    start = match.index + 1;
  }
}

function formContentType(node: NodeRef, value: string) {
  // URL-encoded fields carry no part header. All choices must use one codec.
  const codecs = new Set<string>();

  for (const type of mediaChoices(value)) {
    const parameters = concreteParameters(node, type, "URL-encoded field");

    if ((parameters.get("charset") ?? "utf-8") !== "utf-8") {
      throw new GenerationError(
        "INPUT_BODY",
        "The client supports only UTF-8 for URL-encoded fields.",
        node.location
      );
    }

    codecs.add(isJsonMediaType(type) ? "json" : "text");
  }

  if (codecs.size > 1) {
    throw new GenerationError(
      "INPUT_BODY",
      "A URL-encoded field cannot mix JSON and non-JSON content types.",
      node.location
    );
  }

  return codecs.has("json") ? "json" : "text";
}

function formCodec(
  graph: Graph,
  schema: NodeRef,
  name: string,
  source: NodeRef
) {
  const data = checkedEncoding(graph, source, "URL-encoded");

  const style = parameterStyle(data);

  if (Object.keys(style).length) {
    if (!supportsQueryStyle(graph, schema, style, name)) {
      throw new GenerationError(
        "INPUT_BODY",
        `The ${style.style} style has no defined representation for this field and explode setting.`,
        source.location
      );
    }

    return style;
  }

  const { contentType } = data;

  return isString(contentType)
    ? formContentType(graph.child(source, "contentType"), contentType)
    : undefined;
}

export function formEncodings(
  graph: Graph,
  node: NodeRef,
  schema: NodeRef
): FormEncodings {
  if (!isRecord(node.value)) {
    throw new GenerationError(
      "INPUT_BODY",
      "Expected a map of form encodings.",
      node.location
    );
  }

  const entries: [string, FormEncodings[string]][] = [];

  const properties = new Set<string>();

  for (const layer of schemaLayers(graph, schema, "declarations")) {
    const names = fields(graph.child(layer.node, "properties"));

    for (const key of Object.keys(names)) {
      properties.add(key);
    }
  }

  for (const name of Object.keys(node.value)) {
    const source = graph.child(node, name);

    if (!properties.has(name)) {
      throw new GenerationError(
        "INPUT_BODY",
        "A URL-encoded field must name a declared property.",
        source.location
      );
    }

    const codec = formCodec(graph, schema, name, source);

    if (codec !== undefined) {
      entries.push([name, graph.dialect.form.byItem ? { item: codec } : codec]);
    }
  }

  return Object.fromEntries(entries);
}

function contentTypes(node: NodeRef, value: string, blob: boolean) {
  // Blob discards a type containing anything outside printable ASCII.
  if (blob && /[^\u0020-\u007E]/u.test(value)) {
    invalidMultipart(node, "Invalid multipart content type.");
  }

  const choices = [];
  let representable = !blob;

  for (const type of mediaChoices(value)) {
    try {
      const parameters = mediaParameters(type, "range");

      // Blob lowercases its whole type. The parser already normalises charset.
      representable ||= parameters
        .values()
        .every((parameter) => parameter === parameter.toLowerCase());
      choices.push(new MIMEType(type).toString());
    } catch {
      invalidMultipart(node, "Invalid multipart content type.");
    }
  }

  if (!representable) {
    invalidMultipart(
      node,
      "Blob would change a case-sensitive content type parameter."
    );
  }

  return choices;
}

function withContentType(
  source: NodeRef,
  part: Part,
  contentType: string,
  response: boolean
): Part {
  const choices = contentTypes(
    source,
    contentType,
    !response || part.kind === "binary"
  );

  if (part.kind === "binary") {
    return { ...part, contentTypes: choices };
  }

  if (part.kind === "multipart") {
    invalidMultipart(
      source,
      `A nested multipart message requires a multipart/* content type. Received ${JSON.stringify(contentType)}.`
    );
  }

  const [type] = choices;

  if (
    type === undefined ||
    choices.length !== 1 ||
    mediaType(type).includes("*")
  ) {
    invalidMultipart(
      source,
      "A non-file field needs one concrete content type."
    );
  }

  const charset = new MIMEType(type).params.get("charset");

  if (!response && (charset ?? "utf-8").toLowerCase() !== "utf-8") {
    invalidMultipart(source, "Multipart text and JSON requests use UTF-8.");
  }

  if (isJsonMediaType(type)) {
    return { ...part, kind: "json", contentTypes: choices };
  }

  if (part.kind === "json" || !isTextPart(type)) {
    invalidMultipart(
      source,
      "Use a JSON media type for structured values or a raw binary schema for other formats."
    );
  }

  return { ...part, contentTypes: choices };
}

function styledPart(
  node: NodeRef,
  part: Part,
  {
    style = "form",
    explode = style === "form",
  }: ReturnType<typeof parameterStyle>,
  byItem: boolean
): Part {
  const item = byItem && part.repeated === true;
  const repeated = !byItem && part.repeated === true;

  if (part.kind === "binary" || (repeated && part.kind === "json")) {
    invalidMultipart(
      node,
      "The client cannot apply a multipart style to binary or repeated structured values."
    );
  }

  const type = part.kind === "json" ? "object" : part.kind;

  if (
    (item && style === "deepObject") ||
    !definedStyle(style, explode, repeated ? "array" : type)
  ) {
    invalidMultipart(
      node,
      "This multipart style has no defined representation for the field."
    );
  }

  return item
    ? { ...part, itemStyle: { style, explode } }
    : { ...part, style, explode };
}

export function encodingMode(graph: Graph, node: NodeRef) {
  const [first] = encodingSettings(graph, node);

  return first && graph.child(node, first[0]);
}

function nestedEncoding(
  graph: Graph,
  node: NodeRef,
  contentType: string,
  request: boolean
) {
  const source = graph.child(node, "contentType");
  const choices = contentTypes(source, contentType, request);
  const [type] = choices;

  if (
    type === undefined ||
    choices.length !== 1 ||
    mediaType(type).includes("*") ||
    mediaParameters(type).has("boundary")
  ) {
    invalidMultipart(
      source,
      "A nested multipart message needs one concrete type without a boundary."
    );
  }

  return { source, contentType: type, nested: node };
}

export function multipartEncoding(
  graph: Graph,
  node: NodeRef,
  { form, request }: { form: boolean; request: boolean }
) {
  if (node.value === undefined) {
    return null;
  }

  const data = checkedEncoding(graph, node, "multipart");

  const { headers, contentType } = data;
  const style = parameterStyle(data);

  const children = encodingMode(graph, node);

  if (form && isRecord(headers)) {
    for (const name of Object.keys(headers)) {
      if (name.toLowerCase() !== "content-type") {
        invalidMultipart(
          graph.child(node, "headers", name),
          "FormData cannot set custom part headers."
        );
      }
    }
  }

  const styled =
    form && graph.dialect.form.multipartStyles && Object.keys(style).length > 0;

  if (
    Object.hasOwn(graph.dialect.encoding.properties, "encoding") &&
    !styled &&
    isString(contentType) &&
    mediaType(contentType).startsWith("multipart/")
  ) {
    return nestedEncoding(graph, node, contentType, request);
  }

  if (children) {
    invalidMultipart(
      children,
      "Nested encodings require a multipart content type."
    );
  }

  // OAS 3.0 ignores query styles on multipart. In 3.1 explicit style fields win over contentType.
  if (styled) {
    return { source: node, style, byItem: graph.dialect.form.byItem };
  }

  if (isString(contentType)) {
    return { source: graph.child(node, "contentType"), contentType };
  }

  return graph.dialect.form.byItem ? { source: node } : null;
}

export function encoded(
  options: ReturnType<typeof multipartEncoding>,
  part: Part,
  response = false
): Part {
  if (!options) {
    return part;
  }

  const { source, contentType } = options;

  if ("style" in options) {
    const byItem = options.byItem === true;

    if (response && byItem && part.kind === "json") {
      invalidMultipart(
        source,
        "Structured multipart styles cannot be decoded unambiguously. Use application/json for each value."
      );
    }

    return styledPart(source, part, options.style, byItem);
  }

  if ("nested" in options) {
    invalidMultipart(
      source,
      "A nested multipart encoding needs a declared part schema."
    );
  }

  return contentType === undefined
    ? part
    : withContentType(source, part, contentType, response);
}
