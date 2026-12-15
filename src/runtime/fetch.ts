import * as z from "zod/mini";

export type SecurityRequirement = Readonly<Record<string, readonly string[]>>;

type OAuthFlow = Readonly<{
  scopes: Readonly<Record<string, string>>;
  refreshUrl?: string;
}>;

type TokenFlow = OAuthFlow & Readonly<{ tokenUrl: string }>;

type OAuthFlows = Readonly<{
  implicit?: OAuthFlow & Readonly<{ authorizationUrl: string }>;
  password?: TokenFlow;
  clientCredentials?: TokenFlow;
  authorizationCode?: TokenFlow & Readonly<{ authorizationUrl: string }>;
  deviceAuthorization?: TokenFlow &
    Readonly<{ deviceAuthorizationUrl: string }>;
}>;

/** @public */
export type SecurityScheme = Readonly<
  { deprecated: boolean; description?: string } & (
    | { type: "apiKey"; name: string; in: "header" | "query" | "cookie" }
    | { type: "http"; scheme: string; bearerFormat?: string }
    | { type: "mutualTLS" }
    | { type: "oauth2"; flows: OAuthFlows; oauth2MetadataUrl?: string }
    | { type: "openIdConnect"; openIdConnectUrl: string }
  )
>;

type ParameterStyle = Readonly<{
  style?: string;
  explode?: boolean;
  itemStyles?: readonly string[];
  allowReserved?: boolean;
}>;

export type ParameterDescriptor = ParameterStyle & {
  name: string;
  required: boolean;
  encoding?: "json";
  textContent?: boolean;
} & (
    | {
        in: "path" | "query" | "header" | "cookie";
        cookieStyle?: "form" | "cookie";
      }
    | {
        in: "querystring";
        content: "json" | "text" | { urlEncoded: FormEncodings };
      }
  );

type FormCodec = ParameterStyle | "json" | "text";

export type FormEncodings = Readonly<
  Record<string, FormCodec | { item: FormCodec }>
>;

type Part = Readonly<{
  kind: "string" | "number" | "boolean" | "json" | "binary" | "multipart";
  nested?: MultipartDescriptor | MultipartSequence;
  headers?: readonly (
    | { name: string; value: string }
    | { name: string; required: boolean; index: number }
  )[];
  name?: string;
  deferred?: boolean;
  unsupported?: boolean;
  unrestricted?: boolean;
  repeated?: boolean;
  itemStyle?: ParameterStyle;
  prefixKinds?: readonly ("json" | "string")[];
  contentTypes?: readonly string[];
  style?: string;
  explode?: boolean;
  itemStyles?: readonly string[];
}>;

type PartSelector = { pattern: string } | { except: readonly string[] };

type MultipartFields = Readonly<{
  fields: Readonly<Record<string, Part>>;
  overrides?: Readonly<Record<string, readonly Part[]>>;
  additional?: Part;
  rules?: readonly (PartSelector & Part)[];
}>;

export type MultipartDescriptor = MultipartFields &
  Readonly<{
    branches?: readonly (MultipartFields & { id: string })[];
    scope?: number;
    repeatUnknown?: boolean;
    tagged?: {
      name: string;
      alternatives: readonly {
        values: readonly string[];
        form: MultipartFields;
      }[];
    };
  }>;

export type MultipartSequence = Readonly<{
  prefix: readonly Part[];
  tail?: Part;
}>;

interface ParsedPart {
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly arrayBuffer: ArrayBuffer;
}

type MultipartParser = (
  stream: ReadableStream<Uint8Array>,
  options: {
    boundary: string;
    maxParts?: number;
    maxFileSize?: number;
    maxTotalSize?: number;
  }
) => AsyncIterable<ParsedPart>;

interface MultipartReader<Parser = MultipartParser, Validator = z.ZodMiniType> {
  parse: Parser;
  headerValidators?: readonly { validator?: Validator }[];
}

interface MediaValidation<Validator> {
  validator?: Validator;
  itemValidator?: Validator;
  formValidators?: readonly { validator?: Validator }[];
  sequence?: "sse" | "jsonl" | "ndjson" | "json-seq";
  complete?: boolean;
}

export interface OperationDescriptor<
  Validator = z.ZodMiniType,
  Parser = MultipartParser,
> {
  method: string;
  path: string;
  operationId: string;
  server?: string;
  parameters: readonly (ParameterDescriptor & { validator?: Validator })[];
  security: readonly SecurityRequirement[];
  securitySchemes?: Readonly<Record<string, SecurityScheme>>;
  body?: {
    required: boolean;
    media: readonly (MediaValidation<Validator> & {
      type: string;
      form?: MultipartDescriptor;
      ordered?: MultipartSequence;
      urlEncoded?: FormEncodings;
    })[];
  };
  responses: readonly {
    status: string;
    media: readonly (MediaValidation<Validator> & {
      type: string;
      binary?: boolean;
      events?: "text" | "json";
      urlEncoded?: MultipartDescriptor;
      form?: MultipartDescriptor & MultipartReader<Parser, Validator>;
      ordered?: MultipartSequence & MultipartReader<Parser, Validator>;
    })[];
  }[];
}

/** @public */
export interface SecurityContext {
  operationId: string;
  method: string;
  url: URL;
  security: readonly SecurityRequirement[];
  securitySchemes?: Readonly<Record<string, SecurityScheme>>;
}

/** @public */
export type Credentials = Readonly<
  Record<
    string,
    {
      headers?: Readonly<Record<string, string>>;
      query?: Readonly<Record<string, string>>;
      cookies?: Readonly<Record<string, string>>;
    }
  >
>;

/** @public */
export interface ClientOptions {
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  authorize?: (context: SecurityContext) => Credentials | Promise<Credentials>;
  applyCookies?: (
    url: URL,
    cookies: Readonly<Record<string, string | readonly string[]>>,
    headers: Headers,
    cookieHeader?: string
  ) => void | Promise<void>;
}

/** @public */
export interface CallOptions {
  signal?: AbortSignal;
}

/** @public */
export type SequenceItems<Whole, Item> = Whole extends readonly unknown[]
  ? { [Index in keyof Whole]: Whole[Index] & Item }
  : Whole & Item[];

/** @public */
export interface ServerEvent<T> {
  event: string;
  id: string;
  data: T;
}

/** @public */
export interface Decoded<M extends string, T> {
  kind: "decoded";
  contentType: M;
  data: T;
}

/** @public */
export interface HttpCase<K extends string | null, S extends number, B> {
  match: K;
  status: S;
  ok: boolean;
  headers: Headers;
  body:
    | B
    | { kind: "untyped"; data: unknown }
    | { kind: "invalid"; cause: unknown };
}

interface RequestInput {
  path?: object;
  query?: unknown;
  headers?: object;
  cookies?: object;
  body?: unknown;
  contentType?: string;
}

const isString = <T>(value: T): value is T & string =>
  typeof value === "string";

const isRecord = <T>(value: T): value is T & object =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isContainer = (value: DecodedBody["data"]): value is object =>
  Array.isArray(value) || isRecord(value);

const isNumber = <T>(value: T): value is T & number =>
  typeof value === "number";

const isBigInt = <T>(value: T): value is T & bigint =>
  typeof value === "bigint";

const isTextScalar = <T>(value: T): value is T & (number | bigint | boolean) =>
  isNumber(value) || isBigInt(value) || value === true || value === false;

const supportsRawJson = (
  json: JSON
): json is JSON & { rawJSON: (text: string) => object } =>
  "rawJSON" in json && typeof json.rawJSON === "function";

// Zod inspects constructor when formatting type errors on non-plain objects.
const jsonErrors = {
  error(issue: z.core.$ZodRawIssue) {
    if (
      issue.code !== "invalid_type" ||
      !isJsonObject(issue.input) ||
      Object.getPrototypeOf(issue.input) === Object.prototype
    ) {
      return null;
    }

    const { customError, localeError } = z.config();

    return (
      customError?.(issue) ??
      localeError?.({ ...issue, input: {} }) ??
      "Invalid input"
    );
  },
};

function parseValue<T>(
  schema: z.ZodMiniType<T>,
  value: RequestInput["body"],
  context: z.core.ParsePayload,
  key?: string | number | string[]
): T {
  const result = schema.safeParse(value, jsonErrors);

  if (result.success) {
    return result.data;
  }

  const prefix = key === undefined || Array.isArray(key) ? key : [key];

  for (const issue of result.error.issues) {
    const payload = { input: issue.input };
    const path = prefix === undefined ? issue.path : [...prefix, ...issue.path];
    context.issues.push(Object.assign(payload, { ...issue, path }));
  }

  return z.NEVER;
}

const validation = {
  int64: false,
  collectItems: false,
  collectProperties: false,
  sharedInt64: false,
};

const validationLimit = Symbol("Validation limit");

let activeDepth = 0;
let checks = 0;
let reuses = 0;
let snapshotFields = 0;
let activeOffsets: ReadonlyMap<z.ZodMiniType, number> | undefined;

type Scalar = null | boolean | string | number | bigint;

interface ScalarResult {
  input: Scalar;
  output: Scalar;
  depth: number;
}

let scalarResults: Map<z.ZodMiniType, ScalarResult> | null = null;

function checkValidation(depth: number, work = 1) {
  if (depth > 512) {
    throw new TypeError("Validation exceeds the maximum nesting depth.", {
      cause: validationLimit,
    });
  }

  if (!activeDepth) {
    return;
  }

  checks += work;

  if (checks > 1_000_000) {
    throw new TypeError("Validation exceeds the maximum number of checks.", {
      cause: validationLimit,
    });
  }
}

export function jsonDecimalRatio(value: number) {
  const [decimal = "", exponent = "0"] = String(value).split("e");
  const [whole = "", fraction = ""] = decimal.split(".");
  const power = Number(exponent) - fraction.length;

  return {
    numerator: BigInt(whole + fraction) * 10n ** BigInt(Math.max(power, 0)),
    denominator: 10n ** BigInt(Math.max(-power, 0)),
  };
}

export function multipleOf(divisor: number) {
  const step = jsonDecimalRatio(divisor);

  return z.check<number>(({ value, issues }) => {
    const { numerator, denominator } = jsonDecimalRatio(value);
    const scaledValue = numerator * step.denominator;
    const scaledDivisor = denominator * step.numerator;

    if (scaledValue % scaledDivisor !== 0n) {
      issues.push({
        code: "not_multiple_of",
        origin: "number",
        input: value,
        divisor,
        continue: true,
      });
    }
  });
}

const int64Probes = new WeakSet<object>();

const isInt64Probe = (value: DecodedBody["data"]) =>
  (Array.isArray(value) || isRecord(value)) && int64Probes.has(value);

// Keep the token until validation determines whether this field is an int64.
class JsonNumber {
  // Exclusions and exclusive unions compare candidates against the same JSON token.
  static token(
    value: RequestInput["body"],
    probe = false,
    depth = 0
  ): RequestInput["body"] {
    const token = JsonNumber.copy(value, probe, depth);

    if (probe && token !== value && (Array.isArray(token) || isRecord(token))) {
      int64Probes.add(token);
    }

    return token;
  }

