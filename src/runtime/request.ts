import {
  commonPart,
  eventParser,
  isBinaryMediaType,
  isJsonMediaType,
  isOrdered,
  isTextPart,
  jsonMedia,
  matchMedia,
  mediaParameters,
  mediaType,
  multipart,
  octets,
  orderedMediaError,
  orderedPart,
  partFor,
  plainText,
  recordLimit,
  sequenceByteLimit,
  sequenceItemLimit,
  validMedia,
} from "./media.ts";
import {
  arrayItem,
  collectionItem,
  encodeValue,
  expandField,
  jsonField,
  namedParameters,
  parameterFields,
  requestBodyLabel,
  requestJson,
  validateInput,
} from "./parameters.ts";
import { bodyEncoding } from "./representations.ts";
import type {
  FormCodec,
  FormEncodings,
  MultipartDescriptor,
  MultipartSequence,
  OperationDescriptor,
  ParameterStyle,
  Part,
  Payload,
  RequestInput,
  WholeQuery,
  WireField,
  RuntimeValidator,
} from "./types.ts";
import type { EvaluatedBranches } from "./validation.ts";
import {
  hasEvaluation,
  isBigInt,
  isContainer,
  isJsonObject,
  isNumber,
  isRecord,
  isString,
  isTextScalar,
  jsonErrors,
  ownValue,
  scalarText,
  sequenceBuffer,
} from "./validation.ts";

function matchesFile(type: string, types?: readonly string[]) {
  const actual = mediaParameters(type, "request");

  return (
    !types ||
    matchMedia(
      types.map((item) => ({ type: item })),
      type,
      actual
    ) !== null
  );
}

export function multipartFile(
  field: MultipartField,
  types?: readonly string[],
  name = field[0]
) {
  let { file } = field;
  const value = file ?? field[1];

  if (!(value instanceof Blob)) {
    throw new TypeError(`Expected a file for ${name}`);
  }

  const fallback = types?.length === 1 ? types[0] : undefined;
  const type = value.type || (fallback ?? "");

  if (!file || file.type !== type) {
    const filename = value instanceof File ? value.name : "blob";

    // Slice the caller's Blob once, even if a branch supplies the type later.
    // Its size getter can disagree with the bytes Fetch sends.
    const bytes = file ?? Blob.prototype.slice.call(value);
    file = new File([bytes], filename, { type });
  }

  const accepted = type !== "" && matchesFile(file.type, types);

  if (types && !accepted) {
    throw new TypeError(
      `Expected a file of type ${types.join(", ")} for ${name}`
    );
  }

  return file;
}

function formField(
  field: WireField,
  target: "query" | "formData",
  encoding?: FormCodec | Part,
  flat = false
) {
  if (encoding === "json") {
    const json = jsonField(field[1]);
    const pairs: [string, string][] = [[field[0], json.text]];

    return { pairs, value: json.value };
  }

  const expanded = parameterFields(field, encoding, "formData", flat);

  return {
    pairs:
      isRecord(encoding) && expanded.fields.length
        ? namedParameters({ ...encoding, in: target }, expanded)
        : expanded.fields,
    value: expanded.projected,
  };
}

// OAS 3.2 Encoding By Name applies the codec to each outer array item.
function namedItem(
  field: WireField,
  target: "query" | "formData",
  encoding: FormCodec
) {
  const [name, item] = field;

  if (encoding === "text" && isContainer(item)) {
    throw new TypeError(`Expected text for form field ${name}`);
  }

  const { pairs, value } = formField(field, target, encoding, true);
  const [pair] = pairs;
  const expectedName = target === "query" ? encodeValue(name) : name;

  if (pairs.length !== 1 || !pair || pair[0] !== expectedName) {
    throw new TypeError(`Expected one field named ${name} per item`);
  }

  return { pair, value };
}

function urlField(
  field: WireField,
  declared: FormEncodings[string] | undefined
) {
  const [, value] = field;
  const byItem = isRecord(declared) && "item" in declared;
  const encoding = byItem ? declared.item : declared;

  if (value === undefined || (value === null && encoding !== "json")) {
    return null;
  }

  // OpenAPI styles escape components before joining. Swagger collections
  // and content-based fields are encoded as a whole.
  const target =
    isRecord(encoding) && !encoding.itemStyles ? "query" : "formData";

  if (byItem && Array.isArray(value)) {
    const items = expandField(field).map((entry) =>
      namedItem(entry, target, declared.item)
    );

    return {
      target,
      pairs: items.map(({ pair }) => pair),
      value: items.map(({ value: item }) => item),
    };
  }

  return { target, ...formField(field, target, encoding) };
}

