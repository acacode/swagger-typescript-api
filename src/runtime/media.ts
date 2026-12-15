import type * as z from "zod/mini";

import type {
  DecodedBody,
  MultipartFields,
  MultipartSequence,
  Part,
  PartSelector,
  ResponseMedia,
  ServerEvent,
} from "./types.ts";
import { decodedData, ownValue, parseJson } from "./validation.ts";

export const mediaType = (type: string) =>
  type.split(";", 1)[0]?.trim().toLowerCase() ?? "";

export const isJsonMediaType = (type: string) => {
  const mime = mediaType(type);

  return mime.endsWith("/json") || mime.endsWith("+json");
};

const textualApplication =
  /[+/](?:json|xml|yaml|javascript|ecmascript|jwt|graphql|x-www-form-urlencoded|x-ndjson|x-yaml|csv|text)$/u;

const binaryGroup = /^(?:application|image|audio|video|font|model)\//u;

export const isBinaryMediaType = (type: string) => {
  const mime = mediaType(type);

  return (
    binaryGroup.test(mime) &&
    !mime.includes("*") &&
    !textualApplication.test(mime)
  );
};

export const contentTypeHeader = "content-type";
export const multipart = "multipart/form-data";
export const plainText = "text/plain";
export const jsonMedia = "application/json";
export const octets = "application/octet-stream";