  private static copy(
    value: RequestInput["body"],
    probe: boolean,
    depth: number
  ): RequestInput["body"] {
    if (
      isBigInt(value) ||
      (probe && isNumber(value) && Number.isSafeInteger(value))
    ) {
      return new JsonNumber(Number(value), String(value));
    }

    if (probe && value instanceof JsonNumber && value.shared === undefined) {
      return new JsonNumber(value.value, value.source);
    }

    if (!validation.int64 || !(Array.isArray(value) || isRecord(value))) {
      return value;
    }

    if (value instanceof JsonNumber || value instanceof Blob) {
      return value;
    }

    checkValidation(depth);

    const items: unknown[] | undefined = Array.isArray(value)
      ? value
      : undefined;

    let copy: object | undefined;

    for (const [key, item] of Object.entries(value)) {
      const token = JsonNumber.token(item, probe, depth + 1);

      if (!Object.is(token, item)) {
        copy ??= items ? [...items] : { ...value };
        Object.defineProperty(copy, key, { value: token });
      }
    }

    return copy ?? value;
  }

  static oneOf(members: z.ZodMiniType[]) {
    const choices = z.xor(
      members.map((schema) =>
        z.pipe(
          schema,
          z.transform((data) => ({ schema, data }))
        )
      )
    );

    return z.transform((value, context) => {
      if (isInt64Probe(value)) {
        return value;
      }

      const token = JsonNumber.token(value);
      const match = parseValue(choices, token, context);

      if (context.issues.length) {
        return z.NEVER;
      }

      return Object.is(value, token)
        ? match.data
        : parseValue(match.schema, value, context);
    });
  }

  static readonly number = <T>(value: T) =>
    value instanceof JsonNumber ? value.value : value;

  static numeric(ordinary: z.ZodMiniType, exact?: z.ZodMiniType) {
    if (!validation.int64 || !validation.sharedInt64) {
      return z.pipe(z.transform(JsonNumber.number), ordinary);
    }

    return z.transform((value, context) => {
      if (value instanceof JsonNumber && value.shared !== undefined) {
        return exact ? parseValue(exact, value.shared, context) : value.shared;
      }

      const number = JsonNumber.number(value);

      return isInt64Probe(value)
        ? number
        : parseValue(ordinary, number, context);
    });
  }

  static int64(value: RequestInput["body"]) {
    if (value instanceof JsonNumber) {
      return value.shared ?? value.integer();
    }

    return isNumber(value) && Number.isSafeInteger(value)
      ? BigInt(value)
      : value;
  }

  readonly value: number;
  readonly source: string;
  readonly shared: bigint | undefined;

  constructor(value: number, source: string, shared?: bigint) {
    this.value = value;
    this.source = source;
    this.shared = shared;
  }

  integer() {
    const [mantissa = "", exponent = "0"] = this.source.split(/[Ee]/u);
    const [whole = "", fraction = ""] = mantissa.split(".");
    const negative = whole.startsWith("-");
    const digits = (whole.replace("-", "") + fraction).replace(/^0+/u, "");

    if (!digits) {
      return 0n;
    }

    const end = digits.length + Number(exponent) - fraction.length;

    // Reject fractions and bound the expansion before constructing a bigint.
    if (end <= 0 || end > 19 || /[1-9]/u.test(digits.slice(end))) {
      return null;
    }

    const magnitude = BigInt(digits.slice(0, end).padEnd(end, "0"));

    return negative ? -magnitude : magnitude;
  }
}

function reviveNumber(
  _key: string,
  value: DecodedBody["data"],
  context?: { source?: string }
) {
  if (!isNumber(value) || !Number.isInteger(value)) {
    return value;
  }

  const source = context?.source;

  if (
    source !== undefined &&
    (!Number.isSafeInteger(value) || /[.Ee]/u.test(source))
  ) {
    return new JsonNumber(value, source);
  }

  return value;
}

// JSON.parse visits children recursively when given a reviver. Count only
// structural delimiters, leaving the syntax itself to the native parser.
function checkJsonDepth(text: string) {
  let quoted = false;
  let depth = 0;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];

    if (char === '"') {
      quoted = !quoted;
    } else if (quoted) {
      if (char === "\\") {
        index += 1;
      }
    } else if (char === "[" || char === "{") {
      depth += 1;
      checkValidation(depth);
    } else if (char === "]" || char === "}") {
      depth -= 1;
    }
  }
}

function parseJson(text: string) {
  if (validation.int64 && text.length > 1024) {
    checkJsonDepth(text);
  }

  const data: unknown = JSON.parse(
    text,
    validation.int64 ? reviveNumber : undefined
  );

  return data;
}

function stringifyJson(value: RequestInput["body"]) {
  const depths = new WeakMap<object, number>();
  let repeated = 0;

  return JSON.stringify(
    value,
    function encode(
      this: RequestInput["body"],
      _key: string,
      item: RequestInput["body"]
    ) {
      if (item instanceof Blob) {
        throw new TypeError("Cannot serialise a Blob as JSON");
      }

      if (isContainer(item) && isContainer(this)) {
        const depth = (depths.get(this) ?? 0) + 1;
        checkValidation(depth);

        if (depths.has(item)) {
          repeated += 1;

          if (repeated > 1_000_000) {
            throw new TypeError(
              "JSON exceeds the maximum number of repeated values."
            );
          }
        }

        depths.set(item, depth);
      }

      if (!isBigInt(item)) {
        return item;
      }

      if (!supportsRawJson(JSON)) {
        throw new TypeError("Serialising bigint requires JSON.rawJSON");
      }

      return JSON.rawJSON(String(item));
    }
  );
}

type WireField = [name: string, value: unknown];