function formContent(pairs: [string, string][]) {
  // URLSearchParams would silently replace lone surrogates with U+FFFD.
  for (const [key, text] of pairs) {
    if (/\p{Surrogate}/u.test(key) || /\p{Surrogate}/u.test(text)) {
      throw new URIError("Invalid Unicode in form field");
    }
  }

  return new URLSearchParams(pairs).toString();
}

function urlEncodedBody(fields: WireField[], encodings?: FormEncodings) {
  const encoded: string[] = [];
  const projected: WireField[] = [];

  for (const field of fields) {
    const [name] = field;
    const result = urlField(field, ownValue(encodings, name));

    if (result && result.pairs.length) {
      projected.push([name, result.value]);

      if (result.target === "formData") {
        encoded.push(formContent(result.pairs));
      } else {
        for (const [key, text] of result.pairs) {
          encoded.push(`${key}=${text}`);
        }
      }
    }
  }

  return { body: encoded.join("&"), projected };
}

export function wholeQuery(
  parameter: WholeQuery,
  value: RequestInput["query"]
) {
  const { name, required, validator, content } = parameter;
  const label = `querystring parameter ${name}`;

  if (value === undefined) {
    if (required) {
      throw new TypeError(`Missing ${label}`);
    }

    return "";
  }

  validateInput(validator?.safeParse(value, jsonErrors), label);

  if (content === "json") {
    return encodeValue(requestJson(value, validator, label));
  }

  if (content === "text") {
    if (!isString(value) && !isTextScalar(value)) {
      throw new TypeError(`Expected text for ${label}`);
    }

    return encodeValue(scalarText(value)) || "?";
  }

  if (!isRecord(value)) {
    throw new TypeError(`Expected a form object for ${label}`);
  }

  const { body, projected } = urlEncodedBody(
    Object.entries(value),
    content.urlEncoded
  );

  validateInput(
    validator?.safeParse(Object.fromEntries(projected), jsonErrors),
    label
  );

  return body || "?";
}

// A range, a choice of types or a non-UTF-8 charset requires raw bytes.
export function multipartContentKind(types: readonly string[]) {
  const [type] = types;

  if (
    type === undefined ||
    types.length !== 1 ||
    !validMedia(type, "request")
  ) {
    return "binary";
  }

  if ((mediaParameters(type).get("charset") ?? "utf-8") !== "utf-8") {
    return "binary";
  }

  if (isJsonMediaType(type)) {
    return "json";
  }

  return isTextPart(type) ? "string" : "binary";
}

export function unrestrictedPart(
  { branches, byItem = false }: MultipartDescriptor,
  name: string,
  repeated: boolean
): Part | undefined {
  for (const { fields } of branches ?? []) {
    const part = ownValue(fields, name);
    const encoding = part?.itemStyle ?? part;

    if (encoding?.style !== undefined) {
      const style = {
        style: encoding.style,
        explode: encoding.explode === true,
      };

      return {
        kind: "string",
        unrestricted: true,
        repeated,
        ...(byItem && repeated ? { itemStyle: style } : style),
      };
    }

    if (part?.contentTypes) {
      const { contentTypes } = part;

      return {
        kind: multipartContentKind(contentTypes),
        contentTypes,
        unrestricted: true,
        repeated,
      };
    }
  }

  return undefined;
}

function requestPart(
  descriptor: MultipartDescriptor,
  [name, value]: WireField,
  active: EvaluatedBranches | undefined
): Part | undefined {
  function select(form: MultipartDescriptor): Part | undefined {
    const part = partFor(form, name);

    if (part?.repeated === "optional") {
      const { repeated: _, ...single } = part;

      return Array.isArray(value) ? { ...single, repeated: true } : single;
    }

    if (part?.kind === "choice") {
      if (Array.isArray(value) || isJsonObject(value)) {
        return { ...part, kind: "json" };
      }

      if (isTextScalar(value)) {
        return {
          ...part,
          kind: isNumber(value) || isBigInt(value) ? "number" : "boolean",
        };
      }

      return { ...part, kind: "string" };
    }

    return part;
  }

  let result = select(descriptor);

  if (!descriptor.branches) {
    return result;
  }

  for (const branch of descriptor.branches) {
    if (active?.get(branch.id)?.has(name) !== true) {
      continue;
    }

    const part = select(branch);

    if (part) {
      result = commonPart(name, result, part);
    }
  }

  if (result?.unsupported === true) {
    throw new TypeError(`Unsupported multipart encoding for ${name}`);
  }

  return result ?? unrestrictedPart(descriptor, name, Array.isArray(value));
}

function partStyle(part: Part | undefined, value: WireField[1]) {
  if (part?.style !== "form") {
    return part?.style;
  }

  // Scalars and exploded arrays already use ordinary form entries.
  if (part.explode === false) {
    return isContainer(value) ? "form" : undefined;
  }

  return isRecord(value) ? "members" : undefined;
}

