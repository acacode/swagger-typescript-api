import { MIMEType } from "node:util";

import * as z from "zod";

import { encodingFields } from "../assets.ts" with { type: "macro" };
import { isBoolean, isRecord, isString } from "../input/values.ts";
import { GenerationError } from "../ir.ts";
import type { Graph, NodeRef } from "../ir.ts";
import { isJsonMediaType, mediaType } from "../runtime/fetch.ts";
import type { MultipartPlan } from "../runtime/fetch.ts";
import { fields } from "./positions.ts";

export type Part = MultipartPlan["fields"][string];

const definition = encodingFields();
const encoding = z.fromJSONSchema(definition);

export function invalidMultipart(node: NodeRef, message: string): never {
  throw new GenerationError("INPUT_MULTIPART", message, node.location);
}

function checkedEncoding(graph: Graph, node: NodeRef) {
  const result = encoding.safeParse(node.value);

  if (!result.success) {
    const key = result.error.issues[0]?.path[0];
    invalidMultipart(
      isString(key) ? graph.child(node, key) : node,
      "Invalid multipart Encoding Object."
    );
  }

  const data = fields(node);

  for (const key of Object.keys(data)) {
    if (!key.startsWith("x-") && !Object.hasOwn(definition.properties, key)) {
      invalidMultipart(
        graph.child(node, key),
        "Unknown multipart encoding field."
      );
    }
  }

  return data;
}

function contentTypes(node: NodeRef, value: string) {
  return value.split(",").map((part) => {
    if (/[^\u0020-\u007E]/u.test(part)) {
      invalidMultipart(node, "Invalid multipart content type.");
    }

    let mime: MIMEType;

    try {
      mime = new MIMEType(part.trim());
    } catch {
      return invalidMultipart(node, "Invalid multipart content type.");
    }

    const wildcard = mime.type === "*" && mime.subtype !== "*";

    if (
      wildcard ||
      [mime.type, mime.subtype].some(
        (token) => token !== "*" && token.includes("*")
      )
    ) {
      invalidMultipart(node, "Expected a media type or a media range.");
    }

    return mime.toString();
  });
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
    checkedEncoding(graph, node);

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
