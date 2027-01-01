import {
  contentTypeHeader,
  matchMedia,
  multipart,
  orderedMediaError,
} from "./media.ts";
import {
  applyCookies,
  authorizeRequest,
  awaitHook,
  buildRequest,
  requestBodyLabel,
  requestJson,
  securityContext,
  validateInput,
  wholeSearch,
} from "./parameters.ts";
import { bodyEncoding, forbidsRequestBody } from "./representations.ts";
import type { SelectedMedia } from "./request.ts";
import {
  encodedBody,
  multipartRequest,
  orderedRequest,
  scalarString,
  selectMedia,
  sequenceRequest,
  urlFormRequest,
  validateBody,
  wholeQuery,
} from "./request.ts";
import {
  binaryResponse,
  decodeTextResponse,
  decodeUrlForm,
  discard,
  readBuffered,
  readMultipart,
  readOrdered,
  readRecords,
  validatedBody,
} from "./response.ts";
import type {
  CallOptions,
  ClientOptions,
  MultipartDescriptor,
  MultipartReader,
  MultipartSequence,
  OperationDescriptor,
  Payload,
  RequestInput,
  ResponseMedia,
  WholeQuery,
  WireField,
  WireResult,
} from "./types.ts";
import type { EvaluatedBranches } from "./validation.ts";
import {
  isRecord,
  isString,
  isTextScalar,
  jsonErrors,
  scalarText,
  parseYaml,
} from "./validation.ts";

type BodyEncoder = (
  body: RequestInput["body"],
  selected: SelectedMedia
) => Payload;

export interface RuntimeCodecs {
  parseYaml: (text: string) => Promise<WireField[1]>;
  wholeQuery: (parameter: WholeQuery, value: RequestInput["query"]) => string;
  sequenceRequest: BodyEncoder;
  orderedRequest: (
    body: RequestInput["body"],
    selected: SelectedMedia,
    ordered: MultipartSequence
  ) => Payload;
  multipartRequest: (
    fields: WireField[],
    selected: SelectedMedia,
    form: MultipartDescriptor,
    active: EvaluatedBranches | undefined
  ) => Payload;
  urlFormRequest: (fields: WireField[], selected: SelectedMedia) => Payload;
  readMultipart: (
    response: Response,
    media: ResponseMedia
  ) => Promise<WireResult["body"]>;
  decodeUrlForm: (
    bytes: ArrayBuffer,
    header: string,
    descriptor: MultipartDescriptor
  ) => WireField[1];
  readOrdered: (
    media: ResponseMedia,
    response: Response,
    ordered: MultipartSequence & MultipartReader,
    signal?: AbortSignal
  ) => Promise<WireResult["body"]>;
  readRecords: (
    media: ResponseMedia,
    response: Response,
    signal?: AbortSignal
  ) => Promise<WireResult["body"]>;
}

const codecs: Partial<RuntimeCodecs> = {
  parseYaml,
  wholeQuery,
  sequenceRequest,
  orderedRequest,
  multipartRequest,
  urlFormRequest,
  readMultipart,
  decodeUrlForm,
  readOrdered,
  readRecords,
} satisfies RuntimeCodecs;

function codec<T>(implementation: T | undefined) {
  if (implementation === undefined) {
    throw new TypeError("Missing codec for operation descriptor");
  }

  return implementation;
}

function ordinaryBody(
  body: RequestInput["body"],
  selected: ReturnType<typeof selectMedia>
): Payload {
  const {
    type,
    media: { validator, form },
  } = selected;

  const { fields, active } = validateBody(body, selected.media);
  const encoded = encodedBody(body, selected);

  if (encoded) {
    return encoded;
  }

  const encoding = bodyEncoding(type);

  if (encoding === "multipart") {
    if (!form || !isRecord(body)) {
      throw new TypeError(
        "Invalid request body. Expected a multipart form object."
      );
    }

    return codec(codecs.multipartRequest)(
      fields ?? Object.entries(body),
      selected,
      form,
      active
    );
  }

  if (encoding === "json" || selected.media.yaml) {
    return { type, body: requestJson(body, validator, requestBodyLabel) };
  }

  if (encoding === "form" && isRecord(body)) {
    return codec(codecs.urlFormRequest)(Object.entries(body), selected);
  }

  if (isString(body)) {
    const text = scalarString(body);

    if (text !== body) {
      validateInput(validator?.safeParse(text, jsonErrors), requestBodyLabel);
    }

    return { type, body: text };
  }

  if (isTextScalar(body)) {
    return { type, body: scalarText(body) };
  }

  throw new TypeError(`No request body representation for ${type}`);
}

function requestBody(
  { method, body: descriptor }: OperationDescriptor,
  { body, contentType }: RequestInput
): Payload | null {
  if (body !== undefined && forbidsRequestBody(method)) {
    throw new TypeError(`Fetch forbids request bodies on ${method}.`);
  }

  if (!descriptor || body === undefined) {
    if (descriptor?.required === true || contentType !== undefined) {
      throw new TypeError("Missing request body");
    }

    return null;
  }

  const selected = selectMedia(descriptor, contentType, body);

  const { ordered } = selected.media;

  if (ordered) {
    return codec(codecs.orderedRequest)(body, selected, ordered);
  }

  return selected.media.sequence
    ? codec(codecs.sequenceRequest)(body, selected)
    : ordinaryBody(body, selected);
}

