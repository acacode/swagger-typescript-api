import {
  binaryRange,
  contentTypeHeader,
  eventParser,
  headerParameters,
  isBinaryMediaType,
  isJsonMediaType,
  isOrdered,
  isTextPart,
  jsonMedia,
  matchMedia,
  mediaParameters,
  mediaType,
  multipart,
  orderedPart,
  partFor,
  plainText,
  qdtext,
  quotedPair,
  recordLimit,
  responseMedia,
  sequenceByteLimit,
  sequenceItemLimit,
  sequenceProjection,
} from "./media.ts";
import { bodyEncoding } from "./representations.ts";
import type {
  DecodedBody,
  MultipartDescriptor,
  MultipartFields,
  MultipartParser,
  MultipartReader,
  MultipartSequence,
  ParsedPart,
  Part,
  ResponseMedia,
  WireField,
  WireResult,
} from "./types.ts";
import {
  decodedData,
  isString,
  parseJson,
  sequenceBuffer,
} from "./validation.ts";

// RFC 2046 §5.1.1 constrains the boundary after removing quotes and escapes.
const boundaryValue = /^[\dA-Za-z'()+_,./:=? -]{0,69}[\dA-Za-z'()+_,./:=?-]$/u;

// RFC 2045 §5.1 and RFC 7578 §4.2. The parser has already decoded
// UTF-8, so quoted field names and filenames can contain non-Latin text.
const mimeToken = /[\dA-Za-z!#$%&'*+.^_\u0060{|}~-]+/u.source;
const mimeQuoted = `"(?:${qdtext}|${quotedPair}|[\\u0100-\\u{10FFFF}])*"`;

const mimeParameterList = `(?:[ \\t]*;[ \\t]*${mimeToken}[ \\t]*=[ \\t]*(?:${mimeToken}|${mimeQuoted}))*`;
const formDisposition = new RegExp(`^${mimeToken}${mimeParameterList}$`, "u");

const partMedia = new RegExp(
  `^${mimeToken}/${mimeToken}${mimeParameterList}$`,
  "u"
);

// Require a concrete media type after applying the part default (RFC 7578
// §4.4). The outer HTTP header and MIME part use different grammars.
function multipartParameters(type: string, syntax: RegExp) {
  if (!syntax.test(type) || mediaType(type).includes("*")) {
    throw new TypeError(`Invalid multipart content type ${type}`);
  }

  return headerParameters(type, "content type");
}

function isJsonFormValue(kind?: Part["kind"]) {
  return kind === "json" || kind === "number" || kind === "boolean";
}

function decodeFormText(text: string, kind?: Part["kind"]) {
  return isJsonFormValue(kind) ? parseJson(text) : text;
}

// FormData may send a typed text Blob with filename="".
function isFormText(name: string | undefined, filename: string | undefined) {
  return name !== undefined && (filename === undefined || filename === "");
}

function decodePart(
  { arrayBuffer }: ParsedPart,
  filename: string | undefined,
  field: Part | undefined,
  type: string,
  parameters: ReadonlyMap<string, string>,
  formField: boolean
) {
  if (field?.kind === "binary" || (!field && filename !== undefined)) {
    if (
      /[^\u0020-\u007E]/u.test(type) ||
      [...parameters.values()].some((value) => value !== value.toLowerCase())
    ) {
      throw new TypeError(
        "Blob would change a multipart content type parameter"
      );
    }

    return filename === undefined
      ? new Blob([arrayBuffer], { type })
      : new File([arrayBuffer], filename, { type });
  }

  const json = isJsonMediaType(type);

  if (!json && (!isTextPart(type) || field?.kind === "json")) {
    throw new TypeError(`Unexpected multipart content type ${type}`);
  }

  const kind = json ? "json" : field?.kind;
  const charset = json ? "utf-8" : (parameters.get("charset") ?? "utf-8");

  // Fetch decodes UTF-8 form field values without stripping a leading U+FEFF.
  const ignoreBOM =
    formField &&
    !isJsonFormValue(kind) &&
    (charset === "utf-8" || new TextDecoder(charset).encoding === "utf-8");

  const text = new TextDecoder(charset, { fatal: true, ignoreBOM }).decode(
    arrayBuffer
  );

  return decodeFormText(text, kind);
}

// The parser consumes the delimiter line before looking for CRLF CRLF.
// Make the default type explicit for an empty header block (RFC 2046 §5.1).
function multipartInput(reader: ByteReader, boundary: string) {
  const delimiter = `\r\n--${boundary}`;
  const opening = `${delimiter}\r\n\r`;
  const header = new TextEncoder().encode(`Content-Type: ${plainText}\r\n\r`);

  // The first delimiter needs no leading CRLF.
  let pattern = opening;
  let matched = 2;
  let rest: Uint8Array | undefined;

  function scan(bytes: Uint8Array) {
    let index = 0;

    while (index !== -1 && index < bytes.length) {
      const byte = bytes[index];

      // The CRLF ending a header block cannot also start a delimiter.
      if (matched === opening.length - 1 && byte !== carriageReturn) {
        pattern = "\r\n\r\n";
        matched = 0;
      }

      const padding =
        matched === delimiter.length && (byte === 32 || byte === 9);

      if (byte === pattern.codePointAt(matched)) {
        matched += 1;

        if (matched === opening.length) {
          return index;
        }

        if (matched === pattern.length) {
          pattern = opening;
          matched = 0;
        }
      } else if (!padding) {
        matched = byte === carriageReturn ? 1 : 0;
      }

      index = matched ? index + 1 : bytes.indexOf(carriageReturn, index + 1);
    }

    return bytes.length;
  }

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { value: bytes } = rest ? { value: rest } : await reader.read();

        if (!bytes) {
          controller.close();

          return;
        }

        if (matched === opening.length && bytes.length) {
          controller.enqueue(
            bytes[0] === lineFeed ? header : Uint8Array.of(carriageReturn)
          );
          matched = 0;
        }

        const end = scan(bytes);
        rest = end + 1 < bytes.length ? bytes.subarray(end + 1) : undefined;
        controller.enqueue(bytes.subarray(0, end));
      },
    },
    { highWaterMark: 0 }
  );
}

