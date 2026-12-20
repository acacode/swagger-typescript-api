import type { ToJSOptions } from "yaml";
import * as z from "zod";

import type { SourceLocation } from "../api/contracts.ts";
import { GenerationError } from "../ir.ts";
import type { JsonValue, Raw } from "../ir.ts";
import { isBigInt } from "../runtime/validation.ts";

export const arrayIndex = /^(?:0|[1-9]\d*)$/u;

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

const integerBoundDigits = new WeakMap<Raw, Map<string, string>>();

const exactIntegerKeys = new Set([
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "default",
  "example",
]);

export const integerBound = (schema: Raw, key: string) =>
  integerBoundDigits.get(schema)?.get(key);

export function inheritIntegerBounds(from: Raw, to: Raw) {
  const digits = integerBoundDigits.get(from);

  if (digits) {
    integerBoundDigits.set(to, digits);
  }
}

export const reviveIntegerBound: NonNullable<ToJSOptions["reviver"]> =
  function reviveIntegerBound(
    this: Raw,
    key,
    value,
    context?: { source?: string }
  ) {
    const number = isBigInt(value) ? Number(value) : value;

    if (!isNumber(number) || Number.isSafeInteger(number)) {
      return number;
    }

    if (isString(key) && exactIntegerKeys.has(key)) {
      const digits = isBigInt(value) ? String(value) : context?.source;

      if (digits !== undefined && /^-?\d{16,}$/u.test(digits)) {
        const bounds =
          integerBoundDigits.get(this) ?? new Map<string, string>();

        bounds.set(key, digits);
        integerBoundDigits.set(this, bounds);
      }
    }

    return number;
  };

export const isBoolean = (value: unknown): value is boolean =>
  typeof value === "boolean";

export const list = (value: JsonValue | undefined): JsonValue[] =>
  Array.isArray(value) ? value : [];

export const strings = (value: JsonValue | undefined): string[] =>
  list(value).filter(isString);

// A key named constructor can itself be an accessor. Inspect the prototype
// without reading data properties before the entry traversal.
function plainRecord(value: unknown): value is object {
  if (!z.util.isObject(value)) {
    return false;
  }

  const prototype = Reflect.getPrototypeOf(value);

  return prototype === null || Reflect.getPrototypeOf(prototype) === null;
}

// Zod records omit __proto__. Validate entries so user-provided keys survive unchanged.
export const entriesOf = <T extends z.ZodType>(schema: T) =>
  z.preprocess(
    (value) => (plainRecord(value) ? Object.entries(value) : null),
    z.array(z.tuple([z.string(), schema]))
  );

interface Size {
  height: number;
  count: number;
  snapshot?: Raw | JsonValue[];
}

interface SourceEntry {
  value: unknown;
  key: string | number;
  parent: Size;
}

interface SourceFrame extends SourceEntry {
  value: object;
  children: Iterator<[string | number, unknown]>;
  size: Size;
}

function include(parent: Size, child: Size) {
  parent.height = Math.max(parent.height, child.height + 1);
  parent.count += child.count;
}

export const maxSourceDepth = 512;

export const pointerToken = (key: string | number) =>
  String(key).replaceAll("~", "~0").replaceAll("/", "~1");

function* arrayEntries(
  values: readonly unknown[]
): Generator<[number, unknown]> {
  const { length } = values;

  for (let index = 0; index < length; index += 1) {
    yield [index, Object.hasOwn(values, index) ? values[index] : undefined];
  }
}

function capture(parent: Size, key: string | number, value: JsonValue) {
  if (Array.isArray(parent.snapshot)) {
    parent.snapshot.push(value);
  } else if (parent.snapshot) {
    // Define data properties even for a key such as __proto__.
    Object.defineProperty(parent.snapshot, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
}

function isJsonValue(
  root: unknown,
  source: SourceLocation,
  snapshot?: JsonValue[]
): root is JsonValue {
  const sizes = new WeakMap<object, Size | null>();
  const stack: SourceFrame[] = [];
  let shared = 0;

  function location(key: string | number) {
    // The root frame is already represented by the source pointer.
    const path = stack
      .values()
      .drop(1)
      .map((frame) => pointerToken(frame.key));

    return {
      ...source,
      pointer: [source.pointer, ...path, pointerToken(key)].join("/"),
    };
  }

  function enter({ value, key, parent }: SourceEntry) {
    if (value === null || isString(value) || isBoolean(value)) {
      capture(parent, key, value);
      parent.count += 1;

      return true;
    }

    if (isNumber(value)) {
      capture(parent, key, value);
      parent.count += 1;

      return Number.isFinite(value);
    }

    if (!(Array.isArray(value) || plainRecord(value))) {
      return false;
    }

    const size = sizes.get(value);

    if (size === null) {
      return false;
    }

    if (stack.length + (size?.height ?? 0) > maxSourceDepth) {
      throw new GenerationError(
        "INPUT_DEPTH",
        `Source nesting exceeds ${maxSourceDepth} levels.`,
        location(key)
      );
    }

    if (size) {
      shared += size.count;

      if (shared > 1_000_000) {
        throw new GenerationError(
          "INPUT_EXPANSION",
          "Shared source values expand to more than 1000000 repeated entries.",
          location(key)
        );
      }

      include(parent, size);

      if (size.snapshot) {
        capture(parent, key, size.snapshot);
      }

      return true;
    }

    sizes.set(value, null);

    const children = Array.isArray(value)
      ? arrayEntries(value)
      : Object.entries(value).values();

    const next: Size = { height: 0, count: 1 };

    if (snapshot) {
      next.snapshot = Array.isArray(value) ? [] : {};
      capture(parent, key, next.snapshot);
    }

    stack.push({
      value,
      key,
      parent,
      children,
      size: next,
    });

    return true;
  }

  const parent: Size = { height: 0, count: 0, ...(snapshot && { snapshot }) };

  if (!enter({ value: root, key: "", parent })) {
    return false;
  }

  for (let frame = stack.at(-1); frame; frame = stack.at(-1)) {
    const child = frame.children.next();

    if (child.done === true) {
      sizes.set(frame.value, frame.size);
      include(frame.parent, frame.size);
      stack.pop();
    } else {
      const [key, value] = child.value;

      if (!enter({ value, key, parent: frame.size })) {
        return false;
      }
    }
  }

  return true;
}

// Parsed files belong to the loader. For caller-owned documents, capture the
// values during validation so no later pass has to read a getter again.
export const documentAt = (
  source: SourceLocation,
  mode: "parsed" | "snapshot" = "parsed"
) =>
  z.transform((value, ctx) => {
    const snapshot: JsonValue[] | undefined =
      mode === "snapshot" ? [] : undefined;

    if (isJsonValue(value, source, snapshot)) {
      return snapshot?.[0] ?? value;
    }

    ctx.addIssue("Expected a JSON-compatible document.");

    return z.NEVER;
  });

export const jsonDocument = documentAt(
  { uri: "memory:/openapi", pointer: "" },
  "snapshot"
);
