import { MIMEType } from "node:util";

import * as z from "zod";

import { encodingFields } from "../assets.ts" with { type: "macro" };
import { isBoolean, isRecord, isString } from "../input/values.ts";
import { GenerationError } from "../ir.ts";
import type { Graph, NodeRef, Raw } from "../ir.ts";
import {
  isJsonMediaType,
  mediaParameters,
  mediaType,
} from "../runtime/fetch.ts";
import type { FormEncodings, MultipartPlan } from "../runtime/fetch.ts";
import { fields } from "./positions.ts";

export type Part = MultipartPlan["fields"][string];

const definition = encodingFields();
const encoding = z.fromJSONSchema(definition);

export function invalidMultipart(node: NodeRef, message: string): never {
  throw new GenerationError("INPUT_MULTIPART", message, node.location);
}

function checkedEncoding(
  graph: Graph,
  node: NodeRef,
  kind: "multipart" | "URL-encoded"
) {
  const result = encoding.safeParse(node.value);
  const code = kind === "multipart" ? "INPUT_MULTIPART" : "INPUT_BODY";

  if (!result.success) {
    const key = result.error.issues[0]?.path[0];
    const source = isString(key) ? graph.child(node, key) : node;
    throw new GenerationError(
      code,
      `Invalid ${kind} Encoding Object.`,
      source.location
    );
  }

  const data = fields(node);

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

export const parameterStyle = ({ style, explode, allowReserved }: Raw) => ({
  ...(isString(style) && { style }),
  ...(isBoolean(explode) && { explode }),
  ...(isBoolean(allowReserved) && { allowReserved }),
});

function isConcreteContentType(value: string) {
  try {
    mediaParameters(value, "request");

    return true;
  } catch {
    return false;
  }
}

export function formEncodings(graph: Graph, node: NodeRef): FormEncodings {
  if (!isRecord(node.value)) {
    throw new GenerationError(
      "INPUT_BODY",
      "Expected a map of form encodings.",
      node.location
    );
  }

  const entries: [string, FormEncodings[string]][] = [];

  for (const name of Object.keys(node.value)) {
    const data = checkedEncoding(graph, graph.child(node, name), "URL-encoded");
    const style = parameterStyle(data);
    const { contentType } = data;

    if (Object.keys(style).length) {
      entries.push([name, style]);
    } else if (isString(contentType)) {
      if (!isConcreteContentType(contentType)) {
        throw new GenerationError(
          "INPUT_BODY",
          "A URL-encoded field needs one concrete content type.",
          graph.child(node, name, "contentType").location
        );
      }

      entries.push([name, isJsonMediaType(contentType) ? "json" : "text"]);
    }
  }

  return Object.fromEntries(entries);
}

function contentTypes(node: NodeRef, value: string) {
  // Blob discards a type containing anything outside printable ASCII.
  if (/[^\u0020-\u007E]/u.test(value)) {
    invalidMultipart(node, "Invalid multipart content type.");
  }

  const choices = [];
  let representable = false;
  let start = 0;

  for (const match of value.matchAll(/"(?:[^"\\]|\\.)*"|,|$/gu)) {
    if (match[0].startsWith('"')) {
      continue;
    }

    const type = value.slice(start, match.index).trim();

    try {
      const parameters = mediaParameters(type, "range");

      // Blob lowercases its whole type. The parser already normalises charset.
      representable ||= [...parameters.values()].every(
        (parameter) => parameter === parameter.toLowerCase()
      );
      choices.push(new MIMEType(type).toString());
    } catch {
      invalidMultipart(node, "Invalid multipart content type.");
    }

    start = match.index + 1;
  }

  if (!representable) {
    invalidMultipart(
      node,
      "Blob would change a case-sensitive content type parameter."
    );
  }

  return choices;
}

function supportsStyle(part: Part, style: string, explode: boolean) {
  const array = part.repeated === true;
  const object = part.kind === "json";

  if (part.kind === "binary" || (array && object)) {
    return false;
  }

  switch (style) {
    case "form": {
      return true;
    }

    case "deepObject": {
      return object && explode;
    }

    case "spaceDelimited":
    case "pipeDelimited": {
      return !explode && (array || object);
    }

    default: {
      return false;
    }
  }
}

function withContentType(
  source: NodeRef,
  part: Part,
  contentType: string
): Part {
  const choices = contentTypes(source, contentType);

  if (part.kind === "binary") {
    return { ...part, contentTypes: choices };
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

  if ((charset ?? "utf-8").toLowerCase() !== "utf-8") {
    invalidMultipart(source, "Multipart text and JSON requests use UTF-8.");
  }

  if (isJsonMediaType(type)) {
    return { ...part, kind: "json", contentTypes: choices };
  }

  if (part.kind === "json" || !type.startsWith("text/")) {
    invalidMultipart(
      source,
      "Use a JSON media type for structured values or a raw binary schema for other formats."
    );
  }

  return { ...part, contentTypes: choices };
}

export function encoded(graph: Graph, node: NodeRef, part: Part): Part {
  if (node.value === undefined) {
    return part;
  }

  const { headers, style, explode, allowReserved, contentType } =
    checkedEncoding(graph, node, "multipart");

  if (isRecord(headers)) {
    for (const name of Object.keys(headers)) {
      if (name.toLowerCase() !== "content-type") {
        invalidMultipart(
          graph.child(node, "headers", name),
          "FormData cannot set custom part headers."
        );
      }
    }
  }

  // OAS 3.0 ignores query styles on multipart. In 3.1 explicit style fields win over contentType.
  if (
    graph.dialect === "3.1" &&
    [style, explode, allowReserved].some((value) => value !== undefined)
  ) {
    const mode = isString(style) ? style : "form";
    const expand = isBoolean(explode) ? explode : mode === "form";

    if (!supportsStyle(part, mode, expand)) {
      invalidMultipart(
        node,
        "This multipart style has no defined representation for the field."
      );
    }

    return { ...part, style: mode, explode: expand };
  }

  if (!isString(contentType)) {
    return part;
  }

  const source = graph.child(node, "contentType");

  return withContentType(source, part, contentType);
}
