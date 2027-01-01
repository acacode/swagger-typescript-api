import * as z from "zod/mini";

import { IntegerBranch } from "./integer-choices.ts";
import type { IntegerPath } from "./integer-choices.ts";
import type { DecodedBody, RequestInput } from "./types.ts";

export const isString = <T>(value: T): value is T & string =>
  typeof value === "string";

export const isRecord = <T>(value: T): value is T & object =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export const isContainer = (value: DecodedBody["data"]): value is object =>
  Array.isArray(value) || isRecord(value);

export const isNumber = <T>(value: T): value is T & number =>
  typeof value === "number";

export const isBigInt = <T>(value: T): value is T & bigint =>
  typeof value === "bigint";

export const isTextScalar = <T>(
  value: T
): value is T & (number | bigint | boolean) =>
  isNumber(value) || isBigInt(value) || value === true || value === false;

const supportsRawJson = (
  json: JSON
): json is JSON & { rawJSON: (text: string) => object } =>
  "rawJSON" in json && typeof json.rawJSON === "function";

// Zod inspects constructor when formatting type errors on non-plain objects.
export const jsonErrors = {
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

  const prefix = isString(key) || isNumber(key) ? [key] : key;

  for (const issue of result.error.issues) {
    const payload = { input: issue.input };
    const path = prefix === undefined ? issue.path : [...prefix, ...issue.path];
    context.issues.push(Object.assign(payload, { ...issue, path }));
  }

  return z.NEVER;
}

const validation = {
  int64: false,
  decimals: true,
  collectItems: false,
  collectProperties: false,
  sharedInt64: false,
  conditionalIntegers: false,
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

function integerDigits(value: number) {
  if (Number.isSafeInteger(value) || !Number.isInteger(value)) {
    return null;
  }

  const digits = String(BigInt(value));

  return digits === String(value) ? null : digits;
}

export function scalarText(value: string | number | bigint | boolean) {
  return isNumber(value)
    ? (integerDigits(value) ?? String(value))
    : String(value);
}

export function jsonDecimalRatio(value: number | bigint) {
  if (isBigInt(value)) {
    return { numerator: value, denominator: 1n };
  }

  const [decimal = "", exponent = "0"] = scalarText(value).split("e");
  const [whole = "", fraction = ""] = decimal.split(".");
  const power = Number(exponent) - fraction.length;

  return {
    numerator: BigInt(whole + fraction) * 10n ** BigInt(Math.max(power, 0)),
    denominator: 10n ** BigInt(Math.max(-power, 0)),
  };
}

export function isMultiple(
  value: number | bigint,
  step: ReturnType<typeof jsonDecimalRatio>
) {
  const { numerator, denominator } = jsonDecimalRatio(value);

  return (numerator * step.denominator) % (denominator * step.numerator) === 0n;
}

export function multipleOf(divisor: number | bigint) {
  const step = jsonDecimalRatio(divisor);

  return z.check<number>(({ value, issues }) => {
    if (!isMultiple(value, step)) {
      issues.push({
        code: "not_multiple_of",
        origin: "number",
        input: value,
        divisor: Number(divisor),
        ...(isBigInt(divisor) && {
          message: `Expected a multiple of ${divisor}.`,
        }),
        continue: true,
      });
    }
  });
}

const hasOwnKey = <T extends object>(
  source: T,
  key: string
): key is keyof T & string => Object.hasOwn(source, key);

export function ownValue<T extends object, K extends string>(
  source: T | undefined,
  key: K
): (K extends keyof T ? T[K] : unknown) | undefined;
export function ownValue<T extends object>(source: T | undefined, key: string) {
  return source && hasOwnKey(source, key) ? source[key] : undefined;
}

const accessorInputs = new WeakSet<object>();

function deferredField(data: ObjectEvaluation["data"], key: string) {
  return (
    accessorInputs.has(data) &&
    Object.getOwnPropertyDescriptor(data, key)?.get !== undefined
  );
}

function emptyContainer(data: ObjectEvaluation["data"]) {
  const array = Array.isArray(data);
  const copy = array ? [] : {};

  if (array) {
    Reflect.set(copy, "length", data.length);
  }

  return copy;
}

function setField(
  target: ObjectEvaluation["data"],
  key: string,
  value: DecodedBody["data"]
) {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    writable: true,
    value,
  });
}

// Probes can inspect the same getter through several branches. Keep the
// underlying snapshot lazy and retain the first observation on each view.
function deferField(
  target: ObjectEvaluation["data"],
  key: string,
  read: () => DecodedBody["data"]
) {
  accessorInputs.add(target);
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    get() {
      const value = read();
      setField(target, key, value);

      return value;
    },
  });
}

function copyFields(data: ObjectEvaluation["data"]) {
  if (!Array.isArray(data) && !accessorInputs.has(data)) {
    return { ...data };
  }

  const copy = emptyContainer(data);

  for (const key of Object.keys(data)) {
    if (deferredField(data, key)) {
      deferField(copy, key, () => ownValue(data, key));
    } else {
      setField(copy, key, ownValue(data, key));
    }
  }

  return copy;
}

type ProjectionProbe =
  | { mode: "plan" }
  | { mode: "check"; original: DecodedBody["data"] };

