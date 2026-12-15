import * as z from "zod";

import type { SourceLocation } from "../api/contracts.ts";
import { GenerationError } from "../ir.ts";
import type { JsonValue, Raw } from "../ir.ts";

export const isRecord = (value: JsonValue | undefined): value is Raw =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isString = (value: unknown): value is string =>
  typeof value === "string";

// WHATWG URL parsing can strip whitespace and turn backslashes into separators.
const identifier = /^(?:[A-Za-z\d._~:/?#[\]@!$&'()*+,;=-]|%[\dA-Fa-f]{2})*$/u;
const invalidScheme = /^(?![A-Za-z][A-Za-z\d+.-]*:)[^:/?#]*:/u;
const missingAuthority = /^https?:(?!\/\/[^/?#])/iu;

export function isUriReference(value: string) {
  return (
    identifier.test(value) &&
    !invalidScheme.test(value) &&
    !missingAuthority.test(value) &&
    value.indexOf("#") === value.lastIndexOf("#")
  );
}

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

interface Size {
  height: number;
  count: number;
}

export const maxSourceDepth = 512;

function isJsonValue(root: unknown, source: SourceLocation): root is JsonValue {
  const sizes = new WeakMap<object, Size | null>();
  let shared = 0;

  // Only container edges count towards the existing JSON Pointer limit.
  // A repeated value has a different depth at each use.
  function visit(
    value: unknown,
    pointer: string,
    depth: number,
    parent: Size
  ): value is JsonValue {
    if (value === null || isString(value) || isBoolean(value)) {
      parent.count += 1;

      return true;
    }

    if (isNumber(value)) {
      parent.count += 1;

      return Number.isFinite(value);
    }

    if (!(Array.isArray(value) || z.util.isPlainObject(value))) {
      return false;
    }

    let size = sizes.get(value);

    if (size === null) {
      return false;
    }

    if (depth + (size?.height ?? 0) > maxSourceDepth) {
      throw new GenerationError(
        "INPUT_DEPTH",
        `Source nesting exceeds ${maxSourceDepth} levels.`,
        { ...source, pointer }
      );
    }

    if (size) {
      shared += size.count;

      if (shared > 1_000_000) {
        throw new GenerationError(
          "INPUT_EXPANSION",
          "Shared source values expand to more than 1000000 repeated entries.",
          { ...source, pointer }
        );
      }
    } else {
      sizes.set(value, null);
      size = { height: 0, count: 1 };

      const children = Array.isArray(value)
        ? value.entries()
        : Object.entries(value);

      for (const [key, child] of children) {
        const part = String(key).replaceAll("~", "~0").replaceAll("/", "~1");

        if (!visit(child, `${pointer}/${part}`, depth + 1, size)) {
          return false;
        }
      }

      sizes.set(value, size);
    }

    parent.height = Math.max(parent.height, size.height + 1);
    parent.count += size.count;

    return true;
  }

  return visit(root, source.pointer, 0, { height: 0, count: 0 });
}

export const documentAt = (source: SourceLocation) =>
  z.custom<JsonValue>((value) => isJsonValue(value, source));

export const jsonDocument = documentAt({ uri: "memory:/openapi", pointer: "" });
