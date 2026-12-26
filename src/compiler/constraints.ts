import * as z from "zod/mini";

import { schemaLayers } from "../dialects/positions.ts";
import { isNumber, isString } from "../input/values.ts";
import type { Graph, JsonValue, NodeRef, Raw } from "../ir.ts";
import { multipleOf } from "../runtime/validation.ts";
import { propertyPatterns, unicodePattern } from "./composition.ts";
import type { TranslationContext } from "./containers.ts";
import { numericChecks, imprecise, checkBound } from "./numbers.ts";
import type { Constraint, TypeExpr, StringRule } from "./types.ts";

export function invalidPattern(
  graph: Graph,
  root: NodeRef,
  valid: Set<string>
) {
  if (valid.has(root.id)) {
    return false;
  }

  const checked: string[] = [];

  for (const { node, schema } of schemaLayers(graph, root, "validation")) {
    const { pattern } = schema;

    if (
      (isString(pattern) && unicodePattern(pattern) === null) ||
      propertyPatterns(graph, node).some((entry) => entry.pattern === null)
    ) {
      return true;
    }

    checked.push(node.id);
  }

  for (const id of checked) {
    valid.add(id);
  }

  return false;
}

const validLength = (value: JsonValue | undefined): value is number =>
  isNumber(value) && Number.isInteger(value) && value >= 0;

// OAS 3.0.4 and 3.1.2 §4.4.2 define maxLength in octets for raw data.
export function withBinaryLimit(
  type: TypeExpr,
  max: JsonValue | undefined
): TypeExpr {
  return validLength(max)
    ? { kind: "checked", type, constraint: { kind: "binary", max } }
    : type;
}

function stringChecks(
  schema: Raw,
  warn?: TranslationContext["warn"]
): StringRule[] {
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
  minLength: z.minLength,
  maxLength: z.maxLength,
};

function checkedNumbers(
  graph: Graph,
  node: NodeRef,
  schema: Raw,
  roots?: NodeRef[]
) {
  const rules = numericChecks(schema);

  if (rules.some(imprecise)) {
    checkBound(graph, node, roots ?? [node]);
  }

  return rules;
}

// The compiler filters finite values with the same Zod rules the client will run.
export function scalarPredicate(graph: Graph, node: NodeRef, schema: Raw) {
  let invalid = false;

  const strings = stringChecks(schema, () => {
    invalid = true;
  });

  const numbers = checkedNumbers(graph, node, schema);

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
    ? z.number().check(
        ...numbers.map(({ kind, value, exact }) => {
          const bound = exact === undefined ? value : BigInt(exact);

          return kind === "multipleOf"
            ? multipleOf(bound)
            : checks[kind](bound);
        })
      )
    : undefined;

  return (value: JsonValue) => {
    if (isString(value)) {
      if (text && !z.validate(text, value)) {
        return false;
      }

      return invalid ? null : true;
    }

    return !numeric || !isNumber(value) || z.validate(numeric, value);
  };
}

export function withChecks(
  type: TypeExpr,
  { schema, warn, graph, node, rules }: TranslationContext,
  kind: "number" | "string"
): TypeExpr {
  const constraint: Constraint =
    kind === "string"
      ? { kind, rules: stringChecks(schema, warn) }
      : { kind, rules: checkedNumbers(graph, node, schema, rules?.roots) };

  return constraint.rules.length ? { kind: "checked", type, constraint } : type;
}
