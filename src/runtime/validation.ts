import * as z from "zod/mini";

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

const int64Probes = new WeakSet<object>();

const isInt64Probe = (value: DecodedBody["data"]) =>
  (Array.isArray(value) || isRecord(value)) && int64Probes.has(value);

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

    if (
      value instanceof JsonNumber &&
      value.shared === undefined &&
      (probe || isInt64Probe(value))
    ) {
      return new JsonNumber(value.value, value.source);
    }

    if (!validation.int64 || !isContainer(value)) {
      return value;
    }

    if (value instanceof JsonNumber || value instanceof Blob) {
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

  static numeric(ordinary: z.ZodMiniType, exact?: z.ZodMiniType) {
    if (!validation.int64 || !validation.sharedInt64) {
      return z.pipe(z.transform(JsonNumber.number), ordinary);
    }

    return z.transform((value, context) => {
      if (value instanceof JsonNumber && value.shared !== undefined) {
        return exact ? parseValue(exact, value.shared, context) : value.shared;
      }

      const number = JsonNumber.number(value);

      return isInt64Probe(value) && isNumber(number)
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

export function parseJson(text: string) {
  if (validation.int64 && text.length > 1024) {
    checkJsonDepth(text);
  }

  const data: unknown = JSON.parse(
    text,
    validation.int64 ? reviveNumber : undefined
  );

  return data;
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

type ProjectionMode = Set<number> | "share" | "wire";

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
    mode instanceof Set &&
    !(data instanceof JsonNumber && data.shared === integer)
  ) {
    for (const [index, projection] of projections.entries()) {
      if (isNumber(projection)) {
        mode.add(index);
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
  if (!validation.int64 || data instanceof Blob) {
    return data;
  }

  const integer = projections.find(isBigInt);

  if (integer !== undefined) {
    return mergeInteger(integer, data, projections, mode);
  }

  if (data instanceof JsonNumber) {
    return mode === "share" ? data : data.value;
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
  return mergeData(data, projections, "wire");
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

/** @public */
export function conditionalSchema(
  condition: z.ZodMiniType,
  then: z.ZodMiniType,
  otherwise: z.ZodMiniType
) {
  return z.transform((value, context) => {
    // A condition tests the original numeric value before choosing which
    // branch can contribute a projection, including during a dictionary probe.
    const match = condition.safeParse(JsonNumber.token(value), jsonErrors);

    if (!match.success) {
      return parseValue(otherwise, value, context);
    }

    const projections = [match.data, parseValue(then, value, context)];

    return mergeEvaluations(mergeData(value, projections), projections);
  });
}

const acceptanceOnlyInputs = new WeakSet<object>();

function copyForAcceptanceCheck(
  value: DecodedBody["data"],
  depth = 0,
  copies = new WeakMap<object, object>()
): DecodedBody["data"] {
  if (
    !isContainer(value) ||
    value instanceof Blob ||
    value instanceof JsonNumber
  ) {
    return value;
  }

  const previous = copies.get(value);

  if (previous) {
    return previous;
  }

  checkValidation(depth);
  const copy = emptyContainer(value);
  copies.set(value, copy);
  acceptanceOnlyInputs.add(copy);

  for (const key of Object.keys(value)) {
    deferField(copy, key, () =>
      copyForAcceptanceCheck(ownValue(value, key), depth + 1, copies)
    );
  }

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
      return JsonNumber.probeChoice(members, value);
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
    const merged = mergeData(value, projections, conflicts);

    const mergedMatchesAnyBranch =
      conflicts.size < projections.length ||
      choices.safeParse(copyForAcceptanceCheck(merged)).success;

    if (mergedMatchesAnyBranch) {
      return mergeEvaluations(merged, projections);
    }

    const first = mergeEvaluations(mergeData(value, [match.data]), projections);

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
  if (Object.is(merged, value)) {
    return merged;
  }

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

// Inspect descriptors without evaluating getters. If a getter can mutate a
// sibling, take the full snapshot before allowing validation to read either.
function plainInput(value: DecodedBody["data"]) {
  const seen = new WeakSet<object>();
  let fields = 0;

  function inspect(source: DecodedBody["data"], depth: number): boolean {
    if (!isContainer(source) || source instanceof Blob || seen.has(source)) {
      return true;
    }

    seen.add(source);
    checkValidation(depth, 0);
    const keys = Object.keys(source);
    const array = Array.isArray(source);
    fields += keys.length;
    checkInputFields(fields);

    if (
      Object.getPrototypeOf(source) !==
        (array ? Array.prototype : Object.prototype) ||
      Object.getOwnPropertyNames(source).length !== keys.length + Number(array)
    ) {
      return false;
    }

    for (const key of keys) {
      const field: { value?: unknown } | undefined =
        Object.getOwnPropertyDescriptor(source, key);

      if (!field || !("value" in field) || !inspect(field.value, depth + 1)) {
        return false;
      }
    }

    return true;
  }

  if (!inspect(value, 0)) {
    return false;
  }

  // Only one pass charges shared objects to the public parse's field budget.
  snapshotFields += fields;

  return true;
}

function modelSnapshot(
  value: DecodedBody["data"],
  accessors: [object, string][]
) {
  const copies = new WeakMap<object, object>();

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
      deferField(copy, key, () => read(ownValue(source, key), depth + 1));
    }

    return copy;
  }

  return read(value);
}

function parseModel(
  schema: z.ZodMiniType,
  value: DecodedBody["data"],
  context: z.core.ParsePayload
) {
  const accessors: [object, string][] = [];
  const input = plainInput(value) ? value : modelSnapshot(value, accessors);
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

  return mergeData(input, [parsed]);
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

    let merged = mergeData(value, projections, conflicts);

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
      const combined = mergeData(value, [merged, ...alternatives]);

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
