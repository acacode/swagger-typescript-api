import * as z from "zod";

import type { JsonValue, Raw } from "../ir.ts";

export const isRecord = (value: JsonValue | undefined): value is Raw =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isString = (value: unknown): value is string =>
  typeof value === "string";

export const isNumber = (value: unknown): value is number =>
  typeof value === "number";

export const isBoolean = (value: unknown): value is boolean =>
  typeof value === "boolean";

export const list = (value: JsonValue | undefined): JsonValue[] =>
  Array.isArray(value) ? value : [];

export const strings = (value: JsonValue | undefined): string[] =>
  list(value).filter(isString);

// Zod records omit __proto__. Validate entries so user-provided keys survive unchanged.
export const entriesOf = <T extends z.ZodType>(schema: T) =>
  z.preprocess(
    (value) => (z.util.isPlainObject(value) ? Object.entries(value) : null),
    z.array(z.tuple([z.string(), schema]))
  );

function isJsonValue(
  value: unknown,
  validated = new WeakMap<object, boolean>()
): value is JsonValue {
  if (value === null || isString(value) || isBoolean(value)) {
    return true;
  }

  if (isNumber(value)) {
    return Number.isFinite(value);
  }

  if (!(Array.isArray(value) || z.util.isPlainObject(value))) {
    return false;
  }

  const known = validated.get(value);

  if (known !== undefined) {
    return known;
  }

  // An alias can reuse a completed container. A link to an ancestor is a cycle.
  validated.set(value, false);

  for (const child of Array.isArray(value) ? value : Object.values(value)) {
    if (!isJsonValue(child, validated)) {
      return false;
    }
  }

  validated.set(value, true);

  return true;
}

export const jsonDocument = z.custom<JsonValue>(isJsonValue);