const projectionInputs = new WeakMap<object, ProjectionProbe>();

const projectionProbe = (value: DecodedBody["data"]) =>
  isContainer(value) ? projectionInputs.get(value) : undefined;

const int64Probes = new WeakSet<object>();

const isInt64Probe = (value: DecodedBody["data"]) =>
  (Array.isArray(value) || isRecord(value)) && int64Probes.has(value);

export function decimalInteger(source: string, maxDigits: number) {
  const [mantissa = "", exponent = "0"] = source.split(/[Ee]/u);
  const [whole = "", fraction = ""] = mantissa.split(".");
  const negative = whole.startsWith("-");
  const digits = (whole.replace(/^[+-]/u, "") + fraction).replace(/^0+/u, "");

  if (!digits) {
    return 0n;
  }

  const end = digits.length + Number(exponent) - fraction.length;

  // Reject fractions and bound the expansion before constructing a bigint.
  if (end <= 0 || end > maxDigits || /[1-9]/u.test(digits.slice(end))) {
    return null;
  }

  const magnitude = BigInt(digits.slice(0, end).padEnd(end, "0"));

  return negative ? -magnitude : magnitude;
}

export const isIntegerToken = (source: string) =>
  decimalInteger(source, 309) !== null;

// A rounded JavaScript number can equal a different enum member or const.
// Use the exact digits even for decimal and exponent forms of an integer.
export function exactIntegerToken(value: number, source: string) {
  if (!Number.isInteger(value)) {
    return false;
  }

  const integer = BigInt(value);

  return decimalInteger(source, String(integer).length) === integer;
}

// Keep the token until validation determines whether this field is an int64.
class JsonNumber {
  // Exclusions and exclusive unions compare candidates against the same JSON token.
  static token(
    value: RequestInput["body"],
    probe = false,
    depth = 0,
    seen?: WeakMap<object, object>
  ): RequestInput["body"] {
    const token = JsonNumber.copy(value, probe, depth, seen);

    if (probe && token !== value && (Array.isArray(token) || isRecord(token))) {
      int64Probes.add(token);
    }

    return token;
  }

  private static copy(
    value: RequestInput["body"],
    probe: boolean,
    depth: number,
    seen?: WeakMap<object, object>
  ): RequestInput["body"] {
    if (
      isBigInt(value) ||
      (probe && isNumber(value) && Number.isSafeInteger(value))
    ) {
      return new JsonNumber(Number(value), String(value));
    }

    if (value instanceof JsonNumber) {
      const fresh =
        probe ||
        isInt64Probe(value) ||
        projectionProbe(value)?.mode === "check";

      return fresh && value.shared === undefined
        ? new JsonNumber(value.value, value.source)
        : value;
    }

    if (!validation.int64 || !isContainer(value) || value instanceof Blob) {
      return value;
    }

    return JsonNumber.mapFields(value, probe, depth, seen ?? new WeakMap());
  }

  private static mapFields(
    value: ObjectEvaluation["data"],
    probe: boolean,
    depth: number,
    copies: WeakMap<object, object>
  ) {
    const previous = copies.get(value);

    if (previous) {
      return previous;
    }

    checkValidation(depth);
    // A back edge is inert until a schema actually descends into it.
    copies.set(value, value);

    const convert = (item: RequestInput["body"]) =>
      JsonNumber.token(item, probe, depth + 1, copies);

    let copy: object | undefined;

    for (const key of Object.keys(value)) {
      if (deferredField(value, key)) {
        copy ??= copyFields(value);
        deferField(copy, key, () => convert(ownValue(value, key)));
        continue;
      }

      const item = ownValue(value, key);
      const token = convert(item);

      if (!Object.is(token, item)) {
        copy ??= copyFields(value);
        setField(copy, key, token);
      }
    }

    copies.set(value, copy ?? value);

    return copy ?? value;
  }