const encodeValue = (text: string) =>
  encodeURIComponent(text).replaceAll(
    /[!'()*]/gu,
    (char) => `%${char.codePointAt(0)?.toString(16).toUpperCase()}`
  );

// Form decoders treat &, = and + as syntax even with allowReserved.
const encodeParameter = (item: string, allowReserved = false) =>
  allowReserved
    ? item.replaceAll(/[^!$'()*,/:;?@%]+|%(?![\da-f]{2})/giu, encodeValue)
    : encodeValue(item);

const hasOwnKey = <T extends object>(
  source: T,
  key: string
): key is keyof T & string => Object.hasOwn(source, key);

function ownValue<T extends object, K extends string>(
  source: T | undefined,
  key: K
): (K extends keyof T ? T[K] : unknown) | undefined;
function ownValue<T extends object>(source: T | undefined, key: string) {
  return source && hasOwnKey(source, key) ? source[key] : undefined;
}

// An annotation belongs to one successful parse, even when other branches
// or repeated calls receive the same input object.
const evaluated = Symbol("evaluated properties");
const indices = Symbol("evaluated items");

interface ArrayEvaluation {
  data: unknown[];
  [indices]: true | Set<number>;
}

const hasIndices = (result: DecodedBody["data"]): result is ArrayEvaluation =>
  isRecord(result) && indices in result;

type EvaluatedBranches = ReadonlyMap<string, ReadonlySet<string>>;

interface ObjectEvaluation {
  data: object;
  [evaluated]: Set<string>;
  branches?: EvaluatedBranches;
}

const hasEvaluation = (
  result: DecodedBody["data"]
): result is ObjectEvaluation => isRecord(result) && evaluated in result;

function mergedIndices(
  projections: DecodedBody["data"][]
): ArrayEvaluation[typeof indices] {
  const matched = new Set<number>();

  for (const projection of projections) {
    if (hasIndices(projection)) {
      if (projection[indices] === true) {
        return true;
      }

      for (const index of projection[indices]) {
        matched.add(index);
      }
    }
  }

  return matched;
}

function mergeEvaluations(
  data: DecodedBody["data"],
  projections: DecodedBody["data"][]
) {
  if (validation.collectItems && Array.isArray(data)) {
    return { data, [indices]: mergedIndices(projections) };
  }

  if (!validation.collectProperties || !isJsonObject(data)) {
    return data;
  }

  const keys = new Set<string>();
  let branches: Map<string, ReadonlySet<string>> | undefined;

  for (const projection of projections) {
    if (hasEvaluation(projection)) {
      for (const name of projection[evaluated]) {
        keys.add(name);
      }

      if (projection.branches) {
        branches ??= new Map();

        for (const [id, names] of projection.branches) {
          branches.set(id, names);
        }
      }
    }
  }

  return { data, [evaluated]: keys, ...(branches && { branches }) };
}

function withBranch(
  result: ObjectEvaluation,
  id: string,
  names: ReadonlySet<string>
) {
  return { ...result, branches: new Map(result.branches).set(id, names) };
}

/** Record which form branch succeeded during this parse. @public */
export function formBranch(schema: z.ZodMiniType, id: string) {
  return z.pipe(
    schema,
    z.transform((result) =>
      hasEvaluation(result) ? withBranch(result, id, result[evaluated]) : result
    )
  );
}

/** @public */
export function evaluatedProperties(
  schema: z.ZodMiniType,
  ignored: string[] = []
) {
  if (!validation.collectProperties) {
    return schema;
  }

  return z.pipe(
    schema,
    z.transform((data) => {
      if (!isRecord(data)) {
        return data;
      }

      const keys = new Set(Object.keys(data));

      for (const name of ignored) {
        keys.delete(name);
      }

      return { data, [evaluated]: keys };
    })
  );
}

const isJsonObject = (value: DecodedBody["data"]): value is object =>
  isRecord(value) && !(value instanceof JsonNumber || value instanceof Blob);

/** @public */
export function propertyNames(schema: z.ZodMiniType) {
  return z.transform((value, context) => {
    if (isJsonObject(value)) {
      parseValue(schema, Object.keys(value), context);
    }

    return value;
  });
}

/** @public */
export function dependentSchema(name: string, schema: z.ZodMiniType) {
  return z.transform((value, context) =>
    isJsonObject(value) &&
    !isInt64Probe(value) &&
    Object.prototype.propertyIsEnumerable.call(value, name)
      ? parseValue(schema, value, context)
      : value
  );
}

/** @public */
export function dependentRequired(name: string, required: string[]) {
  return z.transform((value, context) => {
    if (
      !isJsonObject(value) ||
      !Object.prototype.propertyIsEnumerable.call(value, name)
    ) {
      return value;
    }

    for (const key of required) {
      if (!Object.prototype.propertyIsEnumerable.call(value, key)) {
        context.issues.push({
          code: "custom",
          path: [key],
          input: value,
          message: `Required when ${name} is present`,
        });
      }
    }

    return value;
  });
}

/** @public */
export function evaluatedItems(schema: z.ZodMiniType, count: number | true) {
  if (!validation.collectItems) {
    return schema;
  }

  return z.pipe(
    schema,
    z.transform((data) => {
      if (!Array.isArray(data)) {
        return data;
      }

      if (count === true || count >= data.length) {
        return { data, [indices]: true };
      }

      const matched = new Set<number>();

      for (let index = 0; index < count; index += 1) {
        matched.add(index);
      }

      return { data, [indices]: matched };
    })
  );
}

/** @public */
export function containsItems(
  schema: z.ZodMiniType,
  min: number,
  max = Infinity
) {
  return z.transform((value, context) => {
    if (!Array.isArray(value)) {
      return value;
    }

    const items: unknown[] = value;
    const data: unknown[] = validation.int64 ? [] : items;
    const matched = validation.collectItems ? new Set<number>() : undefined;
    let count = 0;

    for (let index = 0; index < items.length; index += 1) {
      const result = schema.safeParse(
        JsonNumber.token(items[index]),
        jsonErrors
      );

      if (result.success) {
        count += 1;
        matched?.add(index);

        if (validation.int64) {
          data[index] = result.data;
        }
      }
    }

    if (count < min || count > max) {
      context.issues.push({
        code: "custom",
        input: value,
        message: "Array does not satisfy the contains count",
      });
    }

    return matched ? { data, [indices]: matched } : data;
  });
}

/** @public */
export function unevaluatedItems(
  schema: z.ZodMiniType,
  remaining: z.ZodMiniType
) {
  return z.transform((value, context) => {
    const result = parseValue(schema, value, context);

    if (context.issues.length || !Array.isArray(value)) {
      return result;
    }

    const evaluation = hasIndices(result) ? result : undefined;
    const matched = evaluation?.[indices];

    if (matched === true) {
      return result;
    }

    const items: unknown[] = value;
    const data: unknown[] = [];

    for (let index = 0; index < items.length; index += 1) {
      data[index] =
        matched?.has(index) === true
          ? evaluation?.data[index]
          : parseValue(remaining, items[index], context, index);
    }

    return { data, [indices]: true };
  });
}

function uniqueKey(value: DecodedBody["data"], depth = 0): string {
  checkValidation(depth);

  if (value instanceof JsonNumber) {
    return String(value.integer() ?? value.value);
  }

  if (Array.isArray(value)) {
    const items: unknown[] = value;
    const keys: string[] = [];

    for (let index = 0; index < items.length; index += 1) {
      keys[index] = uniqueKey(items[index], depth + 1);
    }

    return `[${keys.join(",")}]`;
  }

  if (isRecord(value)) {
    const names = Object.keys(value);
    names.sort();

    const keys = names.map(
      (key) =>
        `${JSON.stringify(key)}:${uniqueKey(ownValue(value, key), depth + 1)}`
    );

    return `{${keys.join(",")}}`;
  }

  return isBigInt(value) ? String(value) : JSON.stringify(value);
}

/** @public */
export function uniqueItems() {
  return z.transform((value, context) => {
    if (!Array.isArray(value) || value.length < 2) {
      return value;
    }

    const items: unknown[] = value;
    const seen = new Set<string | null>();

    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      const key = item instanceof Blob ? null : uniqueKey(item);

      if (seen.has(key)) {
        context.issues.push({
          code: "custom",
          path: [index],
          input: value,
          message:
            key === null
              ? "Cannot compare binary items for uniqueness"
              : "Duplicate array item",
        });
        break;
      }

      seen.add(key);
    }

    return items;
  });
}

/** @public */
export function unevaluatedProperties(
  schema: z.ZodMiniType,
  remaining: z.ZodMiniType,
  id?: string
) {
  return z.transform((value, context) => {
    const result = parseValue(schema, value, context);

    if (context.issues.length || !isJsonObject(value) || isInt64Probe(value)) {
      return result;
    }

    const data = hasEvaluation(result) ? { ...result.data } : {};
    const keys = hasEvaluation(result) ? result[evaluated] : new Set<string>();
    const names = Object.keys(value);
    const matched = new Set<string>();

    for (const name of names) {
      if (!keys.has(name)) {
        matched.add(name);
        const item = ownValue(value, name);

        Object.defineProperty(data, name, {
          value: parseValue(remaining, item, context, name),
          enumerable: true,
        });
      }
    }

    const evaluation = {
      ...(hasEvaluation(result) && result),
      data,
      [evaluated]: new Set(names),
    };

    return id === undefined ? evaluation : withBranch(evaluation, id, matched);
  });
}

const accessorInputs = new WeakSet<object>();

// Zod strips undeclared fields. Apply only the int64 conversions it selected.
function decodedData(
  data: DecodedBody["data"],
  projections: DecodedBody["data"][],
  conflicts?: Set<number> | "share",
  depth = 0
): DecodedBody["data"] {
  if (!validation.int64 || data instanceof Blob) {
    return data;
  }

  const integer = projections.find(isBigInt);

  if (integer !== undefined) {
    if (conflicts === "share") {
      return new JsonNumber(Number(integer), String(integer), integer);
    }

    if (conflicts && !(data instanceof JsonNumber && data.shared === integer)) {
      for (const [index, projection] of projections.entries()) {
        if (isNumber(projection)) {
          conflicts.add(index);
        }
      }
    }

    return integer;
  }

  if (data instanceof JsonNumber) {
    return conflicts === "share" ? data : data.value;
  }

  if (Array.isArray(data)) {
    checkValidation(depth);

    const arrays: (DecodedBody["data"][] | undefined)[] = projections.map(
      (projection) => {
        if (hasIndices(projection)) {
          return projection.data;
        }

        return Array.isArray(projection) ? projection : undefined;
      }
    );

    return data.map((item, index) =>
      decodedData(
        item,
        arrays.map((array) => array?.[index]),
        conflicts,
        depth + 1
      )
    );
  }

  if (isRecord(data)) {
    checkValidation(depth);

    const objects = projections.map((projection) => {
      if (hasEvaluation(projection)) {
        return projection.data;
      }

      return isRecord(projection) ? projection : undefined;
    });

    const deferred = accessorInputs.has(data);

    return Object.fromEntries(
      Object.keys(data).map((key) => {
        if (deferred && Object.getOwnPropertyDescriptor(data, key)?.get) {
          return [key, undefined];
        }

        return [
          key,
          decodedData(
            ownValue(data, key),
            objects.map((object) => ownValue(object, key)),
            conflicts,
            depth + 1
          ),
        ];
      })
    );
  }

  return data;
}

function shareRequiredInt64(schema: z.ZodMiniType) {
  if (!validation.int64) {
    return schema;
  }

  return z.pipe(
    z.transform((value) => {
      if (isInt64Probe(value)) {
        return value;
      }

      const probe = JsonNumber.token(value, true);

      if (probe === value) {
        return value;
      }

      const result = schema.safeParse(probe, jsonErrors);

      return result.success
        ? decodedData(value, [result.data], "share")
        : value;
    }),
    schema
  );
}

/** @public */
export function conditionalSchema(
  condition: z.ZodMiniType,
  then: z.ZodMiniType,
  otherwise: z.ZodMiniType
) {
  return z.transform((value, context) => {
    if (isInt64Probe(value)) {
      return value;
    }

    const match = condition.safeParse(JsonNumber.token(value), jsonErrors);

    if (!match.success) {
      return parseValue(otherwise, value, context);
    }

    const projections = [match.data, parseValue(then, value, context)];

    return mergeEvaluations(decodedData(value, projections), projections);
  });
}

const acceptanceOnlyInputs = new WeakSet<object>();

function copyForAcceptanceCheck(
  value: DecodedBody["data"],
  depth = 0
): DecodedBody["data"] {
  if (!isContainer(value) || value instanceof Blob) {
    return value;
  }

  checkValidation(depth);

  const copy = Array.isArray(value)
    ? value.map((item) => copyForAcceptanceCheck(item, depth + 1))
    : Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          copyForAcceptanceCheck(item, depth + 1),
        ])
      );

  acceptanceOnlyInputs.add(copy);

  return copy;
}

const rejectedMergeByFirstMatch = new WeakMap<object, DecodedBody["data"]>();

/** Combine int64 conversions from matching anyOf branches. @public */
export function anyOfSchema(members: z.ZodMiniType[]) {
  if (
    !validation.int64 &&
    !validation.collectProperties &&
    !validation.collectItems
  ) {
    return z.union(members);
  }

  // Keep Zod's first success and union diagnostics. Only the remaining
  // alternatives can contribute further conversions.
  const choices = z.union(
    members.map((schema, index) =>
      z.pipe(
        schema,
        z.transform((data) => ({ index, data }))
      )
    )
  );

  return z.transform((value, context) => {
    if (isInt64Probe(value)) {
      return value;
    }

    const match = parseValue(choices, value, context);

    if (context.issues.length) {
      return z.NEVER;
    }

    if (isBigInt(match.data) || !(isNumber(value) || isContainer(value))) {
      return match.data;
    }

    const collect = Array.isArray(value)
      ? validation.collectItems
      : validation.collectProperties;

    if (
      !collect &&
      (!validation.int64 ||
        (isContainer(value) && acceptanceOnlyInputs.has(value)))
    ) {
      return match.data;
    }

    const projections = [match.data];

    for (const schema of members.slice(match.index + 1)) {
      const result = schema.safeParse(value, jsonErrors);

      if (result.success) {
        projections.push(result.data);
      }
    }

    if (projections.length === 1) {
      return match.data;
    }

    const conflicts = new Set<number>();
    const merged = decodedData(value, projections, conflicts);

    const mergedMatchesAnyBranch =
      conflicts.size < projections.length ||
      choices.safeParse(copyForAcceptanceCheck(merged)).success;

    if (mergedMatchesAnyBranch) {
      return mergeEvaluations(merged, projections);
    }

    const first = mergeEvaluations(
      decodedData(value, [match.data]),
      projections
    );

    if (isContainer(first)) {
      rejectedMergeByFirstMatch.set(first, merged);
    }

    return first;
  });
}

function restoreNumberAtIssuePath(
  merged: DecodedBody["data"],
  value: DecodedBody["data"],
  issue: z.core.$ZodIssue,
  path = issue.path
): DecodedBody["data"] {
  const [key, ...rest] = path;

  if (key === undefined) {
    if (issue.code === "invalid_union" && isContainer(merged)) {
      const branchesWithNestedIssues = issue.errors.filter((errors) =>
        errors.some((error) => error.path.length > 0)
      );

      if (branchesWithNestedIssues.length === 1) {
        for (const child of branchesWithNestedIssues.flat()) {
          restoreNumberAtIssuePath(merged, value, child);
        }
      }
    }

    const original = JsonNumber.number(value);

    return isBigInt(merged) && isNumber(original) ? original : merged;
  }

  const name = String(key);

  if (
    isContainer(merged) &&
    hasOwnKey(merged, name) &&
    isContainer(value) &&
    hasOwnKey(value, name)
  ) {
    const item = restoreNumberAtIssuePath(
      merged[name],
      value[name],
      issue,
      rest
    );

    Object.defineProperty(merged, name, { value: item });
  }

  return merged;
}

const isScalar = (value: DecodedBody["data"]): value is Scalar =>
  value === null || isTextScalar(value) || isString(value);