function wireKind(part: Part | undefined, value: WireField[1]) {
  if (part?.kind === "binaryOrText") {
    return isString(value) ? "string" : "binary";
  }

  if ((!part || part.unrestricted === true) && value instanceof Blob) {
    return "binary";
  }

  if (
    part?.unrestricted === true &&
    part.kind === "string" &&
    isTextScalar(value)
  ) {
    return isNumber(value) || isBigInt(value) ? "number" : "boolean";
  }

  return part?.kind ?? "string";
}

// Fetch and Blob convert strings to Unicode scalar values. HTML multipart
// serialisation also normalises line breaks in non-file entries.
export const scalarString = (text: string) =>
  text.replaceAll(/\p{Surrogate}/gu, "\uFFFD");

const multipartText = (text: string) =>
  scalarString(text).replaceAll(/\r\n?|\n/gu, "\r\n");

// Only walk values captured by the serialiser. Reading the caller's
// collections again could observe different getters or run toJSON twice.
function textProjection(value: WireField[1]): WireField[1] {
  if (isString(value)) {
    return multipartText(value);
  }

  if (!Array.isArray(value)) {
    return value;
  }

  const items: WireField[1][] = value;
  let changed: WireField[1][] | undefined;

  for (const [index, item] of items.entries()) {
    const next = textProjection(item);

    if (!Object.is(next, item)) {
      changed ??= [...items];
      changed[index] = next;
    }
  }

  return changed ?? items;
}

function styledProjection(name: string, value: WireField[1]): WireField[1] {
  if (!isRecord(value)) {
    return textProjection(value);
  }

  // Member names occur in a header or in a packed text value. Both
  // undergo HTML line break conversion before any header escaping.
  const keys = new Set<string>();
  const members: WireField[] = Object.entries(value);
  let changed = false;

  for (const entry of members) {
    const [key, item] = entry;

    entry[0] = multipartText(key);

    if (keys.has(entry[0])) {
      throw new TypeError(`Conflicting multipart field ${name}`);
    }

    keys.add(entry[0]);
    entry[1] = textProjection(item);
    changed ||= key !== entry[0] || !Object.is(item, entry[1]);
  }

  return changed ? Object.fromEntries(members) : value;
}

interface PartValue {
  value: WireField[1];
  wire: WireField[1];
}

// A quoted MIME field can contain HT and UTF-8, but no other C0 or DEL.
// Ordered and nested form names must survive without HTML normalisation.
export const validMultipartName = (value: string) =>
  !/[^\t\u0020-\u007E\u0080-\uD7FF\uE000-\u{10FFFF}]/u.test(value);