async function* multipartParts(
  response: Response,
  parse: MultipartParser,
  ordered: boolean,
  parameters = multipartParameters(
    response.headers.get(contentTypeHeader) ?? "",
    responseMedia
  )
) {
  const boundary = parameters.get("boundary");

  if (
    !response.body ||
    boundary === undefined ||
    !boundaryValue.test(boundary)
  ) {
    throw new TypeError("Invalid multipart body or boundary");
  }

  const reader = response.body.getReader();

  try {
    yield* parse(
      multipartInput(reader, boundary),
      ordered
        ? {
            boundary,
            maxParts: Infinity,
            maxTotalSize: Infinity,
            maxFileSize: sequenceByteLimit,
          }
        : { boundary }
    );
  } finally {
    reader.releaseLock();
  }
}

function namedField(part: ParsedPart, descriptor: MultipartDescriptor) {
  const { headers } = part;
  const disposition = headers["content-disposition"] ?? "";
  const parameters = headerParameters(disposition, "disposition");
  const name = parameters.get("name");

  if (
    name === undefined ||
    mediaType(disposition) !== "form-data" ||
    !formDisposition.test(disposition) ||
    headers["content-transfer-encoding"] !== undefined
  ) {
    throw new TypeError("Invalid or unsupported form-data part headers");
  }

  const field = partFor(descriptor, name);

  // RFC 7578 §4.2: ignore filename* and any directory components.
  const filename = parameters.get("filename")?.split(/[\\/]/u).at(-1);

  return { field, name, filename };
}

const lineFeed = 10;
const carriageReturn = 13;
const recordSeparator = 30;

export const discard = (
  body: Response["body"] | ReadableStreamDefaultReader<Uint8Array>
) => {
  // Cancelling a cloned stream can wait for the other reader to finish.
  void body?.cancel().catch(() => {
    // Discarding an unused body is best effort.
  });
};