// RFC 9110 §5.6.2 and §5.6.4. A quoted-pair can escape a quote or backslash.
const mediaToken = /[\dA-Za-z!#$%&'*+.^_\u0060|~-]+/u.source;
export const httpToken = new RegExp(`^${mediaToken}$`, "u");
export const qdtext = /[\t !\u0023-\u005B\u005D-\u007E\u0080-\u00FF]/u.source;
export const quotedPair = /\\[\t\u0020-\u007E\u0080-\u00FF]/u.source;
const quotedValue = `"(?:${qdtext}|${quotedPair})*"`;

export const httpParameter = `${mediaToken}=(?:${mediaToken}|${quotedValue})`;

const requestMedia = new RegExp(
  `^${mediaToken}/${mediaToken}(?:[ \\t]*;[ \\t]*${httpParameter})*$`,
  "u"
);

export function validMedia(header: string, mode: "request" | "range") {
  if (!requestMedia.test(header)) {
    return false;
  }

  const type = mediaType(header);

  if (mode === "range" && type.endsWith("/*")) {
    return type === "*/*" || !type.slice(0, -2).includes("*");
  }

  return !type.includes("*");
}

// MIME Sniffing §4.4 and Fetch §2.2 consume an open quoted string to EOF.
// Strict callers check the HTTP or MIME grammar before using the result.
const parameterValue = /"(?<quoted>(?:[^"\\]|\\.)*\\?)(?:"|$)|(?<bare>[^;]*)/su
  .source;

const responseParameter = new RegExp(
  `;(?<key>[^=;]*)=(?:${parameterValue})`,
  "gsu"
);

const partParameter = new RegExp(
  `;(?<key>[^=;]*)=[ \\t]*(?:${parameterValue})`,
  "gsu"
);

const trailingSpace = /(?<![\t\n\r ])[\t\n\r ]+$/u;
const httpValue = /^[\t\u0020-\u007E\u0080-\u00FF]*$/u;

export function headerParameters(
  header: string,
  strict?: "content type" | "disposition"
) {
  const parameters = new Map<string, string>();

  const pattern = strict ? partParameter : responseParameter;
  const input = header.replace(trailingSpace, "");

  for (const [, key = "", quoted, bare = ""] of input.matchAll(pattern)) {
    const token = strict ? key.trim() : key.replace(/^[\t\n\r ]+/u, "");
    const name = token.toLowerCase();

    const value =
      quoted === undefined
        ? bare.replace(trailingSpace, "")
        : quoted.replaceAll(/\\(?<char>.)/gsu, "$<char>");

    const valid =
      (quoted !== undefined || value !== "") &&
      httpToken.test(token) &&
      httpValue.test(value);

    if (parameters.has(name)) {
      if (strict) {
        throw new TypeError(`Duplicate ${strict} parameter ${name}`);
      }
    } else if (strict || valid) {
      parameters.set(name, name === "charset" ? value.toLowerCase() : value);
    }
  }

  return parameters;
}

export const mediaParameters = (header: string, mode?: "request" | "range") => {
  if (mode && !validMedia(header, mode)) {
    throw new TypeError("Expected a concrete request content type");
  }

  return headerParameters(header, mode ? "content type" : undefined);
};

export function matchMedia<T extends { type: string }>(
  media: readonly T[],
  header: string,
  actual = mediaParameters(header)
) {
  const type = mediaType(header);

  if (!type) {
    return null;
  }

  const implicitUtf8 = isJsonMediaType(type) && !actual.has("charset");
  const patterns = [type, `${type.split("/", 1)[0]}/*`, "*/*"];

  for (const pattern of patterns) {
    let best;
    let count = -1;
    let usedDefault = false;

    for (const item of media) {
      if (mediaType(item.type) !== pattern) {
        continue;
      }

      const required = mediaParameters(item.type);
      const useDefault = implicitUtf8 && required.get("charset") === "utf-8";

      if (useDefault) {
        required.delete("charset");
      }

      const exactTie = required.size === count && usedDefault && !useDefault;

      if (
        (required.size > count || exactTie) &&
        [...required].every(([key, value]) => actual.get(key) === value)
      ) {
        best = item;
        count = required.size;
        usedDefault = useDefault;
      }
    }

    if (best) {
      return { media: best, type };
    }
  }

  return null;
}

export function matchesPart(selector: PartSelector, name: string) {
  const matches = (source: string) => new RegExp(source, "u").test(name);

  return "pattern" in selector
    ? matches(selector.pattern)
    : !selector.except.some(matches);
}

export function commonPart(name: string, part: Part | undefined, other: Part) {
  if (!part || part.deferred === true) {
    return other;
  }

  if (other.deferred === true) {
    return part;
  }

  if (
    part.kind !== other.kind ||
    part.repeated !== other.repeated ||
    part.prefixKinds?.join(",") !== other.prefixKinds?.join(",")
  ) {
    throw new TypeError(`Conflicting multipart representations for ${name}`);
  }

  return other;
}

export function* matchingParts(descriptor: MultipartFields, name: string) {
  const named = ownValue(descriptor.fields, name);

  if (named) {
    yield named;

    return;
  }

  if (descriptor.additional) {
    yield descriptor.additional;
  }

  for (const rule of descriptor.rules ?? []) {
    if (matchesPart(rule, name)) {
      yield rule;
    }
  }
}

export function partFor(descriptor: MultipartFields, name: string) {
  let part: Part | undefined;

  const matches =
    ownValue(descriptor.overrides, name) ?? matchingParts(descriptor, name);

  for (const other of matches) {
    part = commonPart(name, part, other);
  }

  return part;
}

export function orderedPart(descriptor: MultipartSequence, index: number) {
  const part = descriptor.prefix[index] ?? descriptor.tail;

  if (!part) {
    throw new TypeError("Too many multipart items");
  }

  return part;
}

export const sequenceByteLimit = 16 * 1024 * 1024;
export const sequenceItemLimit = 100_000;
export const recordLimit = 1024 * 1024;

// Only an explicit form-data descriptor assigns names to ordered parts.
export function orderedMediaError(declared: string, actual: string) {
  return mediaType(actual) === multipart && mediaType(declared) !== multipart
    ? new TypeError(
        "Declare multipart/form-data explicitly to name ordered parts"
      )
    : null;
}

export function sequenceProjection(
  validator: z.ZodMiniType | undefined,
  value: DecodedBody["data"]
) {
  const result = validator?.safeParse(value);

  if (result && !result.success) {
    throw result.error;
  }

  return result?.data;
}

const eventData = (media: ResponseMedia, text: string) => {
  const data: unknown = media.events === "json" ? parseJson(text) : text;

  return decodedData(data, [sequenceProjection(media.validator, data)]);
};

interface EventFields {
  event?: string;
  id?: string;
  retry?: number;
}

export const eventParser = (media: ResponseMedia) => {
  let fields: EventFields = {};
  let data: string[] = [];

  return (
    line: string
  ): ServerEvent<unknown> | (EventFields & { data: string }) | undefined => {
    if (!line) {
      const current = fields;
      const { id = "", event = "" } = current;

      // An empty id belongs to this block and clears the inherited id.
      fields = id ? { id } : {};

      if (!data.length) {
        return undefined;
      }

      const text = data.join("\n");
      data = [];

      // Earlier versions expose MessageEvent defaults. OAS 3.2 validates
      // the parsed fields themselves (§4.14.6.3).
      if (media.events) {
        return {
          id,
          event: event || "message",
          data: eventData(media, text),
        };
      }

      return { ...current, data: text };
    }

    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /u, "");

    if (field === "data") {
      data.push(value);
    } else if (field === "event") {
      fields.event = value;
    } else if (field === "id" && !value.includes("\0")) {
      fields.id = value;
    } else if (
      field === "retry" &&
      media.sequence === "sse" &&
      /^\d+$/u.test(value)
    ) {
      fields.retry = Number(value);

      if (!Number.isSafeInteger(fields.retry)) {
        throw new RangeError("Event retry exceeds the safe integer range");
      }
    }

    return undefined;
  };
};
