import type { DecodedBody } from "./types.ts";
import {
  decimalInteger,
  isContainer,
  isNumber,
  ownValue,
  wireNumber,
} from "./validation.ts";

// The transport shares these bindings with the schema backend. In a plain
// client only output fields with a different wire representation need a codec.
/** @public */
export const jsonErrors = null;

/** @public */
export const validation = { int64: false };

/** @public */
export class JsonNumber {
  readonly value: number;
  readonly source: string;

  constructor(value: number, source: string) {
    this.value = value;
    this.source = source;
  }
}

export type TagValue = string | number | boolean | null;

export interface IntegerPlan {
  kind?: "choice" | "array" | "object";
  integer?: true | readonly number[];
  tags?: readonly (readonly [string, readonly TagValue[]])[];
  fields?: readonly (readonly [string, number, true?])[];
  patterns?: readonly (readonly [string, number])[];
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

function matchesPlan(plan: IntegerPlan, value: DecodedBody["data"]) {
  if (plan.kind === "array") {
    return Array.isArray(value);
  }

  return plan.kind !== "object" || !Array.isArray(value);
}

function matchesAlternative(plan: IntegerPlan, value: DecodedBody["data"]) {
  if (!isContainer(value)) {
    return true;
  }

  if (
    plan.fields?.some(
      ([key, , required]) => required === true && !Object.hasOwn(value, key)
    ) === true
  ) {
    return false;
  }

  return (
    plan.tags?.every(([name, tags]) => {
      const field = ownValue(value, name);
      const tag = field instanceof JsonNumber ? field.value : field;

      return tags.some((candidate) => candidate === tag);
    }) ?? true
  );
}

// Flatten references at the same location before descending to a child.
// In particular, a recursive model can contribute several paths to an ID.
function integerPlans(
  value: DecodedBody["data"],
  plans: Readonly<Record<number, IntegerPlan>>,
  roots: number[]
) {
  const seen = new Set(roots);
  const result: IntegerPlan[] = [];

  for (const index of seen) {
    const plan = plans[index];

    if (plan && matchesPlan(plan, value)) {
      result.push(plan);

      for (const next of plan.alternatives ?? []) {
        seen.add(next);
      }
    }
  }

  // Only narrow alternatives. A missing key on a plain object must not
  // prevent decoding its other fields when validation is disabled.
  if (result.some((plan) => plan.kind === "choice")) {
    return result.filter((plan) => matchesAlternative(plan, value));
  }

  return result;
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

function projectIntegers(
  value: DecodedBody["data"],
  plans: Readonly<Record<number, IntegerPlan>>,
  roots: number[]
): DecodedBody["data"] {
  const selected = integerPlans(value, plans, roots);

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
      const projected = projectIntegers(item, plans, [...children]);

      if (item !== projected) {
        Reflect.set(value, key, projected);
      }
    }
  }

  return value;
}

/** @public */
export function integerDecoder(
  plans: Readonly<Record<number, IntegerPlan>>,
  root: number
): RuntimeValidator {
  function parse(value: DecodedBody["data"]) {
    return projectIntegers(value, plans, [root]);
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