// JSON strings cannot span a physical line. Only unquoted brackets
// affect whether a line break is inside an array or object.
function jsonDepth(line: string) {
  let depth = 0;
  let quoted = false;
  let escaped = false;

  for (const char of line) {
    if (escaped) {
      escaped = false;
    } else if (quoted && char === "\\") {
      escaped = true;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (!quoted && (char === "{" || char === "[")) {
      depth += 1;
    } else if (!quoted && (char === "}" || char === "]")) {
      depth -= 1;
    }
  }

  if (quoted) {
    throw new SyntaxError("Unterminated string in JSON text sequence");
  }

  return depth;
}

// RFC 7464 permits line breaks inside a JSON text. A top-level LF lets
// us yield without waiting for the next RS or the end of the stream.
function jsonSequenceParser() {
  let phase: "start" | "record" | "trailing" = "start";
  let depth = 0;
  let text = "";

  return (line: string, end: number): DecodedBody["data"] => {
    if (phase !== "record") {
      if (
        phase === "start"
          ? line !== "" || end === lineFeed
          : /[^ \t\r]/u.test(line)
      ) {
        throw new SyntaxError("Expected a JSON text sequence record separator");
      }

      if (end === recordSeparator) {
        phase = "record";
      }

      return undefined;
    }

    if (end === lineFeed) {
      depth += jsonDepth(line);
      text += `${line}\n`;

      if (depth > 0 || !line.trim()) {
        return undefined;
      }
    } else {
      text += line;

      if (!text && end === recordSeparator) {
        return undefined;
      }

      if (!/[\r\n\t }\]"]$/u.test(text)) {
        throw new SyntaxError("Truncated JSON text sequence record");
      }
    }

    const data = parseJson(text);
    text = "";
    phase = end === recordSeparator ? "record" : "trailing";

    return data;
  };
}

// NDJSON §3.1 requires LF after each text and permits CR only as part of CRLF.
function parseNdjson(line: string, end: number) {
  if (end !== lineFeed) {
    throw new SyntaxError("Missing final newline in NDJSON");
  }

  if (line.replace(/\r$/u, "").includes("\r")) {
    throw new SyntaxError("Unexpected carriage return in JSON line");
  }

  return parseJson(line);
}

function recordFormat(media: ResponseMedia) {
  if (media.sequence === "json-seq") {
    return {
      separator: recordSeparator,
      parse: jsonSequenceParser(),
      json: true,
    };
  }

  if (media.sequence === "jsonl" || media.sequence === "ndjson") {
    const parse = media.sequence === "jsonl" ? parseJson : parseNdjson;

    return { separator: lineFeed, parse, json: true };
  }

  return { separator: carriageReturn, parse: eventParser(media), json: false };
}

function recordParser(media: ResponseMedia) {
  const { json, separator, parse } = recordFormat(media);
  const decoder = new TextDecoder("utf-8", { fatal: json, ignoreBOM: json });
  let line = "";
  let cr = false;
  let size = 0;

  const count = (length: number) => {
    size += length;

    if (size > recordLimit) {
      throw new RangeError("Response record exceeds its size limit");
    }
  };

  function* chunk(bytes: Uint8Array) {
    let start = 0;

    for (const [index, byte] of bytes.entries()) {
      // Dispatch on CR immediately, even when its optional LF arrives later.
      const skip = cr && byte === lineFeed;
      cr = byte === carriageReturn && !json;

      if (skip) {
        // A blank line already dispatched and reset the record on CR.
        if (size > 0) {
          count(1);
        }

        start = index + 1;
      }

      if (skip || (byte !== lineFeed && byte !== separator)) {
        continue;
      }

      count(index + 1 - start);

      const text = decoder.decode(bytes.subarray(start, index + 1), {
        stream: true,
      });

      line += text.slice(0, -1);
      const item = parse(line, byte);

      if (item !== undefined || (!json && !line)) {
        size = 0;
      }

      line = "";
      start = index + 1;

      if (item !== undefined) {
        yield item;
      }
    }

    count(bytes.length - start);
    line += decoder.decode(bytes.subarray(start), { stream: true });
  }

  function* finish() {
    if (json) {
      line += decoder.decode();

      if (line || media.sequence === "json-seq") {
        const item = parse(line, -1);

        if (item !== undefined) {
          yield item;
        }
      }
    }
  }

  return { chunk, finish };
}

type ByteReader = ReadableStreamDefaultReader<Uint8Array>;

async function* recordStream(
  reader: ByteReader | undefined,
  media: ResponseMedia
) {
  if (!reader) {
    return;
  }

  const parser = recordParser(media);
  let bytes = 0;

  while (true) {
    const { done, value } = await reader.read();

    if (done) {
      yield* parser.finish();

      return;
    }

    bytes += value.byteLength;

    if (media.complete === true && bytes > sequenceByteLimit) {
      throw new RangeError("Response sequence exceeds its size limit");
    }

    yield* parser.chunk(value);
  }
}