function quoteDisposition(value: string, mode: "html" | "mime") {
  const text = value.replaceAll(/[\r\n]/gu, encodeURIComponent);

  if (!validMultipartName(text)) {
    throw new TypeError("Invalid control character in multipart disposition");
  }

  if (mode === "mime") {
    return text.replaceAll(/["\\]/gu, "\\$&");
  }

  // HTML escapes only CR, LF and quotes. A final unpaired backslash
  // would consume the closing quote of the Content-Disposition parameter.
  if (/(?:^|[^\\])(?:\\\\)*\\$/u.test(text)) {
    throw new TypeError(
      "Native FormData cannot quote a trailing backslash in a multipart disposition"
    );
  }

  return text.replaceAll('"', "%22");
}

export type MultipartField = WireField & {
  file?: File;
  json?: ReturnType<typeof jsonField>;
  members?: MultipartField[];
};

export function multipartJson(field: MultipartField, label?: string) {
  field.json ??= jsonField(field[1], label);

  return field.json;
}

export function multipartMembers(field: MultipartField) {
  const [, value] = field;
  field.members ??= isJsonObject(value)
    ? Object.entries(value)
    : expandField(field);

  return field.members;
}

function appendValue(
  form: Pick<FormData, "append">,
  field: MultipartField,
  part?: Part
): PartValue {
  const [name, value] = field;
  const kind = wireKind(part, value);

  if (kind === "binary") {
    const file = multipartFile(field, part?.contentTypes);

    if (form instanceof FormData) {
      quoteDisposition(file.name, "html");
    }

    form.append(name, file);

    return { value: file, wire: file };
  }

  if (part?.itemStyles?.[0] !== undefined) {
    const item = collectionItem([name, value], part.itemStyles, true);
    form.append(name, item.text);

    return { value: item.value, wire: textProjection(item.value) };
  }

  if (kind === "json") {
    const type = part?.contentTypes?.[0] ?? jsonMedia;
    const json = multipartJson(field);
    form.append(name, new Blob([json.text], { type }), "");

    return { value: json.value, wire: json.value };
  }

  if (!isString(value) && !(part && isTextScalar(value))) {
    throw new TypeError(`No multipart representation for ${name}`);
  }

  const type = part?.contentTypes?.[0];
  const asBlob = type !== undefined && type !== plainText;

  const text = asBlob
    ? scalarString(scalarText(value))
    : multipartText(scalarText(value));

  if (asBlob) {
    form.append(name, new Blob([text], { type }), "");
  } else {
    form.append(name, text);
  }

  return { value, wire: isString(value) ? text : value };
}

function appendStyled(
  form: Pick<FormData, "append">,
  reserve: (key: string) => void,
  part: Part,
  field: WireField
) {
  const [name, value] = field;

  if (value instanceof Blob) {
    throw new TypeError(`Expected flat multipart values for ${name}`);
  }

  const result = formField(field, "formData", part);

  for (const key of new Set(result.pairs.map(([fieldName]) => fieldName))) {
    reserve(key);
  }

  for (const [key, item] of result.pairs) {
    form.append(key, item);
  }

  return result;
}

interface FramedMessage {
  body: Blob;
  type: string;
  value: WireField[1];
}

type MessageWriter = (
  descriptor: MultipartDescriptor | MultipartSequence,
  field: MultipartField,
  type: string
) => FramedMessage;

function multipartBody<T extends Pick<FormData, "append">>(
  form: T,
  descriptor: MultipartDescriptor,
  fields: MultipartField[],
  active: EvaluatedBranches | undefined,
  nestedBody: MessageWriter
) {
  const projected: WireField[] = [];
  let normalised: WireField[] | undefined;
  const names = new Set<string>();

  const selected: (Part | undefined)[] = [];
  const logical = new Set<string>();

  // Fetch percent-escapes form names. Nested MIME quoted strings preserve
  // distinct names such as a literal quote and the three characters %22.
  const reserve = (key: string) => {
    const escaped =
      form instanceof FormData
        ? quoteDisposition(multipartText(key), "html")
        : key;

    if (names.has(escaped)) {
      throw new TypeError(`Conflicting multipart field ${key}`);
    }

    names.add(escaped);
  };

  const capture = (
    name: string,
    part: Part | undefined,
    { value, wire }: PartValue
  ) => {
    // An exploded form object emits only its members. Deep object names
    // include the parent as well as the member.
    const key =
      partStyle(part, value) === "members" ? name : multipartText(name);

    if (logical.has(key)) {
      throw new TypeError(`Conflicting multipart field ${name}`);
    }

    logical.add(key);

    if (key !== name || !Object.is(value, wire)) {
      normalised ??= [...projected];
    }

    selected.push(part);
    projected.push([name, value]);
    normalised?.push([key, wire]);
  };

  function append(field: MultipartField, part?: Part): PartValue {
    const [name] = field;

    if (part?.itemStyle) {
      const item = namedItem(field, "formData", part.itemStyle);
      form.append(name, item.pair[1]);

      return { value: item.value, wire: styledProjection(name, item.value) };
    }

    if (part?.nested) {
      const encoded = nestedBody(
        part.nested,
        field,
        part.contentTypes?.[0] ?? multipart
      );

      form.append(name, new Blob([encoded.body], { type: encoded.type }), "");

      return { value: encoded.value, wire: encoded.value };
    }

    return appendValue(form, field, part);
  }

  for (const field of fields) {
    const [name, value] = field;

    if (value === undefined) {
      continue;
    }

    const part = requestPart(descriptor, field, active);

    if (part?.style !== undefined) {
      const result = appendStyled(form, reserve, part, field);

      if (result.pairs.length) {
        capture(name, part, {
          value: result.value,
          wire: styledProjection(name, result.value),
        });
      }
    } else if (part?.repeated === true) {
      const items = Array.isArray(value) ? multipartMembers(field) : [];

      if (!items.length) {
        throw new TypeError(
          `Expected at least one multipart value for ${name}`
        );
      }

      reserve(name);
      const parts = items.map((item) => append(item, part));
      const values = parts.map((item) => item.value);
      const changed = parts.some((item) => !Object.is(item.value, item.wire));

      capture(name, part, {
        value: values,
        wire: changed ? parts.map((item) => item.wire) : values,
      });
    } else {
      reserve(name);
      capture(name, part, append(field, part));
    }
  }

  return { body: form, projected, normalised, selected };
}

export const selectMedia = (
  descriptor: NonNullable<OperationDescriptor["body"]>,
  contentType: string | undefined,
  body: RequestInput["body"]
) => {
  const single =
    descriptor.media.length === 1 ? descriptor.media[0] : undefined;

  if (!descriptor.media.some(({ type }) => mediaType(type).includes("*"))) {
    const fixed =
      single ?? descriptor.media.find((item) => item.type === contentType);

    if (!fixed) {
      throw new TypeError("Choose a declared request contentType");
    }

    return {
      media: fixed,
      type: fixed.type,
      parameters: mediaParameters(fixed.type, "request"),
    };
  }

  const type =
    contentType === undefined && single && body instanceof Blob
      ? body.type
      : contentType;

  if (isString(type)) {
    const parameters = mediaParameters(type, "request");
    const selected = matchMedia(descriptor.media, type, parameters);

    if (selected) {
      const { media } = selected;
      const { binaryValidator } = media;

      return {
        media:
          binaryValidator && isBinaryMediaType(type)
            ? { ...media, validator: binaryValidator }
            : media,
        type,
        parameters,
      };
    }
  }

  throw new TypeError(
    "Choose a concrete request contentType matching a declared media type"
  );
};

export function encodedBody(
  body: RequestInput["body"],
  { type, media: declared, parameters }: ReturnType<typeof selectMedia>
) {
  const { validator, form, urlEncoded, type: declaredType } = declared;
  const encoding = bodyEncoding(type);
  const isUrlForm = encoding === "form";
  const untyped = !validator && !form && !urlEncoded;

  if (body instanceof Blob) {
    const rawRange =
      declared.rawRange === true ||
      (untyped && mediaType(declaredType).endsWith("/*"));

    if (encoding !== "text" && !rawRange) {
      throw new TypeError(`Invalid request body for ${type}`);
    }

    return { type, body };
  }

  // Blobs carry caller-supplied bytes. The client encodes text as UTF-8.
  if ((parameters.get("charset") ?? "utf-8") !== "utf-8") {
    throw new TypeError(`Unsupported request charset for ${type}`);
  }

  if (body instanceof URLSearchParams && untyped && isUrlForm) {
    return { type, body: body.toString() };
  }

  if (body instanceof FormData || body instanceof URLSearchParams) {
    throw new TypeError(`Invalid request body for ${type}`);
  }

  return null;
}

function validatedBranches(
  result: ReturnType<RuntimeValidator["safeParse"]> | undefined
) {
  validateInput(result, requestBodyLabel);

  return hasEvaluation(result?.data) ? result.data.branches : undefined;
}

export interface FormCapture {
  captureForm?(fields: MultipartField[], form: MultipartDescriptor): object;
}

function validatedForm(
  fields: MultipartField[],
  form: MultipartDescriptor,
  validator?: RuntimeValidator & FormCapture
) {
  const input = validator?.captureForm?.(fields, form);

  const active = validatedBranches(
    validator?.safeParse(input ?? Object.fromEntries(fields), jsonErrors)
  );

  return { fields, active };
}

export function validateBody(
  body: RequestInput["body"],
  { form, validator }: ReturnType<typeof selectMedia>["media"]
) {
  if (form && isJsonObject(body)) {
    return validatedForm(Object.entries(body), form, validator);
  }

  const active = validatedBranches(validator?.safeParse(body, jsonErrors));

  return { fields: null, active };
}

const isFormStyle = (style?: ParameterStyle) =>
  !style || style.style === "form";

// Encoding By Name applies the style to each captured item. For a
// primitive, both form explode settings produce an ordinary text part.
function itemStyleChanged(
  before: ParameterStyle | undefined,
  after: ParameterStyle | undefined,
  item: WireField[1]
) {
  if (isFormStyle(before) && isFormStyle(after) && !isContainer(item)) {
    return false;
  }

  return before?.style !== after?.style || before?.explode !== after?.explode;
}

function partHeaderLines(part: Part) {
  let result = "";

  for (const header of part.headers ?? []) {
    if ("value" in header) {
      result += `${header.name}: ${header.value}\r\n`;
    }
  }

  return result;
}

type FormValidators = SelectedMedia["media"]["formValidators"];

function formValidator(form: MultipartDescriptor, validators: FormValidators) {
  return form.scope === undefined
    ? undefined
    : validators?.[form.scope]?.validator;
}

function matchesProjectedFile(file: Blob, types?: readonly string[]) {
  if (!types) {
    return true;
  }

  // Fetch defaults an untyped file to application/octet-stream.
  // Ranges and choices still require a concrete type from the caller.
  if (!file.type) {
    return types.length === 1 && types[0] === octets;
  }

  return matchesFile(file.type, types);
}

function partChanged(
  before: Part | undefined,
  after: Part | undefined,
  value: WireField[1],
  validators: FormValidators
): boolean {
  if (before === after) {
    return false;
  }

  const style = partStyle(before, value);

  if (
    (before?.repeated === true) !== (after?.repeated === true) ||
    style !== partStyle(after, value) ||
    before?.itemStyles?.join(",") !== after?.itemStyles?.join(",")
  ) {
    return true;
  }

  if (style !== undefined) {
    return false;
  }

  // The outer MIME type does not identify the encoding of its children.
  // Walk only the projected values so unused fields, getters and toJSON
  // cannot change the comparison.
  function nestedChanged(
    left: MultipartDescriptor | MultipartSequence,
    right: MultipartDescriptor | MultipartSequence,
    projected: WireField[1]
  ): boolean {
    if (isOrdered(left) && isOrdered(right) && Array.isArray(projected)) {
      const items: WireField[1][] = projected;

      return items.some((item, index) => {
        const from = orderedPart(left, index);
        const to = right.prefix[index] ?? right.tail;

        if (
          !to ||
          from.name !== to.name ||
          partHeaderLines(from) !== partHeaderLines(to)
        ) {
          return true;
        }

        const body =
          from.name !== undefined && isRecord(item)
            ? ownValue(item, from.name)
            : item;

        return partChanged(from, to, body, validators);
      });
    }

    if (isOrdered(left) || isOrdered(right) || !isJsonObject(projected)) {
      return true;
    }

    function select(form: MultipartDescriptor) {
      const validator = formValidator(form, validators);

      const active = validatedBranches(
        validator?.safeParse(projected, jsonErrors)
      );

      return (field: WireField) => requestPart(form, field, active);
    }

    const from = select(left);
    const to = select(right);

    return Object.entries(projected).some((field) =>
      partChanged(from(field), to(field), field[1], validators)
    );
  }

  const from = before?.itemStyle;
  const to = after?.itemStyle;

  const changed = (item: WireField[1]) => {
    if (itemStyleChanged(from, to, item)) {
      return true;
    }

    if (from && to) {
      return false;
    }

    const kind = wireKind(before, item);

    if (kind !== wireKind(after, item)) {
      return true;
    }

    if (kind === "binary" && item instanceof Blob) {
      return !matchesProjectedFile(item, after?.contentTypes);
    }

    const fallback = kind === "json" ? jsonMedia : plainText;

    if (
      (before?.contentTypes?.[0] ?? fallback) !==
      (after?.contentTypes?.[0] ?? fallback)
    ) {
      return true;
    }

    return before?.nested && after?.nested
      ? nestedChanged(before.nested, after.nested, item)
      : false;
  };

  return Array.isArray(value) && before?.repeated === true
    ? value.some(changed)
    : changed(value);
}

function eventField(name: string, value: RequestInput["body"]) {
  if (value === undefined) {
    return "";
  }

  if (
    !isString(value) ||
    /[\r\n]/u.test(value) ||
    (name === "id" && value.includes("\0"))
  ) {
    throw new TypeError(`Invalid event ${name}`);
  }

  return `${name}: ${value}\n`;
}

function encodeEvent(value: RequestInput["body"]) {
  if (!isRecord(value)) {
    throw new TypeError("Expected an event object");
  }

  const data = ownValue(value, "data");
  const delay = ownValue(value, "retry");
  const retry = isBigInt(delay) ? Number(delay) : delay;

  if (!isString(data) || data.includes("\r")) {
    throw new TypeError("Expected string event data without carriage returns");
  }

  if (
    retry !== undefined &&
    (!isNumber(retry) || !Number.isSafeInteger(retry) || retry < 0)
  ) {
    throw new TypeError("Expected a non-negative safe integer for event retry");
  }

  const fields =
    eventField("id", ownValue(value, "id")) +
    eventField("event", ownValue(value, "event"));

  const retryField = retry === undefined ? "" : `retry: ${retry}\n`;

  return `${fields}${retryField}data: ${data.replaceAll("\n", "\ndata: ")}\n\n`;
}

function sequenceInput(
  body: RequestInput["body"],
  validator?: RuntimeValidator
) {
  if (!Array.isArray(body)) {
    throw new TypeError("Expected a sequence request body as an array");
  }

  const { length } = body;

  if (length > sequenceItemLimit) {
    throw new RangeError("Too many items in request sequence");
  }

  const items = Array.from({ length }, (_, index) =>
    arrayItem(body, index, requestBodyLabel)
  );

  validateInput(validator?.safeParse(items, jsonErrors), requestBodyLabel);

  return items;
}

export function sequenceRequest(
  body: RequestInput["body"],
  { media, type, parameters }: ReturnType<typeof selectMedia>
) {
  if ((parameters.get("charset") ?? "utf-8") !== "utf-8") {
    throw new TypeError(`Unsupported request charset for ${type}`);
  }

  const { sequence, itemValidator, validator } = media;
  const items = sequenceInput(body, validator);
  const encoder = new TextEncoder();
  const events = eventParser({ type, sequence: "sse" });
  const frames: string[] = [];
  const projected = sequenceBuffer(validator, itemValidator);
  let bytes = 0;

  for (const [index, value] of items.entries()) {
    const label = `request body item ${index}`;
    validateInput(itemValidator?.safeParse(value, jsonErrors), label);
    let frame: string;
    let wire: unknown;

    if (sequence === "sse") {
      frame = scalarString(encodeEvent(value));

      for (const line of frame.slice(0, -1).split("\n")) {
        wire = events(line);
      }
    } else {
      const json = jsonField(value, label);
      frame = `${sequence === "json-seq" ? "\u001E" : ""}${json.text}\n`;
      wire = json.value;
    }

    const size = encoder.encode(frame).byteLength;
    bytes += size;

    if (size > recordLimit || bytes > sequenceByteLimit) {
      throw new RangeError("Request sequence exceeds its size limit");
    }

    validateInput(projected.append(wire), label);
    frames.push(frame);
  }

  validateInput(projected.finish(), requestBodyLabel);

  return { type, body: frames.join("") };
}

function formDispositionLine(name: string, file?: File) {
  const filename = file
    ? `; filename="${quoteDisposition(file.name, "mime")}"`
    : "";

  return `Content-Disposition: form-data; name="${quoteDisposition(name, "mime")}"${filename}\r\n`;
}

function mimeMessage(type: string) {
  const boundary = crypto.randomUUID();
  const frames: Blob[] = [];
  const closing = `--${boundary}--\r\n`;
  let size = closing.length;

  function append(value: BlobPart, media: string, headers: string) {
    const frame = new Blob([
      `--${boundary}\r\n${headers}Content-Type: ${media}\r\n\r\n`,
      value,
      "\r\n",
    ]);

    size += frame.size;

    if (size > sequenceByteLimit || frames.length >= sequenceItemLimit) {
      throw new RangeError("Request sequence exceeds its size limit");
    }

    frames.push(frame);
  }

  function finish() {
    if (!frames.length) {
      throw new TypeError("Expected at least one multipart item");
    }

    return {
      body: new Blob([...frames, closing]),
      type: `${type}; boundary=${boundary}`,
    };
  }

  return { append, finish };
}

// Validate the whole form so omissions and wire conversions affect
// enclosing constraints as well as each field's own schema.
function checkedForm<T>(
  fieldSet: {
    body: T;
    projected: WireField[];
    normalised?: WireField[] | undefined;
    selected?: readonly (Part | undefined)[];
  },
  validator?: RuntimeValidator,
  form?: MultipartDescriptor,
  validators?: FormValidators
) {
  const check = (projection: WireField[]) => {
    const current = validatedBranches(
      validator?.safeParse(Object.fromEntries(projection), jsonErrors)
    );

    // Keep each field aligned with the part used to encode it, even
    // if normalisation selects another name or a different branch.
    if (form && fieldSet.selected) {
      for (const [index, field] of projection.entries()) {
        const [name, value] = field;
        const source = fieldSet.projected[index]?.[0] ?? name;
        const before = fieldSet.selected[index];
        const after = requestPart(form, field, current);

        // A renamed field with no applicable target encoding can keep
        // the part that was declared for the original name.
        if (!after && source !== name) {
          continue;
        }

        if (partChanged(before, after, value, validators)) {
          throw new TypeError(`Multipart representation changed for ${source}`);
        }
      }
    }
  };

  check(fieldSet.projected);

  if (fieldSet.normalised) {
    check(fieldSet.normalised);
  }

  return fieldSet.body;
}

function nestedForm(
  descriptor: MultipartDescriptor,
  field: MultipartField,
  type: string,
  nestedBody: MessageWriter,
  validators: FormValidators
) {
  if (!isJsonObject(field[1])) {
    throw new TypeError("Expected a nested form object");
  }

  const message = mimeMessage(type);

  function append(name: string, item: string | Blob) {
    if (!validMultipartName(name)) {
      throw new TypeError("Invalid nested multipart field name");
    }

    const file = item instanceof File ? item : undefined;
    const disposition = formDispositionLine(name, file);

    if (isString(item)) {
      message.append(multipartText(item), plainText, disposition);
    } else {
      message.append(item, item.type || octets, disposition);
    }
  }

  const validator = formValidator(descriptor, validators);

  const { fields, active } = validatedForm(
    multipartMembers(field),
    descriptor,
    validator
  );

  const form = multipartBody(
    { append },
    descriptor,
    fields,
    active,
    nestedBody
  );

  if (validator) {
    checkedForm(form, validator, descriptor, validators);
  }

  return {
    ...message.finish(),
    value: Object.fromEntries(form.normalised ?? form.projected),
  };
}

function mimeValue(part: Part, field: MultipartField, label: string) {
  const [, value] = field;
  const type = part.contentTypes?.[0];

  if (part.kind === "binary") {
    const file = multipartFile(field, part.contentTypes, label);

    return {
      body: file,
      type: file.type || octets,
      value: file,
    };
  }

  if (part.kind === "json") {
    const json = multipartJson(field, label);

    return {
      body: json.text,
      type: type ?? jsonMedia,
      value: json.value,
    };
  }

  if (!isString(value) && !isTextScalar(value)) {
    throw new TypeError(`Expected a text value for ${label}`);
  }

  const body = scalarString(scalarText(value));

  return {
    body,
    type: type ?? plainText,
    value: isString(value) ? body : value,
  };
}

export function orderedMembers(
  field: MultipartField,
  validator?: RuntimeValidator
) {
  field.members ??= sequenceInput(field[1], validator).map(
    (item, index): MultipartField => [`request body item ${index}`, item]
  );

  return field.members;
}

function writeSequence(
  descriptor: MultipartSequence,
  field: MultipartField,
  type: string,
  nestedBody: MessageWriter,
  {
    validator,
    itemValidator,
  }: Pick<SelectedMedia["media"], "validator" | "itemValidator"> = {}
): FramedMessage {
  const items = orderedMembers(field, validator);
  const message = mimeMessage(type);
  const projected = sequenceBuffer(validator, itemValidator);

  for (const [index, member] of items.entries()) {
    const part = orderedPart(descriptor, index);
    const [label, item] = member;
    validateInput(itemValidator?.safeParse(item, jsonErrors), label);
    let target = member;
    const { name } = part;

    if (name !== undefined) {
      const entries = isJsonObject(item) ? multipartMembers(member) : [];

      const [entry] = entries;

      if (entries.length !== 1 || !entry || entry[0] !== name) {
        throw new TypeError(`Expected only ${name} for ${label}`);
      }

      target = entry;
    }

    const encoded = part.nested
      ? nestedBody(part.nested, target, part.contentTypes?.[0] ?? multipart)
      : mimeValue(part, target, label);

    const file =
      target[1] instanceof File && encoded.value instanceof File
        ? encoded.value
        : undefined;

    const disposition =
      name === undefined ? "" : formDispositionLine(name, file);

    const wire = name === undefined ? encoded.value : { [name]: encoded.value };
    validateInput(projected.append(wire), label);
    message.append(
      encoded.body,
      encoded.type,
      disposition + partHeaderLines(part)
    );
  }

  const result = message.finish();
  validateInput(projected.finish(), requestBodyLabel);

  return { ...result, value: projected.values };
}

function nestedWriter({ formValidators }: SelectedMedia["media"]) {
  const write: MessageWriter = (descriptor, field, type) => {
    if (isOrdered(descriptor)) {
      return writeSequence(descriptor, field, type, write);
    }

    return nestedForm(descriptor, field, type, write, formValidators);
  };

  return write;
}

export type SelectedMedia = ReturnType<typeof selectMedia>;

export function orderedRequest(
  body: RequestInput["body"],
  selected: SelectedMedia,
  ordered: MultipartSequence
) {
  const error = orderedMediaError(selected.media.type, selected.type);

  if (error) {
    throw error;
  }

  if (selected.parameters.has("boundary")) {
    throw new TypeError("The client sets the multipart boundary");
  }

  return writeSequence(
    ordered,
    [requestBodyLabel, body],
    selected.type,
    nestedWriter(selected.media),
    selected.media
  );
}

export function multipartRequest(
  fields: WireField[],
  selected: SelectedMedia,
  form: MultipartDescriptor,
  active: EvaluatedBranches | undefined
): Payload {
  const {
    type,
    parameters,
    media: { validator },
  } = selected;

  const separator = type.indexOf(";");

  if (parameters.has("boundary")) {
    throw new TypeError("Fetch sets the multipart boundary");
  }

  return {
    type: null,
    parameters: separator === -1 ? "" : type.slice(separator),
    body: checkedForm(
      multipartBody(
        new FormData(),
        form,
        fields,
        active,
        nestedWriter(selected.media)
      ),
      validator,
      form,
      selected.media.formValidators
    ),
  };
}

export function urlFormRequest(fields: WireField[], selected: SelectedMedia) {
  const {
    type,
    media: { validator, urlEncoded },
  } = selected;

  const { body, projected } = urlEncodedBody(fields, urlEncoded);
  validatedBranches(
    validator?.safeParse(Object.fromEntries(projected), jsonErrors)
  );

  return { type, body };
}