async function decodeBody(
  response: Response,
  media: ResponseMedia,
  type: string
): Promise<WireResult["body"]> {
  let data: unknown;

  if (binaryResponse(media, type)) {
    data = await response.blob();
  } else if (media.urlEncoded) {
    const bytes = await response.arrayBuffer();

    try {
      data = codec(codecs.decodeUrlForm)(
        bytes,
        response.headers.get(contentTypeHeader) ?? type,
        media.urlEncoded
      );
    } catch (error) {
      return { kind: "invalid", cause: error };
    }
  } else if (type === multipart) {
    return await codec(codecs.readMultipart)(response, media);
  } else {
    return await decodeTextResponse(
      response,
      media,
      type,
      media.yaml ? codec(codecs.parseYaml) : undefined
    );
  }

  return validatedBody(media, type, data);
}

function decodeResponse<Result extends WireResult>(
  operation: OperationDescriptor,
  response: Response,
  signal?: AbortSignal
): Promise<Result>;
async function decodeResponse(
  operation: OperationDescriptor,
  response: Response,
  signal?: AbortSignal
): Promise<WireResult> {
  const { status, ok, headers } = response;
  const keys = [String(status), `${Math.floor(status / 100)}XX`, "default"];

  const branch = keys
    .map((key) => operation.responses.find((entry) => entry.status === key))
    .find(Boolean);

  const result = { status, ok, headers, match: branch?.status ?? null };

  const noBody =
    operation.method === "HEAD" || [204, 205, 304].includes(status);

  if (noBody || branch?.media.length === 0 || (!branch && !response.body)) {
    discard(response.body);

    return { ...result, body: { kind: "empty" } };
  }

  if (response.bodyUsed) {
    discard(response.body);
    throw new TypeError("Response body has already been read");
  }

  const match =
    branch && matchMedia(branch.media, headers.get(contentTypeHeader) ?? "");

  if (match?.media.ordered) {
    const cause = orderedMediaError(match.media.type, match.type);

    if (cause) {
      discard(response.body);

      return { ...result, body: { kind: "invalid", cause } };
    }

    const body = await codec(codecs.readOrdered)(
      match.media,
      response,
      match.media.ordered,
      signal
    );

    return { ...result, body };
  }

  if (match && (match.media.sequence ?? match.media.events)) {
    const body = await codec(codecs.readRecords)(match.media, response, signal);

    return { ...result, body };
  }

  const body = await readBuffered(
    response,
    match?.type,
    signal,
    async (source) =>
      match
        ? await decodeBody(source, match.media, match.type)
        : { kind: "untyped", data: await source.blob() }
  );

  return { ...result, body };
}

function checkMethod(url: URL, method: string) {
  if (method !== method.toUpperCase()) {
    // Some runtimes normalise more methods than Fetch specifies.
    const actual = new Request(url, { method }).method;

    if (actual !== method) {
      throw new TypeError(
        `Fetch changed the HTTP method ${method} to ${actual}`
      );
    }
  }
}

function fetchRequest(
  { url, headers, cookies }: ReturnType<typeof buildRequest>,
  method: string,
  payload: ReturnType<typeof requestBody>,
  authenticated: boolean,
  signal?: AbortSignal
) {
  const contentType = "Content-Type";

  if (payload?.type === null) {
    headers.delete(contentType);
  } else if (payload) {
    headers.set(contentType, payload.type);
  }

  const message = new Request(url, {
    method,
    headers,
    redirect: authenticated || cookies.length > 0 ? "error" : "follow",
    body: payload?.body ?? null,
    signal: signal ?? null,
  });

  if (
    payload?.type === null &&
    payload.parameters !== undefined &&
    payload.parameters !== ""
  ) {
    const generated = message.headers.get(contentType);
    message.headers.set(contentType, generated + payload.parameters);
  }

  return message;
}

// Coalesce after the request has crossed the generic method boundary.
// Otherwise TypeScript compares every pair of body alternatives with {}.
/** @public */
export const optionalInput = (input: RequestInput | undefined) => input ?? {};

/** @public */
export const request = async <Result extends WireResult>(
  config: ClientOptions,
  operation: OperationDescriptor,
  input: RequestInput,
  call?: CallOptions
): Promise<Result> => {
  const signal = call?.signal;
  signal?.throwIfAborted();
  const { method } = operation;
  const base = config.baseUrl ?? operation.server ?? "";
  const target = buildRequest(base, operation, input);

  const { url, querystring } = target;
  checkMethod(url, method);

  let search: string | undefined;

  if (querystring) {
    url.search = codec(codecs.wholeQuery)(querystring, input.query);
    search = wholeSearch(url);
  }

  const payload = requestBody(operation, input);

  const credentials = await authorizeRequest(
    config,
    securityContext(base, url, operation),
    target,
    signal
  );

  signal?.throwIfAborted();

  await awaitHook(
    applyCookies(config, target, credentials ?? new Map<string, string>()),
    signal
  );
  signal?.throwIfAborted();

  if (search !== undefined && wholeSearch(url) !== search) {
    throw new TypeError(
      "Cannot change a querystring parameter in a request hook"
    );
  }

  const message = fetchRequest(
    target,
    method,
    payload,
    credentials !== null,
    signal
  );

  const pending = (config.fetch ?? globalThis.fetch)(message);
  let response: Response;

  try {
    response = await awaitHook(pending, signal);
    signal?.throwIfAborted();
  } catch (error) {
    if (signal?.aborted === true) {
      // A custom transport can ignore the signal and still return a body.
      Promise.resolve(pending)
        .then((late): null => {
          discard(late.body);

          return null;
        })
        .catch((): null => null);
      signal.throwIfAborted();
    }

    throw error;
  }

  const result = await decodeResponse<Result>(operation, response, signal);
  signal?.throwIfAborted();

  return result;
};
