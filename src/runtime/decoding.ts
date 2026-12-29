import type { DecodedBody } from "./types.ts";
import {
  decimalInteger,
  exactIntegerToken,
  isBigInt,
  isContainer,
  isIntegerToken,
  isNumber,
  isRecord,
  isString,
  ownValue,
  wireNumber,
} from "./validation.ts";

// The transport shares these bindings with the schema backend. In a plain
// client only output fields with a different wire representation need a codec.
/** @public */
export const jsonErrors = null;

/** @public */
export const validation = { int64: false, decimals: false };

/** @public */
export class JsonNumber {
  readonly value: number;
  readonly source: string;

  constructor(value: number, source: string) {
    this.value = value;
    this.source = source;
  }
}

type TagValue = string | number | boolean | null;

export interface IntegerPlan {
  kind?:
    | "choice"
    | "array"
    | "object"
    | "untyped"
    | "integer"
    | "number"
    | "boolean"
    | "string";
  integer?: true | readonly number[];
  allowed?: readonly TagValue[];
  guardOnly?: true;
  fields?: readonly (readonly [name: string, child: number, required?: true])[];
  patterns?: readonly (readonly [string, number])[];
  min?: number;
  max?: number;
  item?: number;
  alternatives?: readonly number[];
}

type Conversion =
  | { success: true; data: unknown }
  | { success: false; error: unknown; data?: never };

/** @public */
export interface RuntimeValidator {
  safeParse(value: DecodedBody["data"], options?: null): Conversion;
  parse(value: DecodedBody["data"]): DecodedBody["data"];
}

function integerValue(value: DecodedBody["data"]) {
  if (value instanceof JsonNumber) {
    const exact = decimalInteger(value.source, 19);

    if (exact !== null) {
      return exact;
    }
  }

  return isNumber(value) && Number.isSafeInteger(value) ? BigInt(value) : value;
}

type Plans = Readonly<Record<number, IntegerPlan>>;

type Match = (index: number, value: DecodedBody["data"]) => boolean;

function matchesPlan(plan: IntegerPlan, value: DecodedBody["data"]) {
  if (plan.allowed) {
    if (value instanceof JsonNumber) {
      return (
        plan.allowed.includes(value.value) &&
        exactIntegerToken(value.value, value.source)
      );
    }

    if (isBigInt(value)) {
      return plan.allowed.some(
        (candidate) =>
          isNumber(candidate) &&
          Number.isInteger(candidate) &&
          BigInt(candidate) === value
      );
    }

    const allowed: readonly unknown[] = plan.allowed;

    return allowed.includes(value);
  }

  if (plan.kind === "array") {
    return Array.isArray(value);
  }

  if (plan.kind === "object") {
    return isRecord(value) && !(value instanceof JsonNumber);
  }

  if (plan.kind === "number" || plan.kind === "integer") {
    if (isNumber(value)) {
      return plan.kind === "number" || Number.isInteger(value);
    }

    return value instanceof JsonNumber
      ? plan.kind === "number" || isIntegerToken(value.source)
      : isBigInt(value);
  }

  if (plan.kind === "boolean") {
    return value === true || value === false;
  }

  return plan.kind !== "string" || isString(value);
}

function childPlans(selected: IntegerPlan[], key: string) {
  const children = new Set<number>();

  for (const plan of selected) {
    const field = plan.fields?.find(([name]) => name === key);
    let matched = field !== undefined;

    if (field) {
      children.add(field[1]);
    }

    for (const [pattern, child] of plan.patterns ?? []) {
      if (new RegExp(pattern, "u").test(key)) {
        matched = true;
        children.add(child);
      }
    }

    if (!matched && plan.item !== undefined) {
      children.add(plan.item);
    }
  }

  return children;
}

type BranchCheck = Generator<
  [index: number, value: DecodedBody["data"]],
  boolean,
  boolean
>;

function* matchesFields(
  plan: IntegerPlan,
  value: DecodedBody["data"]
): BranchCheck {
  if (!plan.fields || !isContainer(value)) {
    return true;
  }

  for (const [key, , required] of plan.fields) {
    if (required && !Object.hasOwn(value, key)) {
      return false;
    }
  }

  for (const key of Object.keys(value)) {
    for (const child of childPlans([plan], key)) {
      if (!(yield [child, ownValue(value, key)])) {
        return false;
      }
    }
  }

  return true;
}

function* matchesChildren(
  plan: IntegerPlan,
  value: DecodedBody["data"]
): BranchCheck {
  const members = plan.alternatives;

  if (!members) {
    return yield* matchesFields(plan, value);
  }

  if (plan.kind === "untyped") {
    const [number, array, object] = members;

    if (value instanceof JsonNumber || isNumber(value) || isBigInt(value)) {
      return number === undefined || (yield [number, value]);
    }

    const child = Array.isArray(value) ? array : object;

    return !isContainer(value) || child === undefined || (yield [child, value]);
  }

  if (plan.kind === "choice") {
    for (const child of members) {
      if (yield [child, value]) {
        return true;
      }
    }

    return false;
  }

  for (const child of members) {
    if (!(yield [child, value])) {
      return false;
    }
  }

  return true;
}