function previousScalar(target: z.ZodMiniType, value: Scalar) {
  const previous = scalarResults?.get(target);

  if (
    !previous ||
    activeDepth > previous.depth ||
    !Object.is(previous.input, value)
  ) {
    return null;
  }

  reuses += 1;

  if (reuses > 1_000_000) {
    throw new TypeError(
      "Validation exceeds the maximum number of reused results.",
      {
        cause: validationLimit,
      }
    );
  }

  return previous;
}

function validationCost(depth: number, cachedValidator: z.ZodMiniType | null) {
  return (
    depth - ((cachedValidator && activeOffsets?.get(cachedValidator)) ?? 0)
  );
}

function parseModel(
  schema: z.ZodMiniType,
  value: DecodedBody["data"],
  context: z.core.ParsePayload
) {
  const copies = new WeakMap<object, object>();
  const accessors: [object, string][] = [];
  let changed = false;

  function read(source: DecodedBody["data"], depth = 0): DecodedBody["data"] {
    if (!isContainer(source) || source instanceof Blob) {
      return source;
    }

    const previous = copies.get(source);

    if (previous) {
      return previous;
    }

    checkValidation(depth, 0);
    const keys = Object.keys(source);
    // Input inspection covers both fresh checks and scalar reuse.
    snapshotFields += keys.length;

    if (snapshotFields > 2_000_000) {
      throw new TypeError(
        "Validation exceeds the maximum number of input fields.",
        {
          cause: validationLimit,
        }
      );
    }

    const array = Array.isArray(source);
    const copy = array ? [] : {};

    if (array) {
      Reflect.set(copy, "length", source.length);
    }

    copies.set(source, copy);
    changed ||=
      Object.getPrototypeOf(source) !==
        (array ? Array.prototype : Object.prototype) ||
      Object.getOwnPropertyNames(source).length !== keys.length + Number(array);

    function set(key: string, item: DecodedBody["data"]) {
      Object.defineProperty(copy, key, {
        configurable: true,
        enumerable: true,
        writable: true,
        value: item,
      });
    }

    for (const key of keys) {
      const field: { value?: unknown } | undefined =
        Object.getOwnPropertyDescriptor(source, key);

      if (field && "value" in field) {
        set(key, read(field.value, depth + 1));
        continue;
      }

      changed = true;
      accessorInputs.add(copy);
      accessors.push([copy, key]);
      Object.defineProperty(copy, key, {
        configurable: true,
        enumerable: true,
        get() {
          const item = read(ownValue(source, key), depth + 1);
          set(key, item);

          return item;
        },
      });
    }

    return copy;
  }

  const snapshot = read(value);
  const input = changed ? snapshot : value;
  const parsed = parseValue(schema, input, context);

  if (context.issues.length) {
    return z.NEVER;
  }

  // An unread accessor can still contribute to required or dependent keys.
  for (const [copy, key] of accessors) {
    if (Object.getOwnPropertyDescriptor(copy, key)?.get) {
      Object.defineProperty(copy, key, { writable: true });
    }
  }

  return decodedData(input, [parsed]);
}

/** @public */
export function boundedSchema(
  schema: z.ZodMiniType,
  depth: number,
  cachedValidator: z.ZodMiniType | null,
  offsets?: ReadonlyMap<z.ZodMiniType, number>
) {
  const publicModel = cachedValidator === null;

  return z.transform((value, context) => {
    const root = activeDepth === 0;
    const boundary = root || publicModel;

    if (root) {
      checks = 0;
      reuses = 0;
      snapshotFields = 0;
    }

    const parent = activeOffsets;
    const cost = validationCost(depth, cachedValidator);
    activeDepth += cost;
    activeOffsets = offsets;

    const saved = scalarResults;

    if (publicModel) {
      scalarResults = null;
    }

    try {
      const scalar = isScalar(value) && !z.config().customError;

      const previous =
        !publicModel && scalar ? previousScalar(cachedValidator, value) : null;

      if (previous) {
        return previous.output;
      }

      checkValidation(activeDepth);

      if (publicModel) {
        return parseModel(schema, value, context);
      }

      const start = checks;
      const parsed = parseValue(schema, value, context);

      if (context.issues.length) {
        return z.NEVER;
      }

      if (scalar && checks > start && isScalar(parsed)) {
        scalarResults ??= new Map();
        scalarResults.set(cachedValidator, {
          input: value,
          output: parsed,
          depth: activeDepth,
        });
      }

      return parsed;
    } catch (error) {
      if (
        !boundary ||
        !(error instanceof TypeError) ||
        error.cause !== validationLimit
      ) {
        throw error;
      }

      context.issues.push({
        code: "custom",
        message: error.message,
        input: value,
      });

      return z.NEVER;
    } finally {
      activeOffsets = parent;
      activeDepth -= cost;

      if (boundary) {
        scalarResults = saved;
      }
    }
  });
}

/** Public schemas keep the same additional fields and conversions as Fetch. @public */
export function modelSchema<T>(schema: z.ZodMiniType): z.ZodMiniType<T>;
export function modelSchema(schema: z.ZodMiniType) {
  return boundedSchema(schema, 1, null);
}

/** @public */
export function allOfSchema(...schemas: z.ZodMiniType[]) {
  return z.transform((value, context) => {
    const projections = schemas.map((schema) =>
      parseValue(schema, value, context)
    );

    if (context.issues.length) {
      return z.NEVER;
    }

    if (isContainer(value) && acceptanceOnlyInputs.has(value)) {
      return mergeEvaluations(value, projections);
    }

    const conflicts =
      schemas.length > 1 && validation.int64 && !isInt64Probe(value)
        ? new Set<number>()
        : undefined;

    let merged = decodedData(value, projections, conflicts);

    if (!conflicts || conflicts.size === 0) {
      return mergeEvaluations(merged, projections);
    }

    const candidate = copyForAcceptanceCheck(merged);

    const issues = schemas
      .filter((_, index) => conflicts.has(index))
      .flatMap((schema) => schema.safeParse(candidate).error?.issues ?? []);

    if (!issues.length) {
      return mergeEvaluations(merged, projections);
    }

    const alternatives = projections
      .filter(isContainer)
      .map((projection) => rejectedMergeByFirstMatch.get(projection))
      .filter(isContainer);

    if (alternatives.length) {
      const combined = decodedData(value, [merged, ...alternatives]);

      for (const issue of issues) {
        restoreNumberAtIssuePath(combined, value, issue);
      }

      const input = copyForAcceptanceCheck(combined);

      if (schemas.every((schema) => schema.safeParse(input).success)) {
        return mergeEvaluations(combined, projections);
      }
    }

    for (const issue of issues) {
      merged = restoreNumberAtIssuePath(merged, value, issue);
    }

    if (!Object.is(merged, value)) {
      const replacement = copyForAcceptanceCheck(merged);

      for (const schema of schemas) {
        parseValue(schema, replacement, context);
      }
    }

    return context.issues.length
      ? z.NEVER
      : mergeEvaluations(merged, projections);
  });
}

/** Check supplied positions before a tuple with rest can pad its suffix. @public */
export function tuplePrefix(min: number, prefixLength: number) {
  return z.transform((value, context) => {
    if (!Array.isArray(value)) {
      return value;
    }

    const items: unknown[] = value;
    const end = Math.min(items.length, prefixLength);

    for (let index = min; index < end; index += 1) {
      const item = items[index];

      if (item === undefined) {
        context.issues.push({ code: "custom", path: [index], input: item });
      }
    }

    return items;
  });
}

/** @public */
export function objectSchema(schema: z.ZodMiniType) {
  const declared =
    schema instanceof z.ZodMiniObject && !schema.def.catchall
      ? Object.keys(schema.shape)
      : undefined;

  const input = z.transform((value, context) => {
    if (value instanceof Blob) {
      context.issues.push({
        code: "invalid_type",
        expected: "object",
        input: value,
      });

      return z.NEVER;
    }

    const data = JsonNumber.number(value);

    if (!isRecord(data)) {
      return data;
    }

    // Expose only JSON keys without invoking getters for undeclared fields.
    const fields = { __proto__: null };

    if (declared) {
      for (const key of declared) {
        if (Object.prototype.propertyIsEnumerable.call(data, key)) {
          Reflect.set(fields, key, ownValue(data, key));
        }
      }

      return fields;
    }

    for (const key of Object.keys(data)) {
      Object.defineProperty(fields, key, {
        enumerable: true,
        get: () => ownValue(data, key),
      });
    }

    return fields;
  });

  return z.pipe(input, schema);
}

/** @public */
export function patternProperties(
  declared: z.ZodMiniType,
  patterns: [RegExp, z.ZodMiniType][],
  additional?: z.ZodMiniType
) {
  return z.transform((value, context) => {
    const parsed = parseValue(declared, value, context);

    if (context.issues.length || !isRecord(parsed) || !isRecord(value)) {
      return z.NEVER;
    }

    for (const [key, item] of Object.entries(value)) {
      if (Object.hasOwn(parsed, key)) {
        continue;
      }

      const matches = patterns.flatMap(([pattern, schema]) =>
        pattern.test(key) ? [schema] : []
      );

      const check =
        matches.length > 1
          ? shareRequiredInt64(allOfSchema(...matches))
          : (matches[0] ?? additional);

      if (check) {
        Object.defineProperty(parsed, key, {
          value: parseValue(check, item, context, key),
          enumerable: true,
        });
      }
    }

    return parsed;
  });
}

/** Zod skips __proto__ in objects and dictionaries. Validate it as an own property. @public */
export function withPrototypeField(
  schema: z.ZodMiniType,
  field: z.ZodMiniType,
  required: boolean
) {
  return z.transform((value, context) => {
    const parsed = parseValue(schema, value, context);

    if (context.issues.length || !isRecord(value) || !isRecord(parsed)) {
      return parsed;
    }

    const present = Object.hasOwn(value, "__proto__");

    if (!present && !required) {
      return parsed;
    }

    const item = ownValue(value, "__proto__");
    const checked = field.safeParse(item, jsonErrors);

    if (!present || !checked.success) {
      context.issues.push({ code: "custom", path: ["__proto__"], input: item });

      return z.NEVER;
    }

    return { ...parsed, ["__proto__"]: checked.data };
  });
}

/** @public */
export function dictionarySchema(levels: number, leaf: z.ZodMiniType) {
  const item = z.unknown();

  const dictionary = objectSchema(
    withPrototypeField(z.catchall(z.object({}), item), item, false)
  );

  return z.transform((value, context) => {
    const root = parseValue(dictionary, value, context);

    if (!isJsonObject(root) || context.issues.length) {
      return z.NEVER;
    }

    const frames = [{ data: root, keys: Object.keys(root).values() }];
    const path: string[] = [];

    for (let frame = frames.at(-1); frame; frame = frames.at(-1)) {
      const key = frame.keys.next();

      if (key.done === true) {
        frames.pop();
        continue;
      }

      path.length = frames.length - 1;
      path.push(key.value);
      checkValidation(path.length);

      const input = ownValue(frame.data, key.value);
      const validator = path.length === levels ? leaf : dictionary;
      const start = context.issues.length;
      const parsed = parseValue(validator, input, context, path);

      if (context.issues.length === start) {
        Object.defineProperty(frame.data, key.value, { value: parsed });

        if (path.length < levels && isJsonObject(parsed)) {
          frames.push({ data: parsed, keys: Object.keys(parsed).values() });
        }
      } else {
        checkValidation(
          path.length,
          path.length * (context.issues.length - start)
        );

        const proto = path.indexOf("__proto__");

        if (proto !== -1) {
          context.issues.length = start;
          context.issues.push({
            code: "custom",
            input,
            path: path.slice(0, proto + 1),
          });
          frames.length = proto + 1;
        }
      }
    }

    return root;
  });
}