function streamResponse(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  headers: Headers,
  bounded = false
) {
  let size = 0;

  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const chunk = await reader.read();

        if (chunk.done) {
          controller.close();
        } else {
          size += chunk.value.byteLength;

          if (bounded && size > sequenceByteLimit) {
            throw new RangeError("Response sequence exceeds its size limit");
          }

          controller.enqueue(chunk.value);
        }
      },
    },
    { highWaterMark: 0 }
  );

  return new Response(body, { headers });
}

function orderedHeaders(part: ParsedPart, field: Part) {
  const { headers } = part;
  const { name } = field;

  if (!field.contentTypes && field.kind !== "binary") {
    const type = mediaType(headers[contentTypeHeader] ?? plainText);

    if (type !== (field.kind === "json" ? jsonMedia : plainText)) {
      throw new TypeError(`Unexpected multipart content type ${type}`);
    }
  }

  const disposition = headers["content-disposition"];

  const parameters =
    disposition === undefined
      ? undefined
      : headerParameters(disposition, "disposition");

  if (
    headers["content-transfer-encoding"] !== undefined ||
    (disposition !== undefined && !formDisposition.test(disposition))
  ) {
    throw new TypeError("Invalid multipart part headers");
  }

  if (
    name !== undefined &&
    (mediaType(disposition ?? "") !== "form-data" ||
      parameters?.get("name") !== name)
  ) {
    throw new TypeError("Unexpected multipart field name");
  }

  return parameters?.get("filename")?.split(/[\\/]/u).at(-1);
}

interface DecodedPart {
  name: string | null;
  field: Part | undefined;
  value: WireField[1];
}

type FormFormat = "multipart" | "URL-encoded";

type FormTag = NonNullable<MultipartDescriptor["tagged"]>;

function selectForm(tag: FormTag, value: WireField[1], format: FormFormat) {
  const form = isString(value)
    ? tag.alternatives.find(({ values }) => values.includes(value))?.form
    : undefined;

  if (!form) {
    throw new TypeError(`Unknown ${format} tag ${tag.name}`);
  }

  return form;
}

// A decoded JSON array is still one occurrence. Only the wire determines
// how many values a field received and which positional codec applies.
function formValues(format: FormFormat, repeatUnknown: boolean) {
  const fields = new Map<string, { values: unknown[]; repeated: boolean }>();

  function append(name: string, value: WireField[1], field?: Part) {
    const previous = fields.get(name);
    const repeated = field?.repeated === true;

    if (!previous) {
      fields.set(name, { values: [value], repeated });

      return;
    }

    if (
      !repeated &&
      !(repeatUnknown && (!field || field.unrestricted === true))
    ) {
      throw new TypeError(`Unexpected repeated ${format} field ${name}`);
    }

    previous.values.push(value);
  }

  return {
    append,
    count: (name: string) => fields.get(name)?.values.length ?? 0,
    data: () =>
      Object.fromEntries(
        Array.from(fields, ([name, { values, repeated }]) => [
          name,
          repeated || values.length > 1 ? values : values[0],
        ])
      ),
  };
}

function* urlPairs(body: string) {
  for (const pair of body.replaceAll("+", " ").split("&")) {
    if (!pair) {
      continue;
    }

    const separator = pair.indexOf("=");

    const name = decodeURIComponent(
      separator === -1 ? pair : pair.slice(0, separator)
    );

    const text =
      separator === -1 ? "" : decodeURIComponent(pair.slice(separator + 1));

    yield [name, text] as const;
  }
}