function branchMatcher(plans: Plans): Match {
  type Matches = Map<number, boolean | "visiting">;

  const results = new Map<DecodedBody["data"], Matches>();

  function* check(index: number, value: DecodedBody["data"]): BranchCheck {
    const plan = plans[index];

    if (!plan) {
      return true;
    }

    if (Array.isArray(value)) {
      const { min = 0, max = Infinity } = plan;

      if (value.length < min || value.length > max) {
        return false;
      }
    }

    if (!plan.alternatives && !plan.fields) {
      return matchesPlan(plan, value);
    }

    const cache: Matches = results.get(value) ?? new Map();
    const known = cache.get(index);

    if (known !== undefined) {
      return known === "visiting" || known;
    }

    results.set(value, cache);
    cache.set(index, "visiting");

    const result =
      matchesPlan(plan, value) && (yield* matchesChildren(plan, value));

    cache.set(index, result);

    return result;
  }

  return (index, value) => {
    const checks = [check(index, value)];
    let result = false;

    for (let top = checks.at(-1); top; top = checks.at(-1)) {
      const step = top.next(result);

      if (step.done === true) {
        checks.pop();
        result = step.value;
      } else {
        checks.push(check(...step.value));
      }
    }

    return result;
  };
}

// Flatten references at the same location before descending to a child.
// In particular, a recursive model can contribute several paths to an ID.
function integerPlans(
  value: DecodedBody["data"],
  plans: Plans,
  roots: number[],
  matches: Match
) {
  const seen = new Set(roots);
  const result: IntegerPlan[] = [];

  for (const index of seen) {
    const plan = plans[index];

    if (plan && !plan.guardOnly && matchesPlan(plan, value)) {
      result.push(plan);

      for (const next of plan.alternatives ?? []) {
        // Narrow before following refs and intersections. The same model
        // can also occur outside a choice, where missing keys are allowed.
        if (
          plan.kind !== "choice" ||
          (!plans[next]?.guardOnly && matches(next, value))
        ) {
          seen.add(next);
        }
      }
    }
  }

  return result;
}

function projectIntegers(
  value: DecodedBody["data"],
  plans: Plans,
  roots: number[],
  matches: Match
): DecodedBody["data"] {
  const selected = integerPlans(value, plans, roots, matches);

  if (!selected.length) {
    return value;
  }

  if (isNumber(value) || value instanceof JsonNumber) {
    const number = isNumber(value) ? value : value.value;

    const wide = selected.some(
      ({ integer }) => integer === true || integer?.includes(number) === true
    );

    return wide ? integerValue(value) : value;
  }

  if (!isContainer(value) || value instanceof Blob) {
    return value;
  }

  for (const key of Object.keys(value)) {
    const children = childPlans(selected, key);

    if (children.size) {
      const item = ownValue(value, key);
      const projected = projectIntegers(item, plans, [...children], matches);

      if (item !== projected) {
        Reflect.set(value, key, projected);
      }
    }
  }

  return value;
}

/** @public */
export function integerDecoder(plans: Plans, root: number): RuntimeValidator {
  function parse(value: DecodedBody["data"]) {
    return projectIntegers(value, plans, [root], branchMatcher(plans));
  }

  return {
    parse,
    safeParse(value) {
      try {
        return { success: true, data: parse(value) };
      } catch (error) {
        return { success: false, error };
      }
    },
  };
}

function unwrapNumbers(value: DecodedBody["data"]): DecodedBody["data"] {
  if (value instanceof JsonNumber) {
    return wireNumber(value.value, value.source);
  }

  if (isContainer(value) && !(value instanceof Blob)) {
    for (const key of Object.keys(value)) {
      const item = ownValue(value, key);
      const unwrapped = unwrapNumbers(item);

      if (item !== unwrapped) {
        Reflect.set(value, key, unwrapped);
      }
    }
  }

  return value;
}

/** @public */
export function decodedData(data: DecodedBody["data"], projections: unknown[]) {
  return validation.int64 ? unwrapNumbers(projections[0] ?? data) : data;
}

/** @public */
export function sequenceBuffer(
  validator: RuntimeValidator | undefined,
  itemValidator: RuntimeValidator | undefined
) {
  const values: unknown[] = [];

  return {
    values,
    append(value: DecodedBody["data"]) {
      const item = itemValidator?.safeParse(value);
      values.push(item?.success === true ? item.data : value);

      return item;
    },
    finish(): Conversion {
      return validator?.safeParse(values) ?? { success: true, data: values };
    },
  };
}