const delimiter = (style = "simple", raw = false) => {
  switch (style) {
    case "pipeDelimited": {
      return raw ? "|" : "%7C";
    }

    case "spaceDelimited": {
      return raw ? " " : "%20";
    }

    case "tabDelimited": {
      return raw ? "\t" : "%09";
    }

    default: {
      return ",";
    }
  }
};

function arrayItem(value: readonly unknown[], index: number, name: string) {
  const item = ownValue(value, String(index));

  if (item === undefined) {
    throw new TypeError(`Missing array item for ${name}`);
  }

  return item;
}

const expandField = (field: WireField): WireField[] => {
  const [name, value] = field;

  if (!Array.isArray(value)) {
    return [field];
  }

  // Ignore overridden iterators.
  return Array.from({ length: value.length }, (_, index): WireField => [
    name,
    arrayItem(value, index, name),
  ]);
};

interface CollectionItem {
  text: string;
  value: unknown;
}

// Escape URI leaves before joining them. Keep the same values for form validation.
function collectionItem(
  [name, value]: WireField,
  styles: readonly string[],
  raw: boolean,
  depth = 0
): CollectionItem {
  const style = styles[depth];

  if (style === undefined) {
    if (!isString(value) && !isTextScalar(value)) {
      throw new TypeError(`Expected a scalar item for ${name}`);
    }

    const text = String(value);

    return { text: raw ? text : encodeValue(text), value };
  }

  if (!Array.isArray(value)) {
    throw new TypeError(`Expected an array item for ${name}`);
  }

  const members = expandField([name, value]).map((entry) =>
    collectionItem(entry, styles, raw, depth + 1)
  );

  return {
    text: members.map((member) => member.text).join(delimiter(style, raw)),
    value: members.map((member) => member.value),
  };
}

function jsonText(value: WireField[1], label: string) {
  const text = stringifyJson(value);

  if (text === undefined) {
    throw new TypeError(`Invalid ${label}`);
  }

  return text;
}

const requestBodyLabel = "request body";

function jsonField(value: WireField[1], label = requestBodyLabel) {
  const text = jsonText(value, label);

  return { text, value: parseJson(text) };
}

function textField(
  [name, value]: WireField,
  textOnly: boolean
): CollectionItem {
  if (value === null) {
    throw new TypeError(`Cannot encode null in ${name} without JSON`);
  }

  if (isContainer(value)) {
    if (textOnly) {
      throw new TypeError(`Expected text for form field ${name}`);
    }

    return jsonField(value, `field ${name}`);
  }

  return {
    text:
      isString(value) || isBigInt(value)
        ? String(value)
        : (stringifyJson(value) ?? "undefined"),
    value,
  };
}

function checkStyleValues(
  [name, value]: WireField,
  style: string | undefined,
  entries: WireField[]
) {
  if (
    style !== "deepObject" &&
    style !== "spaceDelimited" &&
    style !== "pipeDelimited"
  ) {
    return;
  }

  if (
    !(isRecord(value) || (style !== "deepObject" && Array.isArray(value))) ||
    entries.some(
      ([, item]) => item !== undefined && !isString(item) && !isTextScalar(item)
    )
  ) {
    throw new TypeError(`Expected flat ${style} values for ${name}`);
  }
}

function parameterFields(
  field: WireField,
  encoding: ParameterStyle | Part | "text" | undefined,
  location: ParameterDescriptor["in"] | "formData",
  flat = false
) {
  const [name, value] = field;
  const styled = isRecord(encoding);
  const isObject = styled && isRecord(value);

  const entries: WireField[] = isObject
    ? Object.entries(value)
    : expandField(field);

  const itemStyles = styled ? encoding.itemStyles : undefined;
  const raw = location !== "query" && location !== "path";
  const omit = isObject || (location !== "path" && location !== "header");

  const textOnly =
    flat || encoding === "text" || (styled && "kind" in encoding);

  if (styled && !itemStyles) {
    checkStyleValues(field, encoding.style, entries);
  }

  // Read each member once for both the wire and the second validation.
  const members = entries.map((entry) => {
    const item =
      itemStyles?.[0] === undefined
        ? textField(entry, textOnly)
        : collectionItem(entry, itemStyles, raw);

    return { key: entry[0], ...item };
  });

  const present = omit
    ? members.filter((item) => item.value !== undefined)
    : members;

  const projected = Array.isArray(value)
    ? members.map((item) => item.value)
    : members[0]?.value;

  return {
    name,
    isObject,
    escaped: !raw && itemStyles?.[0] !== undefined,
    fields: present.map(({ key, text }): [string, string] => [key, text]),
    projected: isObject
      ? Object.fromEntries(present.map((item) => [item.key, item.value]))
      : projected,
  };
}

// RFC 6570 §3.2.1 omits the equals sign for empty pairs outside form expansion.
const nonFormPair = (name: string, text: string) =>
  text === "" ? name : `${name}=${text}`;