  // Overlapping patterns depend on the concrete key. Only a unique match
  // can supply an integer conversion to the other constraints on that key.
  static probeChoice(members: z.ZodMiniType[], value: RequestInput["body"]) {
    let selected: { data: DecodedBody["data"] } | undefined;

    for (const schema of members) {
      const result = schema.safeParse(value, jsonErrors);

      if (result.success) {
        if (selected) {
          return value;
        }

        selected = result;
      }
    }

    return selected ? selected.data : value;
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
        return JsonNumber.probeChoice(members, value);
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

  static literal(value: DecodedBody["data"]) {
    // Keep an inexact token opaque so it cannot match a numeric literal.
    return value instanceof JsonNumber &&
      exactIntegerToken(value.value, value.source)
      ? value.value
      : value;
  }

  private static readonly checkedInteger = (
    value: RequestInput["body"],
    context: z.core.ParsePayload
  ) => {
    if (value instanceof JsonNumber && !isIntegerToken(value.source)) {
      context.issues.push({
        code: "custom",
        input: value.value,
        message: "Expected an integer.",
      });
    }

    return JsonNumber.number(value);
  };

  static numeric(
    requireInteger: boolean,
    ordinary: z.ZodMiniType,
    exact?: z.ZodMiniType
  ) {
    const unwrap = requireInteger
      ? JsonNumber.checkedInteger
      : JsonNumber.number;

    if (!exact && !(validation.int64 && validation.sharedInt64)) {
      return z.pipe(z.transform(unwrap), ordinary);
    }

    return z.transform((value, context) => {
      if (value instanceof JsonNumber && value.shared !== undefined) {
        return exact ? parseValue(exact, value.shared, context) : value.shared;
      }

      const number = unwrap(value, context);

      if (isInt64Probe(value) && isNumber(number)) {
        return number;
      }

      if (
        exact &&
        value instanceof JsonNumber &&
        !Number.isSafeInteger(number)
      ) {
        const integer = decimalInteger(value.source, 309);

        if (integer !== null) {
          parseValue(exact, integer, context);

          return number;
        }
      }

      return parseValue(ordinary, number, context);
    });
  }

  static int64(value: RequestInput["body"]) {
    if (value instanceof JsonNumber) {
      return (
        value.shared ??
        (projectionProbe(value)?.mode === "check"
          ? value.value
          : value.integer())
      );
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
    return decimalInteger(this.source, 19);
  }
}

// A decimal integer token may round even when String(value) spells the
// same digits. Compare the integer stored by the engine with the wire.
export function wireNumber(value: number, source: string) {
  if (
    !Number.isSafeInteger(value) &&
    !/[.Ee]/u.test(source) &&
    (!Number.isFinite(value) || String(BigInt(value)) !== source)
  ) {
    throw new RangeError(
      "The response integer cannot be represented exactly as a number.",
      {
        cause: source,
      }
    );
  }

  return value;
}

function reviveNumber(
  value: DecodedBody["data"],
  source: string | undefined,
  int64: boolean
) {
  if (!isNumber(value) || source === undefined) {
    return value;
  }

  const unsafe = int64 && !Number.isSafeInteger(value);

  const decimal = (int64 || validation.decimals) && /[.Ee]/u.test(source);

  return Number.isInteger(value) && (unsafe || decimal)
    ? new JsonNumber(value, source)
    : wireNumber(value, source);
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

export function readJson(
  text: string,
  revive: boolean,
  int64 = validation.int64
) {
  if (revive && text.length > 1024) {
    checkJsonDepth(text);
  }

  function readNumber(
    _key: string,
    value: DecodedBody["data"],
    context?: { source?: string }
  ) {
    return reviveNumber(value, context?.source, int64);
  }

  const data: unknown = JSON.parse(text, revive ? readNumber : undefined);

  return data;
}

export const parseRequestJson = (text: string) =>
  readJson(text, validation.int64);

const unrevivedJson = new WeakSet<object>();

export function parseJson(text: string) {
  const revive =
    validation.int64 ||
    /\d{16}/u.test(text) ||
    (validation.decimals && /\d[.Ee]/u.test(text));

  const data = readJson(text, revive);

  if (!revive && validation.decimals && isContainer(data)) {
    unrevivedJson.add(data);
  }

  return data;
}

export async function parseYaml(text: string): Promise<DecodedBody["data"]> {
  const { isScalar, parseDocument, visit } = await import("yaml");

  const document = parseDocument(text, {
    schema: "core",
    intAsBigInt: true,
    stringKeys: true,
    resolveKnownTags: false,
    prettyErrors: false,
  });

  const problem = document.errors[0] ?? document.warnings[0];

  if (problem) {
    throw problem;
  }

  visit(document, (_key, node) => {
    if (!isScalar(node)) {
      return;
    }

    const { value } = node;
    const number = isBigInt(value) ? Number(value) : value;

    if (!isNumber(number)) {
      return;
    }

    if (!Number.isFinite(number)) {
      throw new TypeError("Expected a finite YAML number");
    }

    const source = isBigInt(value)
      ? String(value)
      : (node.source ?? String(number));

    node.value = reviveNumber(number, source, validation.int64);
  });

  return document.toJS({ maxAliasCount: 0 });
}

export function stringifyJson(value: RequestInput["body"]) {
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

      const digits = isNumber(item) ? integerDigits(item) : null;

      if (digits === null && !isBigInt(item)) {
        return item;
      }

      if (!supportsRawJson(JSON)) {
        throw new TypeError("Serialising large integers requires JSON.rawJSON");
      }

      return JSON.rawJSON(digits ?? String(item));
    }
  );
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

export type EvaluatedBranches = ReadonlyMap<string, ReadonlySet<string>>;

interface ObjectEvaluation {
  data: object;
  [evaluated]: Set<string>;
  branches?: EvaluatedBranches;
}

export const hasEvaluation = (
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

export function objectEvaluation(
  data: ObjectEvaluation["data"],
  keys: Set<string>,
  branches?: EvaluatedBranches
): ObjectEvaluation {
  return { data, [evaluated]: keys, ...(branches && { branches }) };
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

  return objectEvaluation(data, keys, branches);
}

// Keep the successful branches as a conjunction or disjunction until the
// surrounding intersection has supplied its own representation constraints.
const integerGroup = Symbol("integer constraints");

interface ProjectionGroup {
  [integerGroup]: { kind: "anyOf" | "allOf"; members: DecodedBody["data"][] };
}

const hasGroup = (data: DecodedBody["data"]): data is ProjectionGroup =>
  isContainer(data) && integerGroup in data;

function projectionGroup(
  value: ObjectEvaluation["data"],
  members: DecodedBody["data"][],
  kind: "anyOf" | "allOf"
) {
  const data = Object.assign(emptyContainer(value), {
    [integerGroup]: { kind, members },
  });

  return mergeEvaluations(data, members);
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

export const isJsonObject = (value: DecodedBody["data"]): value is object =>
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

    const result = matched ? { data, [indices]: matched } : data;

    // contains tests JSON tokens. Its matches can supply conversions, but
    // items may require the original number representation.
    return projectionProbe(value)?.mode === "plan"
      ? projectionGroup(value, [value, result], "anyOf")
      : result;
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

    if (hasGroup(evaluation?.data)) {
      Object.assign(data, { [integerGroup]: evaluation.data[integerGroup] });
    }

    return { data, [indices]: true };
  });
}

interface ItemKey {
  id: number;
  height: number;
  binary: boolean;
}

// Intern each distinct JSON value once per comparison. Parent keys contain
// only child IDs, so shared descendants never expand into repeated strings.
function itemKeys() {
  const keys = new Map<string, ItemKey>();
  const visited = new WeakMap<object, ItemKey | null>();

  function intern(signature: string, height = 0, binary = false) {
    const previous = keys.get(signature);

    if (previous) {
      return previous;
    }

    const key = { id: keys.size, height, binary };
    keys.set(signature, key);

    return key;
  }

  function visit(value: DecodedBody["data"], depth = 0): ItemKey | null {
    checkValidation(depth);

    if (value instanceof JsonNumber) {
      return intern(
        scalarText(decimalInteger(value.source, 19) ?? value.value)
      );
    }

    if (isNumber(value)) {
      return intern(scalarText(value));
    }

    if (value instanceof Blob) {
      return intern("binary", 0, true);
    }

    if (!isContainer(value)) {
      return intern(isString(value) ? JSON.stringify(value) : String(value));
    }

    const previous = visited.get(value);

    if (previous !== undefined) {
      if (previous) {
        checkValidation(depth + previous.height, 0);
      }

      return previous;
    }

    // A null entry is on the active path. A completed entry may be reused.
    visited.set(value, null);
    const array = Array.isArray(value);
    const names = array ? [] : Object.keys(value);
    names.sort();
    const length = array ? value.length : names.length;
    const fields: string[] = [];
    let height = 0;
    let binary = false;

    for (let index = 0; index < length; index += 1) {
      const name = names[index];
      const child = visit(ownValue(value, name ?? String(index)), depth + 1);

      if (!child) {
        return null;
      }

      height = Math.max(height, child.height + 1);
      binary ||= child.binary;
      fields.push(
        name === undefined
          ? String(child.id)
          : `${JSON.stringify(name)}:${child.id}`
      );
    }

    const signature = fields.join(",");

    const key = intern(
      array ? `[${signature}]` : `{${signature}}`,
      height,
      binary
    );

    visited.set(value, key);

    return key;
  }

  return visit;
}

export function duplicateItem(items: readonly unknown[]) {
  if (items.length < 2) {
    return null;
  }

  const seen = new Set<number>();
  const keyOf = itemKeys();

  for (let index = 0; index < items.length; index += 1) {
    const key = keyOf(items[index]);

    if (!key || seen.has(key.id)) {
      return { index, key };
    }

    seen.add(key.id);
  }

  return null;
}

/** @public */
export function uniqueItems() {
  return z.transform((value, context) => {
    const duplicate = Array.isArray(value) ? duplicateItem(value) : null;

    if (duplicate) {
      const { index, key } = duplicate;
      let message = "Duplicate array item";

      if (!key) {
        message = "Cannot compare cyclic items for uniqueness";
      } else if (key.binary) {
        message = "Cannot compare binary items for uniqueness";
      }

      context.issues.push({
        code: "custom",
        path: [index],
        input: value,
        message,
      });
    }

    return value;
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

function integerConflicts() {
  return { members: new Set<number>(), unsafe: false };
}

type ProjectionMode = ReturnType<typeof integerConflicts> | "share" | "wire";

function projectedFields(value: DecodedBody["data"]) {
  if (hasEvaluation(value) || hasIndices(value)) {
    return value.data;
  }

  return isContainer(value) ? value : undefined;
}

function mergeInteger(
  integer: bigint,
  data: DecodedBody["data"],
  projections: DecodedBody["data"][],
  mode?: ProjectionMode
) {
  if (mode === "share") {
    return new JsonNumber(Number(integer), String(integer), integer);
  }

  if (
    mode !== undefined &&
    mode !== "wire" &&
    !(data instanceof JsonNumber && data.shared === integer)
  ) {
    // Even a field with no numeric sibling can be lost if a conflict
    // elsewhere forces us to discard the arm that converted this field.
    mode.unsafe ||=
      data instanceof JsonNumber && !Number.isSafeInteger(data.value);

    for (const [index, projection] of projections.entries()) {
      if (isNumber(projection)) {
        mode.members.add(index);
      }
    }
  }

  return integer;
}

// Zod can strip undeclared fields or return a complete input unchanged.
// Only copy a path after a validator actually changed its representation.
function mergeData(
  data: DecodedBody["data"],
  projections: DecodedBody["data"][],
  mode?: ProjectionMode,
  depth = 0
): DecodedBody["data"] {
  if ((!validation.int64 && mode !== "wire") || data instanceof Blob) {
    return data;
  }

  const integer = projections.find(isBigInt);

  if (integer !== undefined) {
    return mergeInteger(integer, data, projections, mode);
  }

  if (data instanceof JsonNumber) {
    if (mode === "wire") {
      return wireNumber(data.value, data.source);
    }

    if (mode === "share") {
      return data;
    }

    const tokens = activeIntegers?.tokens;

    return tokens
      ? (projections.find(
          (item) => item instanceof JsonNumber && tokens.has(item)
        ) ?? data.value)
      : data.value;
  }

  if (!isContainer(data)) {
    return data;
  }

  checkValidation(depth);
  const fields = projections.map(projectedFields);
  let result = data;

  for (const key of Object.keys(data)) {
    const projected =
      mode === "wire" ||
      fields.some(
        (field) =>
          field !== undefined && field !== data && Object.hasOwn(field, key)
      );

    if (!projected || deferredField(data, key)) {
      continue;
    }

    const original = ownValue(data, key);
    const values = fields.map((field) => ownValue(field, key));
    const converted = mergeData(original, values, mode, depth + 1);

    if (!Object.is(original, converted)) {
      if (result === data) {
        result = copyFields(data);
      }

      setField(result, key, converted);
    }
  }

  return result;
}

// JSON revivers also visit fields absent from the schema. Unwrap every
// remaining number token before returning a response to the caller.
export function decodedData(
  data: DecodedBody["data"],
  projections: DecodedBody["data"][]
) {
  return isContainer(data) && unrevivedJson.has(data)
    ? data
    : mergeData(data, projections, "wire");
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

      return result.success ? mergeData(value, [result.data], "share") : value;
    }),
    schema
  );
}

/** A conditional literal checks the value and allows either representation. @public */
export function integerLiteral(value: number) {
  const literal = z.literal([value, BigInt(value)]);

  return z.transform((input, context) => {
    const parsed = parseValue(literal, JsonNumber.literal(input), context);

    return projectionProbe(input)?.mode === "plan" ? input : parsed;
  });
}

/** @public */
export function conditionalSchema(
  condition: z.ZodMiniType,
  then: z.ZodMiniType | undefined,
  otherwise: z.ZodMiniType,
  checksConditionalInteger = false
) {
  return z.transform((value, context) => {
    // A condition tests the original numeric value before choosing which
    // branch can contribute a projection, including during a dictionary probe.
    const match = condition.safeParse(JsonNumber.token(value), jsonErrors);

    if (!match.success) {
      return parseValue(otherwise, value, context);
    }

    if (then === undefined) {
      if (checksConditionalInteger && activeIntegers && isNumber(match.data)) {
        if (isBigInt(value)) {
          activeIntegers.required = true;
        } else if (activeIntegers.tokens && value instanceof JsonNumber) {
          const ordinary = new JsonNumber(value.value, value.source);
          activeIntegers.tokens.add(ordinary);

          return ordinary;
        }
      }

      return mergeEvaluations(value, [match.data]);
    }

    const consequent = parseValue(then, value, context);

    const projections = [match.data, consequent];

    if (projectionProbe(value)?.mode === "plan") {
      return mergeEvaluations(
        projectedFields(consequent) ?? consequent,
        projections
      );
    }

    const data = mergeData(
      value,
      isInt64Probe(value) ? projections : [consequent]
    );

    return mergeEvaluations(data, projections);
  });
}

function projectionInput(
  value: DecodedBody["data"],
  probe: ProjectionProbe,
  depth = 0,
  copies = new WeakMap<object, object>()
): DecodedBody["data"] {
  // During planning, a numeric token distinguishes an untyped result from a
  // validator that returned a number. During checking, forbid further coercion.
  if (isNumber(value) && Number.isSafeInteger(value)) {
    const token = new JsonNumber(value, String(value));
    projectionInputs.set(token, probe);

    return token;
  }

  if (!isContainer(value) || value instanceof Blob) {
    return value;
  }

  if (value instanceof JsonNumber) {
    const token = new JsonNumber(value.value, value.source, value.shared);
    projectionInputs.set(token, probe);

    return token;
  }

  const previous = copies.get(value);

  if (previous) {
    return previous;
  }

  checkValidation(depth);
  const copy = emptyContainer(value);
  copies.set(value, copy);
  projectionInputs.set(copy, probe);

  for (const key of Object.keys(value)) {
    deferField(copy, key, () => {
      const child =
        probe.mode === "check" && isContainer(probe.original)
          ? ({
              mode: "check",
              original: ownValue(probe.original, key),
            } as const)
          : probe;

      return projectionInput(ownValue(value, key), child, depth + 1, copies);
    });
  }

  return copy;
}

// Use one variable per input path. Repeated references to the same object
// can have different constraints at different positions.
function integerBranch(
  root: IntegerPath,
  projections: DecodedBody["data"][],
  depth = 0
): IntegerBranch {
  const branch = new IntegerBranch();

  function add(
    path: IntegerPath,
    projection: DecodedBody["data"],
    level: number
  ) {
    if (isBigInt(projection)) {
      branch.requireBigInt(path, projection);

      return;
    }

    if (isNumber(projection)) {
      branch.requireNumber(path, projection);

      return;
    }

    const data = projectedFields(projection);

    // An untyped validator returns its input token unchanged.
    if (
      !data ||
      projectionInputs.has(data) ||
      data instanceof JsonNumber ||
      data instanceof Blob
    ) {
      return;
    }

    checkValidation(level);

    if (hasGroup(data)) {
      const { kind, members } = data[integerGroup];

      if (kind === "anyOf") {
        branch.anyOf(
          path,
          members.map((member) => integerBranch(path, [member], level + 1))
        );
      } else {
        for (const member of members) {
          add(path, member, level + 1);
        }
      }
    }

    for (const key of Object.keys(data)) {
      path.fields ??= new Map();
      const child = path.fields.get(key) ?? {};
      path.fields.set(key, child);
      add(child, ownValue(data, key), level + 1);
    }
  }

  for (const projection of projections) {
    add(root, projection, depth);
  }

  return branch;
}

function compatibleProjection(
  value: DecodedBody["data"],
  schemas: z.ZodMiniType[]
) {
  const input = projectionInput(value, { mode: "plan" });
  const root: IntegerPath = {};
  const projections: DecodedBody["data"][] = [];

  for (const schema of schemas) {
    const result = schema.safeParse(input, jsonErrors);

    if (!result.success) {
      return null;
    }

    projections.push(result.data);
  }

  const constraints = integerBranch(root, projections);

  return constraints.solve(
    root,
    (work) => {
      checkValidation(0, work);
    },
    (projection) => {
      const data = mergeData(value, [projection]);

      const candidate = projectionInput(data, {
        mode: "check",
        original: value,
      });

      return schemas.every(
        (schema) => schema.safeParse(candidate, jsonErrors).success
      )
        ? { data }
        : null;
    }
  );
}

function matchingProjections(
  members: z.ZodMiniType[],
  value: DecodedBody["data"],
  first?: { index: number; data: DecodedBody["data"] },
  literals?: Record<number, z.ZodMiniType[]>
) {
  const projections: DecodedBody["data"][] = [];

  for (let i = first?.index ?? 0; i < members.length; i += 1) {
    const result =
      first?.index === i
        ? { success: true, data: first.data }
        : members[i]?.safeParse(value, jsonErrors);

    if (result?.success === true) {
      if (
        isNumber(result.data) &&
        literals?.[i]?.every(
          (other) => !other.safeParse(value, jsonErrors).success
        ) === true
      ) {
        return [result.data];
      }

      projections.push(result.data);
    }
  }

  return projections;
}

function mergeAlternatives(
  value: DecodedBody["data"],
  projections: DecodedBody["data"][],
  choices: z.ZodMiniType,
  union: z.ZodMiniType
) {
  const conflicts = integerConflicts();
  const merged = mergeData(value, projections, conflicts);

  const mergedMatchesAnyBranch =
    conflicts.members.size < projections.length ||
    choices.safeParse(
      projectionInput(merged, { mode: "check", original: value })
    ).success;

  if (mergedMatchesAnyBranch) {
    return mergeEvaluations(merged, projections);
  }

  // The first match can round a wire integer that another arm can retain.
  const alternative = conflicts.unsafe
    ? compatibleProjection(value, [union])
    : null;

  return mergeEvaluations(
    alternative?.data ?? mergeData(value, [projections[0]]),
    projections
  );
}

/** Combine int64 conversions from matching anyOf branches. @public */
export function anyOfSchema(
  members: z.ZodMiniType[],
  literals?: Record<number, z.ZodMiniType[]>
) {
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

  const union: z.ZodMiniType = z.transform((value, context) => {
    if (isInt64Probe(value)) {
      return JsonNumber.probeChoice(members, value);
    }

    const match = parseValue(choices, value, context);

    if (context.issues.length) {
      return z.NEVER;
    }

    const probe = projectionProbe(value);

    const exact =
      isBigInt(match.data) && !Number.isSafeInteger(JsonNumber.number(value));

    if (
      (probe?.mode !== "plan" && exact) ||
      !(isNumber(value) || isContainer(value))
    ) {
      return match.data;
    }

    const collect = Array.isArray(value)
      ? validation.collectItems
      : validation.collectProperties;

    if (probe?.mode === "check") {
      // The candidate needs one compatible arm, but unevaluated keywords
      // still see annotations from every arm that matched the original input.
      return collect
        ? mergeEvaluations(value, matchingProjections(members, probe.original))
        : match.data;
    }

    if (!collect && !validation.int64) {
      return match.data;
    }

    const projections = matchingProjections(
      members,
      value,
      match,
      probe ? undefined : literals
    );

    if (projections.length === 1) {
      return projections[0];
    }

    if (probe?.mode === "plan" && isContainer(value)) {
      return projectionGroup(value, projections, "anyOf");
    }

    return mergeAlternatives(value, projections, choices, union);
  });

  return union;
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

function checkInputFields(count: number) {
  if (snapshotFields + count > 2_000_000) {
    throw new TypeError(
      "Validation exceeds the maximum number of input fields.",
      {
        cause: validationLimit,
      }
    );
  }
}

// Inspect descriptors without evaluating getters. A shared subtree contributes
// its height on every path, but its fields are charged only once.
function inspectInput(value: DecodedBody["data"], mode: "input" | "snapshot") {
  const heights = new WeakMap<object, number>();
  let fields = 0;

  function inspect(source: DecodedBody["data"], depth: number): number | false {
    if (
      !isContainer(source) ||
      source instanceof Blob ||
      source instanceof JsonNumber
    ) {
      return -1;
    }

    const height = heights.get(source);

    if (height !== undefined) {
      if (height >= 0) {
        checkValidation(depth + height, 0);
      }

      return height;
    }

    // An edge to a node still on the stack ends this path. A validator
    // following the cycle remains subject to the validation depth limit.
    heights.set(source, -1);
    checkValidation(depth, 0);
    const keys = Object.keys(source);

    if (mode === "input") {
      const array = Array.isArray(source);
      fields += keys.length;
      checkInputFields(fields);

      if (
        Object.getPrototypeOf(source) !==
          (array ? Array.prototype : Object.prototype) ||
        Object.getOwnPropertyNames(source).length !==
          keys.length + Number(array)
      ) {
        return false;
      }
    }

    let longest = 0;

    for (const key of keys) {
      const field: { value?: unknown } | undefined =
        Object.getOwnPropertyDescriptor(source, key);

      if (!field || !("value" in field)) {
        if (mode === "input") {
          return false;
        }

        continue;
      }

      const child = inspect(field.value, depth + 1);

      if (child === false) {
        return false;
      }

      longest = Math.max(longest, child + 1);
    }

    heights.set(source, longest);

    return longest;
  }

  if (inspect(value, 0) === false) {
    return false;
  }

  // Only one pass charges shared objects to the public parse's field budget.
  snapshotFields += fields;

  return true;
}

// If a getter can mutate a sibling, snapshot both before reading either.
function modelSnapshot(value: DecodedBody["data"]) {
  const copies = new WeakMap<object, object>();
  const accessors: [object, string][] = [];
  let shared = false;
  let extended = false;

  function read(
    source: DecodedBody["data"],
    depth = 0,
    deferred = false
  ): DecodedBody["data"] {
    if (
      !isContainer(source) ||
      source instanceof Blob ||
      source instanceof JsonNumber
    ) {
      return source;
    }

    extended ||= deferred;
    const previous = copies.get(source);

    if (previous) {
      shared = true;

      return previous;
    }

    checkValidation(depth, 0);
    const keys = Object.keys(source);
    checkInputFields(keys.length);
    snapshotFields += keys.length;

    const copy = emptyContainer(source);
    copies.set(source, copy);

    for (const key of keys) {
      const field: { value?: unknown } | undefined =
        Object.getOwnPropertyDescriptor(source, key);

      if (field && "value" in field) {
        setField(copy, key, read(field.value, depth + 1));
        continue;
      }

      accessors.push([copy, key]);
      deferField(copy, key, () => read(ownValue(source, key), depth + 1, true));
    }

    return copy;
  }

  const input = read(value);

  if (shared) {
    inspectInput(input, "snapshot");
  }

  function finish() {
    // An unread accessor can still contribute to required or dependent keys.
    for (const [copy, key] of accessors) {
      if (Object.getOwnPropertyDescriptor(copy, key)?.get) {
        Object.defineProperty(copy, key, { writable: true });
      }
    }

    // A getter can extend a subtree after its height was first computed.
    if (shared && extended) {
      inspectInput(input, "snapshot");
    }
  }

  return { input, finish };
}

interface ConditionalIntegerCheck {
  required: boolean;
  tokens?: WeakSet<JsonNumber>;
}

let activeIntegers: ConditionalIntegerCheck | undefined;

function unprojectedInteger(
  input: DecodedBody["data"],
  output: DecodedBody["data"],
  tokens: WeakSet<JsonNumber>,
  depth = 0
): boolean {
  if (input instanceof JsonNumber) {
    return output instanceof JsonNumber && tokens.has(output);
  }

  const projected = projectedFields(output);

  if (!isContainer(input) || !projected || input === projected) {
    return false;
  }

  checkValidation(depth);

  return Object.keys(projected).some(
    (key) =>
      !deferredField(input, key) &&
      unprojectedInteger(
        ownValue(input, key),
        ownValue(projected, key),
        tokens,
        depth + 1
      )
  );
}

function checkIntegerProjections(
  schema: z.ZodMiniType,
  input: RequestInput["body"],
  context: z.core.ParsePayload,
  integers: ConditionalIntegerCheck
) {
  const probe = JsonNumber.token(input);

  if (probe === input) {
    return;
  }

  const tokens = new WeakSet<JsonNumber>();
  integers.tokens = tokens;
  const projected = parseValue(schema, probe, context);

  if (!context.issues.length && unprojectedInteger(probe, projected, tokens)) {
    context.issues.push({
      code: "custom",
      input,
      message: "A bigint requires an active int64 field.",
    });
  }
}

function parseInput(
  schema: z.ZodMiniType,
  input: RequestInput["body"],
  context: z.core.ParsePayload
) {
  if (!validation.conditionalIntegers || !isContainer(input)) {
    return parseValue(schema, input, context);
  }

  const previous = activeIntegers;
  activeIntegers = { required: false };

  try {
    const parsed = parseValue(schema, input, context);

    if (activeIntegers.required && !context.issues.length) {
      checkIntegerProjections(schema, input, context, activeIntegers);
    }

    return parsed;
  } finally {
    activeIntegers = previous;
  }
}

function parseModel(
  schema: z.ZodMiniType,
  value: DecodedBody["data"],
  context: z.core.ParsePayload,
  publicModel: boolean
) {
  if (!publicModel && !validation.conditionalIntegers) {
    return parseValue(schema, value, context);
  }

  const snapshot = inspectInput(value, "input") ? null : modelSnapshot(value);
  const input = snapshot?.input ?? value;
  const parsed = parseInput(schema, input, context);

  if (context.issues.length) {
    return z.NEVER;
  }

  snapshot?.finish();

  return publicModel ? mergeData(input, [parsed]) : parsed;
}

/** @public */
export function boundedSchema(
  schema: z.ZodMiniType,
  depth: number,
  target: z.ZodMiniType | "request" | null,
  offsets?: ReadonlyMap<z.ZodMiniType, number>
) {
  const publicModel = target === null;
  const cachedValidator = target === "request" ? null : target;

  return z.transform((value, context) => {
    const root = activeDepth === 0;
    const boundary = root || cachedValidator === null;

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

    if (cachedValidator === null) {
      scalarResults = null;
    }

    try {
      const scalar = isScalar(value) && !z.config().customError;

      const previous =
        cachedValidator && scalar
          ? previousScalar(cachedValidator, value)
          : null;

      if (previous) {
        return previous.output;
      }

      checkValidation(activeDepth);

      if (boundary) {
        return parseModel(schema, value, context, publicModel);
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

    const mode = projectionProbe(value)?.mode;

    if (mode === "plan" && isContainer(value)) {
      return projectionGroup(value, projections, "allOf");
    }

    if (mode === "check") {
      return mergeEvaluations(value, projections);
    }

    const conflicts =
      schemas.length > 1 && validation.int64 && !isInt64Probe(value)
        ? integerConflicts()
        : undefined;

    const merged = mergeData(value, projections, conflicts);

    if (!conflicts || conflicts.members.size === 0) {
      return mergeEvaluations(merged, projections);
    }

    const candidate = projectionInput(merged, {
      mode: "check",
      original: value,
    });

    const issues = schemas
      .filter((_, index) => conflicts.members.has(index))
      .flatMap(
        (schema) => schema.safeParse(candidate, jsonErrors).error?.issues ?? []
      );

    if (!issues.length) {
      return mergeEvaluations(merged, projections);
    }

    const alternative = compatibleProjection(value, schemas);

    if (alternative) {
      return mergeEvaluations(alternative.data, projections);
    }

    for (const issue of issues) {
      const payload = { input: issue.input };
      context.issues.push(Object.assign(payload, { ...issue }));
    }

    return z.NEVER;
  });
}

// A complete sequence is the intersection of the array schema and an
// array of itemSchema. Keep early item errors and reuse their projections.
// Only conflicting representations need a joint parse of the original tokens.
export function sequenceBuffer(
  validator: z.ZodMiniType | undefined,
  itemValidator: z.ZodMiniType | undefined
) {
  const values: unknown[] = [];
  const projections: unknown[] = [];

  function append(value: DecodedBody["data"]) {
    const item = itemValidator?.safeParse(value, jsonErrors);

    if (item && !item.success) {
      return item;
    }

    values.push(value);

    if (validation.int64 && item) {
      projections.push(item.data);
    }

    return item;
  }

  function finish() {
    if (!validator) {
      return { success: true as const, data: projections };
    }

    const whole = validator.safeParse(values, jsonErrors);

    if (!whole.success || !itemValidator || !validation.int64) {
      return whole;
    }

    const conflicts = integerConflicts();
    const data = mergeData(values, [whole.data, projections], conflicts);

    if (!conflicts.members.size) {
      return { success: true as const, data };
    }

    const both = allOfSchema(validator, z.array(itemValidator));

    return boundedSchema(both, 1, both).safeParse(values, jsonErrors);
  }

  return { append, finish, values };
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
    const fields: typeof data = { __proto__: null };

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
  patterns: [Pick<RegExp, "test">, z.ZodMiniType][],
  additional?: z.ZodMiniType
) {
  return z.transform((value, context) => {
    const parsed = parseValue(declared, value, context);

    if (context.issues.length || !isRecord(parsed) || !isRecord(value)) {
      return z.NEVER;
    }

    for (const key of Object.keys(value)) {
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
          value: parseValue(check, ownValue(value, key), context, key),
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
