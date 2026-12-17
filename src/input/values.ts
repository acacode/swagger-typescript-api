import * as z from "zod";

import type { SourceLocation } from "../api/contracts.ts";
import { GenerationError } from "../ir.ts";
import type { JsonValue, Raw } from "../ir.ts";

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

function isJsonValue(root: unknown, source: SourceLocation): root is JsonValue {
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

      return true;
    }

    sizes.set(value, null);

    const children = Array.isArray(value)
      ? value.entries()
      : Object.entries(value).values();

    stack.push({
      value,
      key,
      parent,
      children,
      size: { height: 0, count: 1 },
    });

    return true;
  }

  if (!enter({ value: root, key: "", parent: { height: 0, count: 0 } })) {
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

export const documentAt = (source: SourceLocation) =>
  z.custom<JsonValue>((value) => isJsonValue(value, source));

export const jsonDocument = documentAt({ uri: "memory:/openapi", pointer: "" });