const simpleParameter = (
  { in: location, style, explode = false, allowReserved }: ParameterDescriptor,
  { name, isObject, fields, escaped }: ReturnType<typeof parameterFields>
) => {
  const encode = (text: string) => {
    if (location !== "path" || escaped) {
      return text;
    }

    return allowReserved === true
      ? text.replaceAll(/[^!$&'()*+,;=:@%]+|%(?![\da-f]{2})/giu, encodeValue)
      : encodeValue(text);
  };

  const matrix = style === "matrix";
  const label = style === "label";

  if (matrix && explode) {
    return fields
      .map(([key, item]) => `;${nonFormPair(encode(key), encode(item))}`)
      .join("");
  }

  const parts = isObject
    ? fields.flatMap(([key, item]) =>
        explode
          ? [nonFormPair(encode(key), encode(item))]
          : [encode(key), encode(item)]
      )
    : fields.map(([, item]) => encode(item));

  const text = parts.join(
    label && explode ? "." : delimiter(style, location === "header")
  );

  if (matrix) {
    return `;${nonFormPair(encode(name), text)}`;
  }

  return label ? `.${text}` : text;
};

const namedParameters = (
  {
    in: location,
    style = "form",
    explode = style === "form" || style === "cookie",
    allowReserved = false,
  }: ParameterStyle & {
    in: ParameterDescriptor["in"] | "formData";
  },
  { name, isObject, fields, escaped }: ReturnType<typeof parameterFields>
): [string, string][] => {
  const raw = location === "cookie" || location === "formData";

  const encode = (item: string) =>
    raw || escaped ? item : encodeParameter(item, allowReserved);

  if (isObject) {
    if (style === "deepObject") {
      return fields.map(([key, item]) => [`${name}[${key}]`, encode(item)]);
    }

    if (explode) {
      return fields.map(([key, item]) => [key, encode(item)]);
    }

    return [
      [
        name,
        fields
          .flatMap(([key, item]) => [encode(key), encode(item)])
          .join(delimiter(style, raw)),
      ],
    ];
  }

  const items = fields.map(([, item]) => encode(item));

  if (explode) {
    return items.map((item) => [name, item]);
  }

  return [[name, items.join(delimiter(style, raw))]];
};

const appendPath = (url: URL, path: string) => {
  const suffix = path.replace(/^\//u, "").replaceAll("\\", "%5C");

  if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/iu.test(suffix)) {
    throw new TypeError("A dot segment would change the request path");
  }

  url.pathname = `${url.pathname.replace(/\/$/u, "")}/${suffix}`;
};

const appendQuery = (url: URL, pairs: string[]) => {
  if (pairs.length) {
    url.search += (url.search ? "&" : "?") + pairs.join("&");
  }
};

const validateInput = (
  result: ReturnType<z.ZodMiniType["safeParse"]> | undefined,
  label: string
) => {
  if (result && !result.success) {
    throw new TypeError(`Invalid ${label}`, { cause: result.error });
  }
};

function requestJson(
  value: RequestInput["body"],
  validator: z.ZodMiniType | undefined,
  label: string
) {
  const text = jsonText(value, label);

  // Getters and toJSON can change a value after input validation.
  validateInput(validator?.safeParse(parseJson(text)), label);

  return text;
}

function requestParameter(
  parameter: OperationDescriptor["parameters"][number],
  value: WireField[1]
): ReturnType<typeof parameterFields> | undefined {
  const { name, in: location, required, encoding, validator } = parameter;

  if (value !== undefined) {
    const label = `${location} parameter ${name}`;
    validateInput(validator?.safeParse(value, jsonErrors), label);

    const item =
      encoding === "json" ? requestJson(value, validator, label) : value;

    if (item !== null) {
      if (
        parameter.textContent === true &&
        !isString(item) &&
        !isTextScalar(item)
      ) {
        throw new TypeError(`Expected text for ${label}`);
      }

      const expanded = parameterFields([name, item], parameter, location);

      if (isContainer(item)) {
        validateInput(
          validator?.safeParse(expanded.projected, jsonErrors),
          label
        );
      }

      if (expanded.fields.length) {
        return expanded;
      }
    }
  }

  if (required || location === "path") {
    throw new TypeError(`Missing ${location} parameter ${name}`);
  }

  return undefined;
}

type CookiePair = [string, string];

function cookiePair(key: string, value: string): CookiePair {
  // RFC 6265 §4.1.1 permits one pair of quotes around the same cookie-octets.
  const inner =
    value.length >= 2 && value.startsWith('"') && value.endsWith('"')
      ? value.slice(1, -1)
      : value;

  if (
    !cookieName.test(key) ||
    /[^\u0021\u0023-\u002B\u002D-\u003A\u003C-\u005B\u005D-\u007E]/u.test(inner)
  ) {
    throw new TypeError(`Cannot encode cookie parameter ${key}`);
  }

  return [key, value];
}

function encodeCookie(
  parameter: Exclude<ParameterDescriptor, { in: "querystring" }>,
  key: string,
  text: string
): CookiePair {
  if (parameter.cookieStyle === "form") {
    const value =
      parameter.allowReserved === true
        ? text.replaceAll(
            /[^!#$&'()*+/=?:@[\]%]+|%(?![\da-f]{2})/giu,
            encodeValue
          )
        : encodeValue(text);

    return cookiePair(encodeValue(key), value);
  }

  return parameter.cookieStyle === "cookie"
    ? cookiePair(key, text)
    : [key, text];
}

// RFC 9110 §5.5 permits space and tab only inside an HTTP field value.
const invalidHeaderValue = /^[ \t]|[ \t]$|[^\t\u0020-\u007E\u0080-\u00FF]/u;

// URL.search returns "" for both an omitted query and a trailing question mark.
const wholeSearch = (url: URL) =>
  url.search || (url.href.split("#", 1)[0]?.endsWith("?") === true ? "?" : "");

function requestUrl(base: string, whole: boolean) {
  if (!/^https?:\/\//iu.test(base)) {
    throw new TypeError(
      "Provide an absolute HTTP(S) baseUrl for this operation"
    );
  }

  const url = new URL(base);

  if (whole && wholeSearch(url)) {
    throw new TypeError(
      "Cannot combine a querystring parameter with a base URL query"
    );
  }

  return url;
}

const buildRequest = (
  base: string,
  operation: OperationDescriptor,
  input: RequestInput
) => {
  const querystring = operation.parameters.find((p) => p.in === "querystring");
  const url = requestUrl(base, querystring !== undefined);
  const headers = new Headers();
  const cookies: CookiePair[] = [];

  const orderedCookies = operation.parameters.some(
    (p) => p.in === "cookie" && p.cookieStyle !== undefined
  );

  const query: string[] = [];
  const queryValue = querystring ? undefined : input.query;

  const fields = {
    path: input.path,
    header: input.headers,
    query: isContainer(queryValue) ? queryValue : undefined,
    cookie: input.cookies,
  };

  let { path } = operation;

  for (const parameter of operation.parameters.filter(
    (p) => p.in !== "querystring"
  )) {
    const { in: location, name } = parameter;
    const field = requestParameter(parameter, ownValue(fields[location], name));

    if (!field) {
      continue;
    }

    if (location === "path") {
      path = path.replaceAll(`{${name}}`, () =>
        simpleParameter(parameter, field)
      );
    } else if (location === "header") {
      const value = simpleParameter(parameter, field);

      if (invalidHeaderValue.test(value)) {
        throw new TypeError(`Cannot encode header parameter ${name}`);
      }

      headers.set(name, value);
    } else if (location === "cookie") {
      for (const [key, text] of namedParameters(parameter, field)) {
        cookies.push(encodeCookie(parameter, key, text));
      }
    } else {
      for (const [key, text] of namedParameters(parameter, field)) {
        query.push(`${encodeValue(key)}=${text}`);
      }
    }
  }

  appendPath(url, path);
  appendQuery(url, query);

  return { url, cookies, headers, orderedCookies, querystring };
};

async function awaitHook<T>(pending: T | Promise<T>, signal?: AbortSignal) {
  if (!signal) {
    return await pending;
  }

  let abort: (() => void) | undefined;

  try {
    // oxlint-disable-next-line promise/avoid-new -- AbortSignal only exposes cancellation as an event.
    const result = await new Promise<T | undefined>((resolve, reject) => {
      abort = () => {
        resolve(undefined);
      };

      if (signal.aborted) {
        abort();
      } else {
        signal.addEventListener("abort", abort, { once: true });
      }

      Promise.resolve(pending).then(resolve).catch(reject);
    });

    signal.throwIfAborted();

    return result;
  } finally {
    if (abort) {
      signal.removeEventListener("abort", abort);
    }
  }
}

function resolvedSchemes(
  base: string,
  schemes: Readonly<Record<string, SecurityScheme>>
) {
  const endpoint = (value: string) => {
    const url = new URL(value, base);

    if (url.protocol !== "https:" || url.username || url.password) {
      throw new TypeError(
        "Authentication endpoints require HTTPS without credentials"
      );
    }

    return url.href;
  };

  function resolve(scheme: SecurityScheme): SecurityScheme {
    if (scheme.type === "openIdConnect") {
      return { ...scheme, openIdConnectUrl: endpoint(scheme.openIdConnectUrl) };
    }

    if (scheme.type !== "oauth2") {
      return scheme;
    }

    const flows = Object.fromEntries(
      Object.entries<OAuthFlow>(scheme.flows).map(([name, flow]) => {
        const urls: Record<string, string> = {};

        for (const [key, value] of Object.entries(flow)) {
          if (isString(value)) {
            urls[key] = endpoint(value);
          }
        }

        return [name, { ...flow, ...urls }];
      })
    );

    return {
      ...scheme,
      flows,
      ...(scheme.oauth2MetadataUrl !== undefined && {
        oauth2MetadataUrl: endpoint(scheme.oauth2MetadataUrl),
      }),
    };
  }

  return Object.fromEntries(
    Object.entries(schemes).map(([name, scheme]) => [name, resolve(scheme)])
  );
}

function securityContext(
  base: string,
  url: URL,
  { method, operationId, security, securitySchemes }: OperationDescriptor
): SecurityContext {
  return {
    method,
    url,
    operationId,
    security,
    ...(securitySchemes && {
      securitySchemes: resolvedSchemes(base, securitySchemes),
    }),
  };
}

const authorizeRequest = async (
  config: ClientOptions,
  context: SecurityContext,
  { headers, querystring }: ReturnType<typeof buildRequest>,
  signal?: AbortSignal
) => {
  const alternatives = context.security.map((requirement) =>
    Object.keys(requirement)
  );

  const authCookies = new Map<string, string>();

  if (!alternatives.some((names) => names.length)) {
    return authCookies;
  }

  const credentials =
    (await awaitHook(config.authorize?.(context) ?? {}, signal)) ?? {};

  for (const names of alternatives.filter((group) => group.length)) {
    const schemes = names.map((name) => ownValue(credentials, name));

    const complete = schemes.every(
      (scheme) =>
        scheme !== undefined &&
        [scheme.headers, scheme.query, scheme.cookies].some((values) =>
          Object.values(values ?? {}).some(Boolean)
        )
    );

    if (!complete) {
      continue;
    }

    const query: string[] = [];

    for (const scheme of schemes) {
      for (const [name, value] of Object.entries(scheme?.headers ?? {})) {
        headers.set(name, value);
      }

      for (const [name, value] of Object.entries(scheme?.query ?? {})) {
        query.push(`${encodeValue(name)}=${encodeValue(value)}`);
      }

      for (const [name, value] of Object.entries(scheme?.cookies ?? {})) {
        authCookies.set(name, value);
      }
    }

    if (querystring && query.length) {
      throw new TypeError(
        "Cannot combine a querystring parameter with query credentials"
      );
    }

    appendQuery(context.url, query);

    return authCookies;
  }

  if (alternatives.every((names) => names.length)) {
    throw new TypeError(`Missing credentials for ${context.operationId}`);
  }

  return authCookies;
};

function applyCookies(
  config: ClientOptions,
  { cookies, orderedCookies, url, headers }: ReturnType<typeof buildRequest>,
  credentials: Map<string, string>
): void | Promise<void> {
  if (!cookies.length && !credentials.size) {
    return undefined;
  }

  if (!config.applyCookies) {
    throw new TypeError("Provide applyCookies to send cookie parameters");
  }

  const values = new Map<string, string | string[]>();
  const pairs: CookiePair[] = [];

  for (const [name, value] of cookies) {
    const previous = values.get(name);

    if (previous === undefined) {
      values.set(name, value);
    } else if (isString(previous)) {
      values.set(name, [previous, value]);
    } else {
      previous.push(value);
    }

    if (orderedCookies && !credentials.has(name)) {
      pairs.push([name, value]);
    }
  }

  for (const [name, value] of credentials) {
    values.set(name, value);

    if (orderedCookies) {
      pairs.push(cookiePair(name, value));
    }
  }

  const grouped = Object.fromEntries(values);

  if (orderedCookies) {
    const header = pairs.map(([key, value]) => `${key}=${value}`).join("; ");

    return config.applyCookies(url, grouped, headers, header);
  }

  return config.applyCookies(url, grouped, headers);
}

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

const contentTypeHeader = "content-type";
const multipart = "multipart/form-data";
const plainText = "text/plain";
const jsonMedia = "application/json";
const octets = "application/octet-stream";

// RFC 9110 §5.6.2 and §5.6.4. A quoted-pair can escape a quote or backslash.
const token = /[\dA-Za-z!#$%&'*+.^_\u0060|~-]+/u.source;
const cookieName = new RegExp(`^${token}$`, "u");
const qdtext = /[\t !\u0023-\u005B\u005D-\u007E\u0080-\u00FF]/u.source;
const quotedPair = /\\[\t\u0020-\u007E\u0080-\u00FF]/u.source;
const quotedValue = `"(?:${qdtext}|${quotedPair})*"`;

const httpParameter = `${token}=(?:${token}|${quotedValue})`;

const requestMedia = new RegExp(
  `^${token}/${token}(?:[ \\t]*;[ \\t]*${httpParameter})*$`,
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

const mediaParameter =
  /;\s*(?<key>[^=;\s]+)\s*=\s*(?<value>"(?:[^"\\]|\\.)*"|[^;]*)/gu;

function headerParameters(
  header: string,
  strict?: "content type" | "disposition"
) {
  const parameters = new Map<string, string>();

  for (const [, key, raw] of header.matchAll(mediaParameter)) {
    if (key === undefined || raw === undefined) {
      continue;
    }

    const name = key.toLowerCase();

    if (strict && parameters.has(name)) {
      throw new TypeError(`Duplicate ${strict} parameter ${name}`);
    }

    const value = raw.startsWith('"')
      ? raw.slice(1, -1).replaceAll(/\\(?<char>.)/gu, "$<char>")
      : raw.trim();

    parameters.set(name, name === "charset" ? value.toLowerCase() : value);
  }

  return parameters;
}

export const mediaParameters = (header: string, mode?: "request" | "range") => {
  if (mode && !validMedia(header, mode)) {
    throw new TypeError("Expected a concrete request content type");
  }

  return headerParameters(header, mode ? "content type" : undefined);
};

type ResponseMedia = OperationDescriptor["responses"][number]["media"][number];

function matchMedia<T extends { type: string }>(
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

function commonPart(name: string, part: Part | undefined, other: Part) {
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

function partFor(descriptor: MultipartFields, name: string) {
  let part: Part | undefined;

  const matches =
    ownValue(descriptor.overrides, name) ?? matchingParts(descriptor, name);

  for (const other of matches) {
    part = commonPart(name, part, other);
  }

  return part;
}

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

function multipartFile([name, value]: WireField, types?: readonly string[]) {
  if (!(value instanceof Blob)) {
    throw new TypeError(`Expected a file for ${name}`);
  }

  const fallback = types?.length === 1 ? types[0] : undefined;
  const type = value.type || (fallback ?? "");
  const filename = value instanceof File ? value.name : "blob";

  // File can inherit an overridden size from a Blob. Capture its bytes
  // through the native slice so validation sees the length Fetch sends.
  const bytes = Blob.prototype.slice.call(value);
  const file = new File([bytes], filename, { type });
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

  if (pairs.length !== 1 || !pair || pair[0] !== name) {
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
          encoded.push(`${encodeValue(key)}=${text}`);
        }
      }
    }
  }

  return { body: encoded.join("&"), projected };
}

function wholeQuery(
  parameter: Extract<
    OperationDescriptor["parameters"][number],
    { in: "querystring" }
  >,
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

    return encodeValue(String(value)) || "?";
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
function unrestrictedKind(types: readonly string[]) {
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

  return mediaType(type).startsWith("text/") ? "string" : "binary";
}

function requestPart(
  descriptor: MultipartDescriptor,
  [name, value]: WireField,
  active: EvaluatedBranches | undefined
): Part | undefined {
  let result = partFor(descriptor, name);

  if (!descriptor.branches) {
    return result;
  }

  for (const branch of descriptor.branches) {
    if (active?.get(branch.id)?.has(name) !== true) {
      continue;
    }

    const part = partFor(branch, name);

    if (part) {
      result = commonPart(name, result, part);
    }
  }

  if (result?.unsupported === true) {
    throw new TypeError(`Unsupported multipart encoding for ${name}`);
  }

  if (result) {
    return result;
  }

  // Only the Encoding Object is shared with an inactive declaration.
  // An unrestricted key has no declared type or cardinality of its own.
  const repeated = Array.isArray(value);

  for (const { fields } of descriptor.branches) {
    const part = ownValue(fields, name);

    if (part?.style !== undefined) {
      return {
        kind: "string",
        style: part.style,
        explode: part.explode === true,
        repeated,
      };
    }

    if (part?.contentTypes) {
      const { contentTypes } = part;

      return {
        kind: unrestrictedKind(contentTypes),
        contentTypes,
        unrestricted: true,
        repeated,
      };
    }
  }

  return undefined;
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
const scalarString = (text: string) =>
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

function appendValue(
  form: Pick<FormData, "append">,
  [name, value]: WireField,
  part?: Part
): PartValue {
  const kind = wireKind(part, value);

  if (kind === "binary") {
    const file = multipartFile([name, value], part?.contentTypes);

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
    const json = jsonField(value);
    form.append(name, new Blob([json.text], { type }), "");

    return { value: json.value, wire: json.value };
  }

  if (!isString(value) && !(part && isTextScalar(value))) {
    throw new TypeError(`No multipart representation for ${name}`);
  }

  const type = part?.contentTypes?.[0];
  const asBlob = type !== undefined && type !== plainText;

  const text = asBlob
    ? scalarString(String(value))
    : multipartText(String(value));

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
  value: WireField[1],
  type: string
) => FramedMessage;

function multipartBody<T extends Pick<FormData, "append">>(
  form: T,
  descriptor: MultipartDescriptor,
  fields: WireField[],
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

  function append(field: WireField, part?: Part): PartValue {
    const [name, value] = field;

    if (part?.itemStyle) {
      const item = namedItem(field, "formData", part.itemStyle);
      form.append(name, item.pair[1]);

      return { value: item.value, wire: styledProjection(name, item.value) };
    }

    if (part?.nested) {
      const encoded = nestedBody(
        part.nested,
        value,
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
      const items = expandField(field);

      if (!Array.isArray(value) || !items.length) {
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

// RFC 9110 §5.6.6 permits empty parameters. RFC 2046 §5.1.1 also
// constrains the boundary itself after removing quotes and escapes.
const multipartHeader = new RegExp(
  `^multipart/form-data(?:[ \\t]*;(?:[ \\t]*${httpParameter})?)*$`,
  "iu"
);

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

function decodeFormText(text: string, kind?: Part["kind"]) {
  return kind === "json" || kind === "number" || kind === "boolean"
    ? parseJson(text)
    : text;
}

function decodePart(
  { arrayBuffer }: ParsedPart,
  filename: string | undefined,
  field: Part | undefined,
  type: string,
  parameters: ReadonlyMap<string, string>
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

  if (
    !json &&
    (!mediaType(type).startsWith("text/") || field?.kind === "json")
  ) {
    throw new TypeError(`Unexpected multipart content type ${type}`);
  }

  const charset = json ? "utf-8" : parameters.get("charset");
  const text = new TextDecoder(charset, { fatal: true }).decode(arrayBuffer);

  return decodeFormText(text, json ? "json" : field?.kind);
}

function multipartParts(
  response: Response,
  parse: MultipartParser,
  ordered: boolean
) {
  const header = response.headers.get(contentTypeHeader) ?? "";

  const boundary = multipartParameters(
    header,
    ordered ? partMedia : multipartHeader
  ).get("boundary");

  if (
    !response.body ||
    boundary === undefined ||
    !boundaryValue.test(boundary)
  ) {
    throw new TypeError("Invalid multipart body or boundary");
  }

  return parse(
    response.body,
    ordered
      ? {
          boundary,
          maxParts: Infinity,
          maxTotalSize: Infinity,
          maxFileSize: sequenceByteLimit,
        }
      : { boundary }
  );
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

const selectMedia = (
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
      return { media: selected.media, type, parameters };
    }
  }

  throw new TypeError(
    "Choose a concrete request contentType matching a declared media type"
  );
};

function encodedBody(
  body: RequestInput["body"],
  { type, media: declared, parameters }: ReturnType<typeof selectMedia>
) {
  const { validator, form, urlEncoded } = declared;
  const media = mediaType(type);
  const isUrlForm = media === "application/x-www-form-urlencoded";
  const untyped = !validator && !form && !urlEncoded;

  if (body instanceof Blob) {
    const rawRange = untyped && mediaType(declared.type).endsWith("/*");

    const structured =
      isUrlForm || media === multipart || isJsonMediaType(media);

    if (structured && !rawRange) {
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
  result: ReturnType<z.ZodMiniType["safeParse"]> | undefined
) {
  validateInput(result, requestBodyLabel);

  return hasEvaluation(result?.data) ? result.data.branches : undefined;
}

function validateBody(
  body: RequestInput["body"],
  { form, validator }: ReturnType<typeof selectMedia>["media"]
) {
  // Validate and encode the same multipart values, including getters.
  const fields = form && isJsonObject(body) ? Object.entries(body) : undefined;

  const input = fields ? Object.fromEntries(fields) : body;
  const active = validatedBranches(validator?.safeParse(input, jsonErrors));

  return { fields, active };
}

// Encoding By Name applies the style to each captured item. For a
// primitive, both form explode settings produce an ordinary text part.
function itemStyleChanged(
  before: ParameterStyle | undefined,
  after: ParameterStyle | undefined,
  item: WireField[1]
) {
  const form = (style?: ParameterStyle) => !style || style.style === "form";

  if (form(before) && form(after) && !isContainer(item)) {
    return false;
  }

  return before?.style !== after?.style || before?.explode !== after?.explode;
}

function orderedPart(descriptor: MultipartSequence, index: number) {
  const part = descriptor.prefix[index] ?? descriptor.tail;

  if (!part) {
    throw new TypeError("Too many multipart items");
  }

  return part;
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

type FormValidators = MediaValidation<z.ZodMiniType>["formValidators"];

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
    if ("prefix" in left && "prefix" in right && Array.isArray(projected)) {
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

    if ("prefix" in left || "prefix" in right || !isJsonObject(projected)) {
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

  const changed = (item: WireField[1]) => {
    const kind = wireKind(before, item);

    if (
      itemStyleChanged(before?.itemStyle, after?.itemStyle, item) ||
      kind !== wireKind(after, item)
    ) {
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

const sequenceByteLimit = 16 * 1024 * 1024;
const sequenceItemLimit = 100_000;
const recordLimit = 1024 * 1024;
const lineFeed = 10;
const carriageReturn = 13;
const recordSeparator = 30;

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
  const retry = ownValue(value, "retry");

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

  const delay = retry === undefined ? "" : `retry: ${retry}\n`;

  return `${fields}${delay}data: ${data.replaceAll("\n", "\ndata: ")}\n\n`;
}

function sequenceInput(body: RequestInput["body"], validator?: z.ZodMiniType) {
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

function sequenceRequest(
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
  const projected: unknown[] = [];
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

    validateInput(itemValidator?.safeParse(wire), label);
    frames.push(frame);
    projected.push(wire);
  }

  validateInput(validator?.safeParse(projected), requestBodyLabel);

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
  validator?: z.ZodMiniType,
  form?: MultipartDescriptor,
  validators?: FormValidators
) {
  const check = (projection: WireField[]) => {
    const current = validatedBranches(
      validator?.safeParse(Object.fromEntries(projection), jsonErrors)
    );

    // Keep each field aligned with the part used to encode it, even
    // if normalisation selects another name or a different branch.
    if (
      form &&
      fieldSet.selected &&
      (form.branches || projection === fieldSet.normalised)
    ) {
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
  value: WireField[1],
  type: string,
  nestedBody: MessageWriter,
  validators: FormValidators
) {
  if (!isJsonObject(value)) {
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

  const fields = Object.entries(value);
  const validator = formValidator(descriptor, validators);

  const active = validatedBranches(
    validator?.safeParse(Object.fromEntries(fields), jsonErrors)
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

function mimeValue(part: Part, value: WireField[1], label: string) {
  const type = part.contentTypes?.[0];

  if (part.kind === "binary") {
    const file = multipartFile([label, value], part.contentTypes);

    return {
      body: file,
      type: file.type || octets,
      value: file,
    };
  }

  if (part.kind === "json") {
    const json = jsonField(value, label);

    return {
      body: json.text,
      type: type ?? jsonMedia,
      value: json.value,
    };
  }

  if (!isString(value) && !isTextScalar(value)) {
    throw new TypeError(`Expected a text value for ${label}`);
  }

  const body = scalarString(String(value));

  return {
    body,
    type: type ?? plainText,
    value: isString(value) ? body : value,
  };
}

function writeSequence(
  descriptor: MultipartSequence,
  body: RequestInput["body"],
  type: string,
  nestedBody: MessageWriter,
  { validator, itemValidator }: MediaValidation<z.ZodMiniType> = {}
): FramedMessage {
  const items = sequenceInput(body, validator);
  const message = mimeMessage(type);
  const projected: unknown[] = [];

  for (const [index, item] of items.entries()) {
    const part = orderedPart(descriptor, index);
    const label = `request body item ${index}`;
    validateInput(itemValidator?.safeParse(item, jsonErrors), label);
    let value: WireField[1] = item;
    const { name } = part;

    if (name !== undefined) {
      const entries: WireField[] = isJsonObject(item)
        ? Object.entries(item)
        : [];

      const [entry] = entries;

      if (entries.length !== 1 || !entry || entry[0] !== name) {
        throw new TypeError(`Expected only ${name} for ${label}`);
      }

      [, value] = entry;
    }

    const encoded = part.nested
      ? nestedBody(part.nested, value, part.contentTypes?.[0] ?? multipart)
      : mimeValue(part, value, label);

    const file =
      value instanceof File && encoded.value instanceof File
        ? encoded.value
        : undefined;

    const disposition =
      name === undefined ? "" : formDispositionLine(name, file);

    const wire = name === undefined ? encoded.value : { [name]: encoded.value };
    validateInput(itemValidator?.safeParse(wire), label);
    projected.push(wire);
    message.append(
      encoded.body,
      encoded.type,
      disposition + partHeaderLines(part)
    );
  }

  return { ...message.finish(), value: projected };
}

function nestedWriter({ formValidators }: MediaValidation<z.ZodMiniType>) {
  const write: MessageWriter = (descriptor, body, type) => {
    if ("prefix" in descriptor) {
      return writeSequence(descriptor, body, type, write);
    }

    return nestedForm(descriptor, body, type, write, formValidators);
  };

  return write;
}

// Only an explicit form-data descriptor assigns names to ordered parts.
function orderedMediaError(declared: string, actual: string) {
  return mediaType(actual) === multipart && mediaType(declared) !== multipart
    ? new TypeError(
        "Declare multipart/form-data explicitly to name ordered parts"
      )
    : null;
}

const requestBody = (
  descriptor: OperationDescriptor["body"],
  { body, contentType }: RequestInput
) => {
  if (!descriptor || body === undefined) {
    if (descriptor?.required === true || contentType !== undefined) {
      throw new TypeError("Missing request body");
    }

    return null;
  }

  const selected = selectMedia(descriptor, contentType, body);

  const { ordered, validator } = selected.media;

  if (ordered) {
    const error = orderedMediaError(selected.media.type, selected.type);

    if (error) {
      throw error;
    }

    if (selected.parameters.has("boundary")) {
      throw new TypeError("The client sets the multipart boundary");
    }

    const message = writeSequence(
      ordered,
      body,
      selected.type,
      nestedWriter(selected.media),
      selected.media
    );

    validateInput(validator?.safeParse(message.value), requestBodyLabel);

    return message;
  }

  return selected.media.sequence
    ? sequenceRequest(body, selected)
    : ordinaryBody(body, selected);
};

const ordinaryBody = (
  body: RequestInput["body"],
  selected: ReturnType<typeof selectMedia>
) => {
  const {
    type,
    parameters,
    media: { validator, form, urlEncoded },
  } = selected;

  const { fields, active } = validateBody(body, selected.media);
  const encoded = encodedBody(body, selected);

  if (encoded) {
    return encoded;
  }

  const media = mediaType(type);

  if (media === multipart) {
    if (!form || !isRecord(body)) {
      throw new TypeError(
        "Invalid request body. Expected a multipart form object."
      );
    }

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
          fields ?? Object.entries(body),
          active,
          nestedWriter(selected.media)
        ),
        validator,
        form,
        selected.media.formValidators
      ),
    };
  }

  if (isJsonMediaType(media)) {
    return { type, body: requestJson(body, validator, requestBodyLabel) };
  }

  if (media === "application/x-www-form-urlencoded" && isRecord(body)) {
    return {
      type,
      body: checkedForm(
        urlEncodedBody(Object.entries(body), urlEncoded),
        validator
      ),
    };
  }

  if (isString(body)) {
    const text = scalarString(body);

    if (text !== body) {
      validateInput(validator?.safeParse(text, jsonErrors), requestBodyLabel);
    }

    return { type, body: text };
  }

  if (isTextScalar(body)) {
    return { type, body: String(body) };
  }

  throw new TypeError(`No request body representation for ${type}`);
};

type DecodedBody = Decoded<string, unknown>;

type WireResult = HttpCase<
  string | null,
  number,
  DecodedBody | { kind: "empty" }
>;

const discard = (
  body: Response["body"] | ReadableStreamDefaultReader<Uint8Array>
) => {
  // Cancelling a cloned stream can wait for the other reader to finish.
  void body?.cancel().catch(() => {
    // Discarding an unused body is best effort.
  });
};

function sequenceProjection(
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

const eventParser = (media: ResponseMedia) => {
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

    if (media.sequence && size > recordLimit) {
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

async function* recordStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  media: ResponseMedia
) {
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

function multipartResponse(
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

function decodeUrlForm(
  bytes: ArrayBuffer,
  header: string,
  descriptor: MultipartDescriptor
) {
  const parameters = mediaParameters(header, "request");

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

function orderedField(
  part: ParsedPart,
  descriptor: MultipartSequence,
  index: number
) {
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

    if (descriptor || namedField(part, { fields: {} }).name !== tag.name) {
      continue;
    }

    const type = part.headers[contentTypeHeader] ?? plainText;

    const value = decodePart(
      part,
      undefined,
      undefined,
      type,
      multipartParameters(type, partMedia)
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
  reader: MultipartReader
): AsyncGenerator<DecodedPart> {
  let index = 0;
  const ordered = "prefix" in descriptor;
  const stream = multipartParts(response, reader.parse, ordered);

  const { descriptor: active, parts } =
    !ordered && descriptor.tagged
      ? await taggedParts(stream, descriptor.tagged)
      : { descriptor, parts: stream };

  for await (const part of parts) {
    const { name, field, filename } =
      "prefix" in active
        ? orderedField(part, active, index)
        : namedField(part, active);

    validatePartHeaders(part, field, reader);
    const type = part.headers[contentTypeHeader] ?? plainText;
    const parameters = partParameters(type, field);

    const nested = field?.nested;
    let value: WireField[1];

    if (nested) {
      const source = new Response(part.arrayBuffer, {
        headers: { [contentTypeHeader]: type },
      });

      value = await collectMultipart(
        decodedParts(source, nested, reader),
        true
      );
    } else {
      value = decodePart(part, filename, field, type, parameters);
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
    ? multipartResponse(reader, response.headers, bounded)
    : response;

  for await (const { value } of decodedParts(source, descriptor, descriptor)) {
    yield value;
  }
}

async function decodeSequence(
  media: ResponseMedia,
  response: Response,
  signal?: AbortSignal
): Promise<WireResult["body"]> {
  const contentType = media.type;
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

  async function* items() {
    try {
      signal?.throwIfAborted();

      if (media.ordered) {
        yield* multipartStream(
          response,
          reader,
          media.ordered,
          media.complete === true
        );
      } else if (reader) {
        yield* recordStream(reader, media);
      }
    } finally {
      cancel();
    }
  }

  if (media.complete === true) {
    const raw: unknown[] = [];
    const projections: unknown[] = [];

    try {
      for await (const value of items()) {
        signal?.throwIfAborted();

        if (raw.length >= sequenceItemLimit) {
          throw new RangeError("Too many items in response sequence");
        }

        projections.push(sequenceProjection(media.itemValidator, value));
        raw.push(value);
      }

      signal?.throwIfAborted();
      const whole = sequenceProjection(media.validator, raw);

      return {
        kind: "decoded",
        contentType,
        data: decodedData(raw, [whole, projections]),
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

        if (closed) {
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

function decodeText(text: string, media: ResponseMedia): WireResult["body"] {
  const { validator, type: contentType } = media;
  const parsed = validator?.safeParse(text);

  if (!validator || !parsed || parsed.success) {
    return { kind: "decoded", contentType, data: text };
  }

  if (!/^\s*(?:true|false|-?\d)/u.test(text)) {
    return { kind: "invalid", cause: parsed.error };
  }

  let scalar: unknown;

  try {
    scalar = parseJson(text);
  } catch (error) {
    return { kind: "invalid", cause: error };
  }

  const result = validator.safeParse(scalar);

  return result.success
    ? { kind: "decoded", contentType, data: result.data }
    : { kind: "invalid", cause: result.error };
}

const binaryResponse = (media: ResponseMedia, type: string) =>
  media.binary === true ||
  (media.type.includes("*") && isBinaryMediaType(type));

function validatedBody(
  media: ResponseMedia,
  type: string,
  data: WireField[1]
): WireResult["body"] {
  const parsed = media.validator?.safeParse(data);

  if (parsed && !parsed.success) {
    return { kind: "invalid", cause: parsed.error };
  }

  return {
    kind: "decoded",
    contentType: media.type,
    data:
      isJsonMediaType(type) || media.form || media.urlEncoded
        ? decodedData(data, [parsed?.data])
        : data,
  };
}

async function decodeTextResponse(
  response: Response,
  media: ResponseMedia,
  type: string
): Promise<WireResult["body"]> {
  const json = isJsonMediaType(type);
  const header = response.headers.get(contentTypeHeader) ?? media.type;
  const charset = json ? "utf-8" : mediaParameters(header).get("charset");
  const bytes = await response.arrayBuffer();
  let text: string;
  let data: unknown;

  try {
    text = new TextDecoder(charset, { fatal: true }).decode(bytes);

    if (json) {
      data = parseJson(text);
    }
  } catch (error) {
    return { kind: "invalid", cause: error };
  }

  return json ? validatedBody(media, type, data) : decodeText(text, media);
}

async function decodeBody(
  response: Response,
  media: ResponseMedia,
  type: string,
  signal?: AbortSignal
): Promise<WireResult["body"]> {
  if (media.ordered || media.sequence || media.events) {
    return await decodeSequence(media, response, signal);
  }

  let data: unknown;

  if (binaryResponse(media, type)) {
    data = await response.blob();
  } else if (media.urlEncoded) {
    const bytes = await response.arrayBuffer();

    try {
      data = decodeUrlForm(
        bytes,
        response.headers.get(contentTypeHeader) ?? type,
        media.urlEncoded
      );
    } catch (error) {
      return { kind: "invalid", cause: error };
    }
  } else if (type === multipart) {
    const reader = response.body?.getReader();

    const source = reader
      ? multipartResponse(reader, response.headers)
      : response;

    try {
      data = media.form
        ? await collectMultipart(
            decodedParts(source, media.form, media.form),
            media.form.repeatUnknown === true
          )
        : await source.formData();
    } catch (error) {
      if (reader) {
        discard(reader);
        await reader.closed;
      }

      return { kind: "invalid", cause: error };
    } finally {
      reader?.releaseLock();
    }
  } else {
    return await decodeTextResponse(response, media, type);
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

  const match =
    branch && matchMedia(branch.media, headers.get(contentTypeHeader) ?? "");

  if (match?.media.ordered) {
    const cause = orderedMediaError(match.media.type, match.type);

    if (cause) {
      discard(response.body);

      return { ...result, body: { kind: "invalid", cause } };
    }
  }

  return {
    ...result,
    body: match
      ? await decodeBody(response, match.media, match.type, signal)
      : { kind: "untyped", data: await response.blob() },
  };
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
  { url, headers }: ReturnType<typeof buildRequest>,
  method: string,
  payload: ReturnType<typeof requestBody>,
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
    body: payload?.body ?? null,
    signal: signal ?? null,
  });

  if (payload?.type === null && payload.parameters) {
    const generated = message.headers.get(contentType);
    message.headers.set(contentType, generated + payload.parameters);
  }

  return message;
}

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
    url.search = wholeQuery(querystring, input.query);
    search = wholeSearch(url);
  }

  const payload = requestBody(operation.body, input);

  const credentials = await authorizeRequest(
    config,
    securityContext(base, url, operation),
    target,
    signal
  );

  signal?.throwIfAborted();

  await awaitHook(applyCookies(config, target, credentials), signal);
  signal?.throwIfAborted();

  if (search !== undefined && wholeSearch(url) !== search) {
    throw new TypeError(
      "Cannot change a querystring parameter in a request hook"
    );
  }

  const message = fetchRequest(target, method, payload, signal);
  const response = await (config.fetch ?? globalThis.fetch)(message);
  const result = await decodeResponse<Result>(operation, response, signal);
  signal?.throwIfAborted();

  return result;
};