export function decodeUrlForm(
  bytes: ArrayBuffer,
  header: string,
  descriptor: MultipartDescriptor
) {
  if (!responseMedia.test(header)) {
    throw new TypeError("Invalid URL-encoded form content type");
  }

  const parameters = headerParameters(header, "content type");

  if ((parameters.get("charset") ?? "utf-8") !== "utf-8") {
    throw new TypeError("Expected a UTF-8 URL-encoded form");
  }

  // URLSearchParams silently replaces malformed UTF-8. A declared form
  // must validate the values received, including each percent escape.
  const body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const fields = formValues("URL-encoded", true);
  const tag = descriptor.tagged;
  let pairs: Iterable<readonly [string, string]> = urlPairs(body);
  let active: MultipartFields = descriptor;
  let marker: WireField[1];

  if (tag) {
    const entries = [...pairs];
    pairs = entries;
    const entry = entries.find(([name]) => name === tag.name);

    if (!entry) {
      throw new TypeError(`Missing URL-encoded tag ${tag.name}`);
    }

    // The Encoding Object applies to the same string tag in every branch.
    marker = decodeFormText(
      entry[1],
      tag.alternatives[0]?.form.fields[tag.name]?.kind
    );
    active = selectForm(tag, marker, "URL-encoded");
  }

  for (const [name, text] of pairs) {
    const field = partFor(active, name);

    const value =
      tag?.name === name
        ? marker
        : decodeFormText(
            text,
            field?.prefixKinds?.[fields.count(name)] ?? field?.kind
          );

    fields.append(name, value, field);
  }

  return fields.data();
}

async function collectMultipart(
  parts: AsyncIterable<DecodedPart>,
  repeatUnknown: boolean
) {
  const fields = formValues("multipart", repeatUnknown);
  const values: unknown[] = [];

  for await (const { field, name, value } of parts) {
    if (name === null) {
      if (values.length >= sequenceItemLimit) {
        throw new RangeError("Too many nested multipart items");
      }

      values.push(value);
      continue;
    }

    fields.append(name, value, field);
  }

  return values.length ? values : fields.data();
}

interface OrderedField {
  name: null;
  field: Part;
  filename: string | undefined;
}

function orderedField(
  part: ParsedPart,
  descriptor: MultipartSequence,
  index: number
): OrderedField {
  const field = orderedPart(descriptor, index);

  return { name: null, field, filename: orderedHeaders(part, field) };
}

function validatePartHeaders(
  part: ParsedPart,
  field: Part | undefined,
  reader: MultipartReader
) {
  for (const header of field?.headers ?? []) {
    if ("index" in header) {
      const value = part.headers[header.name];

      if (value === undefined) {
        if (header.required) {
          throw new TypeError(`Missing multipart header ${header.name}`);
        }

        continue;
      }

      reader.headerValidators?.[header.index]?.validator?.parse(value);
    }
  }
}

async function taggedParts(stream: AsyncIterable<ParsedPart>, tag: FormTag) {
  const parts: ParsedPart[] = [];
  let descriptor: MultipartFields | undefined;

  for await (const part of stream) {
    parts.push(part);

    const field = descriptor ? undefined : namedField(part, { fields: {} });

    if (field?.name !== tag.name) {
      continue;
    }

    const type = part.headers[contentTypeHeader] ?? plainText;

    const value = decodePart(
      part,
      undefined,
      undefined,
      type,
      multipartParameters(type, partMedia),
      isFormText(field.name, field.filename)
    );

    descriptor = selectForm(tag, value, "multipart");
  }

  if (!descriptor) {
    throw new TypeError(`Missing multipart tag ${tag.name}`);
  }

  return { descriptor, parts };
}

function partParameters(type: string, field: Part | undefined) {
  const parameters = multipartParameters(type, partMedia);

  if (
    field?.contentTypes &&
    !matchMedia(
      field.contentTypes.map((choice) => ({ type: choice })),
      type,
      parameters
    )
  ) {
    throw new TypeError(`Unexpected multipart content type ${type}`);
  }

  return parameters;
}

async function* decodedParts(
  response: Response,
  descriptor: MultipartDescriptor | MultipartSequence,
  reader: MultipartReader,
  messageParameters?: Map<string, string>
): AsyncGenerator<DecodedPart> {
  let index = 0;
  const ordered = isOrdered(descriptor);

  const stream = multipartParts(
    response,
    reader.parse,
    ordered,
    messageParameters
  );

  const { descriptor: active, parts } =
    !ordered && descriptor.tagged
      ? await taggedParts(stream, descriptor.tagged)
      : { descriptor, parts: stream };

  for await (const part of parts) {
    const { name, field, filename } = isOrdered(active)
      ? orderedField(part, active, index)
      : namedField(part, active);

    validatePartHeaders(part, field, reader);
    const type = part.headers[contentTypeHeader] ?? plainText;
    const parameters = partParameters(type, field);

    const nested = field?.nested;
    let value: WireField[1];

    if (nested) {
      const source = new Response(part.arrayBuffer);

      value = await collectMultipart(
        decodedParts(source, nested, reader, parameters),
        true
      );
    } else {
      const formField = isFormText(name ?? field?.name, filename);

      value = decodePart(part, filename, field, type, parameters, formField);
    }

    if (ordered && field?.name !== undefined) {
      value = { [field.name]: value };
    }

    yield { name, field, value };
    index += 1;
  }

  if (ordered && !index) {
    throw new TypeError("Expected at least one multipart item");
  }
}

