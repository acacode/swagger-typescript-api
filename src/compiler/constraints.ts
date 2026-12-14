import * as z from "zod/mini";

import { schemaLayers } from "../dialects/positions.ts";
import { isNumber, isString } from "../input/values.ts";
import type { Graph, JsonValue, NodeRef, Raw } from "../ir.ts";
import { GenerationError } from "../ir.ts";
import { multipleOf } from "../runtime/fetch.ts";
import { propertyPatterns, unicodePattern, usesInt64 } from "./composition.ts";
import type { Context } from "./containers.ts";
import type { Constraint, Expr, NumberRule, StringRule } from "./types.ts";

function numericChecks(schema: Raw): NumberRule[] {
  const checks: NumberRule[] = [];

  for (const [key, kind] of [
    ["minimum", schema["exclusiveMinimum"] === true ? "gt" : "gte"],
    ["maximum", schema["exclusiveMaximum"] === true ? "lt" : "lte"],
    ["exclusiveMinimum", "gt"],
    ["exclusiveMaximum", "lt"],
    ["multipleOf", "multipleOf"],
  ] as const) {
    const value = schema[key];

    if (isNumber(value) && (kind !== "multipleOf" || value > 0)) {
      checks.push({ kind, value });
    }
  }

  return checks;
}

export function invalidPattern(graph: Graph, root: NodeRef) {
  for (const { node, schema } of schemaLayers(graph, root, "validation")) {
    const { pattern } = schema;

    if (
      (isString(pattern) && unicodePattern(pattern) === null) ||
      propertyPatterns(graph, node).some((entry) => entry.pattern === null)
    ) {
      return true;
    }
  }

  return false;
}

const validLength = (value: JsonValue | undefined): value is number =>
  isNumber(value) && Number.isInteger(value) && value >= 0;

// OAS 3.0.4 and 3.1.2 §4.4.2 define maxLength in octets for raw data.
export function withBinaryLimit(type: Expr, max: JsonValue | undefined): Expr {
  return validLength(max)
    ? { kind: "checked", type, constraint: { kind: "binary", max } }
    : type;
}

// Untyped file parts bypass JSON schema lowering. Only $ref and allOf
// contribute unconditional bounds on the same file.
export function binaryPart(graph: Graph, root: NodeRef): Expr {
  let max: number | undefined;

  for (const { schema } of schemaLayers(graph, root, "allOf")) {
    const limit = schema["maxLength"];

    if (validLength(limit) && (max === undefined || limit < max)) {
      max = limit;
    }
  }

  return withBinaryLimit("Blob", max);
}

function stringChecks(schema: Raw, warn?: Context["warn"]): StringRule[] {
  const checks: StringRule[] = [];

  for (const kind of ["minLength", "maxLength"] as const) {
    const value = schema[kind];

    if (validLength(value)) {
      checks.push({ kind, value });
    }
  }

  const { pattern } = schema;

  if (isString(pattern)) {
    const source = unicodePattern(pattern);

    if (source === null) {
      warn?.(
        "The pattern is not a valid Unicode regular expression. Runtime validation skips it."
      );
    } else {
      checks.push({ kind: "regex", value: source.source });
    }
  }

  return checks;
}

const checks = {
  gt: z.gt,
  gte: z.gte,
  lt: z.lt,
  lte: z.lte,
  multipleOf,
  minLength: z.minLength,
  maxLength: z.maxLength,
};

// The compiler filters finite values with the same Zod rules the client will run.
export function scalarPredicate(schema: Raw) {
  let invalid = false;

  const strings = stringChecks(schema, () => {
    invalid = true;
  });

  const numbers = numericChecks(schema);

  const text = strings.length
    ? z
        .string()
        .check(
          ...strings.map((rule) =>
            rule.kind === "regex"
              ? z.regex(new RegExp(rule.value, "u"))
              : checks[rule.kind](rule.value)
          )
        )
    : undefined;

  const numeric = numbers.length
    ? z.number().check(...numbers.map((rule) => checks[rule.kind](rule.value)))
    : undefined;

  return (value: JsonValue) => {
    if (isString(value)) {
      if (text && !text.safeParse(value).success) {
        return false;
      }

      return invalid ? null : true;
    }

    return !numeric || !isNumber(value) || numeric.safeParse(value).success;
  };
}

export function withChecks(
  type: Expr,
  { schema, warn, graph, node, rules }: Context,
  kind: "number" | "string"
): Expr {
  const constraint: Constraint =
    kind === "string"
      ? { kind, rules: stringChecks(schema, warn) }
      : { kind, rules: numericChecks(schema) };

  if (
    constraint.kind === "number" &&
    constraint.rules.some(
      ({ value }) => Number.isInteger(value) && !Number.isSafeInteger(value)
    ) &&
    (rules?.int64 === true || usesInt64(graph, node))
  ) {
    throw new GenerationError(
      "INPUT_SCHEMA",
      "An int64 constraint is outside the safe integer range of the input document. Omit redundant signed 64-bit bounds.",
      node.location
    );
  }

  return constraint.rules.length ? { kind: "checked", type, constraint } : type;
}