async function* multipartStream(
  response: Response,
  reader: ReadableStreamDefaultReader<Uint8Array> | undefined,
  descriptor: MultipartSequence & MultipartReader,
  bounded: boolean
) {
  const source = reader
    ? streamResponse(reader, response.headers, bounded)
    : response;

  for await (const { value } of decodedParts(source, descriptor, descriptor)) {
    yield value;
  }
}

function textScalarKind(text: string) {
  if (/^\s*-?\d/u.test(text)) {
    return "number";
  }

  return /^\s*(?:true|false)/u.test(text) ? "boolean" : null;
}

function matchesText(media: ResponseMedia, text: string) {
  if (media.textMatcher) {
    const kind = textScalarKind(text);

    return (
      !kind ||
      media.textScalars?.includes(kind) !== true ||
      media.textMatcher(text)
    );
  }

  return media.textLiterals?.includes(text);
}

function decodeText(text: string, media: ResponseMedia): WireResult["body"] {
  const { validator, type: contentType, textScalars } = media;
  const parsed = textScalars ? undefined : validator?.safeParse(text);

  if (
    parsed?.success === true ||
    (!parsed && !textScalars) ||
    matchesText(media, text) === true
  ) {
    return { kind: "decoded", contentType, data: text };
  }

  const kind = textScalarKind(text);

  if (!kind || (textScalars && !textScalars.includes(kind))) {
    return {
      kind: "invalid",
      cause: parsed?.error ?? new TypeError("Expected a text scalar"),
    };
  }

  try {
    const scalar = parseJson(text);
    const result = validator?.safeParse(scalar);

    return !result || result.success
      ? {
          kind: "decoded",
          contentType,
          data: decodedData(scalar, [result?.data]),
        }
      : { kind: "invalid", cause: result.error };
  } catch (error) {
    return { kind: "invalid", cause: error };
  }
}

export const binaryResponse = (
  { binary, type: declared }: ResponseMedia,
  type: string
) => binary === true || (binaryRange(declared) && isBinaryMediaType(type));

export function validatedBody(
  media: ResponseMedia,
  type: string,
  data: WireField[1]
): WireResult["body"] {
  const validator =
    media.binaryValidator && isBinaryMediaType(type)
      ? media.binaryValidator
      : media.validator;

  const parsed = validator?.safeParse(data);

  if (parsed && !parsed.success) {
    return { kind: "invalid", cause: parsed.error };
  }

  const structured =
    isJsonMediaType(type) ||
    Boolean(media.yaml ?? media.form ?? media.urlEncoded);

  try {
    return {
      kind: "decoded",
      contentType: media.type,
      data: structured ? decodedData(data, [parsed?.data]) : data,
    };
  } catch (error) {
    return { kind: "invalid", cause: error };
  }
}

export async function decodeTextResponse(
  response: Response,
  media: ResponseMedia,
  type: string,
  yaml?: (text: string) => Promise<DecodedBody["data"]>
): Promise<WireResult["body"]> {
  const json = bodyEncoding(type) === "json";
  const header = response.headers.get(contentTypeHeader) ?? media.type;
  const charset = json ? "utf-8" : mediaParameters(header).get("charset");
  const bytes = await response.arrayBuffer();
  let text: string;
  let data: unknown;

  try {
    text = new TextDecoder(charset, { fatal: true }).decode(bytes);

    if (json) {
      data = parseJson(text);
    } else if (yaml) {
      data = await yaml(text);
    }
  } catch (error) {
    return { kind: "invalid", cause: error };
  }

  return json || yaml
    ? validatedBody(media, type, data)
    : decodeText(text, media);
}

export async function readMultipart(
  response: Response,
  media: ResponseMedia
): Promise<WireResult["body"]> {
  let data: unknown;

  try {
    if (!media.form) {
      // A wildcard has no named part schema. Fetch parses the native form.
      return {
        kind: "decoded",
        contentType: media.type,
        data: await response.formData(),
      };
    }

    data = await collectMultipart(
      decodedParts(response, media.form, media.form),
      media.form.repeatUnknown === true
    );
  } catch (error) {
    return { kind: "invalid", cause: error };
  }

  return validatedBody(media, multipart, data);
}

function acquireReader(response: Response, signal?: AbortSignal) {
  const reader = response.body?.getReader();

  // Save the original promise. Releasing the lock replaces reader.closed.
  const transport = reader?.closed;
  let closed = false;

  const cancel = () => {
    if (!closed) {
      closed = true;
      signal?.removeEventListener("abort", cancel);

      if (reader) {
        discard(reader);
        reader.releaseLock();
      }
    }
  };

  if (signal?.aborted === true) {
    cancel();
    signal.throwIfAborted();
  }

  if (reader) {
    signal?.addEventListener("abort", cancel, { once: true });
  }

  return { reader, transport, cancel };
}

export async function readBuffered(
  response: Response,
  type: string | undefined,
  signal: AbortSignal | undefined,
  read: (source: Response) => Promise<WireResult["body"]>
) {
  // Keep the reader available to interrupt a pending read or stop at an
  // invalid multipart field, even when the decoder locks its own stream.
  if ((!signal && type !== multipart) || !response.body) {
    return await read(response);
  }

  const source = acquireReader(response, signal);

  try {
    const body = await read(
      source.reader ? streamResponse(source.reader, response.headers) : response
    );

    if (body.kind === "invalid") {
      // A multipart decoder can also report an underlying transport failure.
      source.cancel();
      await source.transport;
    }

    return body;
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    source.cancel();
  }
}

async function decodeSequence(
  media: ResponseMedia,
  response: Response,
  read: (reader: ByteReader | undefined) => AsyncIterable<unknown>,
  signal?: AbortSignal
): Promise<WireResult["body"]> {
  const contentType = media.type;
  const { reader, transport, cancel } = acquireReader(response, signal);

  async function* items() {
    try {
      signal?.throwIfAborted();

      yield* read(reader);
    } finally {
      cancel();
    }
  }

  if (media.complete === true) {
    const buffer = sequenceBuffer(media.validator, media.itemValidator);

    try {
      for await (const value of items()) {
        signal?.throwIfAborted();

        if (buffer.values.length >= sequenceItemLimit) {
          throw new RangeError("Too many items in response sequence");
        }

        const item = buffer.append(value);

        if (item && !item.success) {
          throw item.error;
        }
      }

      signal?.throwIfAborted();

      const result = buffer.finish();

      if (!result.success) {
        return { kind: "invalid", cause: result.error };
      }

      return {
        kind: "decoded",
        contentType,
        data: decodedData(buffer.values, [result.data]),
      };
    } catch (error) {
      signal?.throwIfAborted();
      await transport;

      return { kind: "invalid", cause: error };
    }
  }

  let returned = false;

  async function* validated() {
    try {
      for await (const value of items()) {
        signal?.throwIfAborted();

        if (returned) {
          return;
        }

        if (media.events) {
          yield value;
        } else {
          const projection = sequenceProjection(media.itemValidator, value);
          yield decodedData(value, [projection]);
        }
      }

      signal?.throwIfAborted();
    } catch (error) {
      signal?.throwIfAborted();

      if (!returned) {
        throw error;
      }
    }
  }

  const iterator = validated();

  const data = {
    [Symbol.asyncIterator]() {
      return this;
    },
    next: async () => await iterator.next(),
    async return() {
      // A generator's finally block cannot interrupt a pending reader.read().
      returned = true;
      cancel();

      return await iterator.return();
    },
  };

  return { kind: "decoded", contentType, data };
}

export async function readRecords(
  media: ResponseMedia,
  response: Response,
  signal?: AbortSignal
) {
  return await decodeSequence(
    media,
    response,
    (reader) => recordStream(reader, media),
    signal
  );
}

export async function readOrdered(
  media: ResponseMedia,
  response: Response,
  ordered: MultipartSequence & MultipartReader,
  signal?: AbortSignal
) {
  return await decodeSequence(
    media,
    response,
    (reader) =>
      multipartStream(response, reader, ordered, media.complete === true),
    signal
  );
}
