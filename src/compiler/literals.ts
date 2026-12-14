import * as z from "zod/mini";

import {
  isNumber,
  isRecord,
  isString,
  list,
  strings,
} from "../input/values.ts";
import type { Graph, JsonValue, NodeRef, Raw } from "../ir.ts";
import { GenerationError } from "../ir.ts";
import { containerHint, usesInt64 } from "./composition.ts";
import { scalarPredicate } from "./constraints.ts";
import type { Member } from "./types.ts";
import { getString } from "./types.ts";

export const legacyNullable = (graph: Graph, schema: Raw): boolean =>
  graph.dialect !== "3.1" &&
  (schema["nullable"] === true || schema["x-nullable"] === true);

const typesOf = (schema: Raw): string[] => {
  const { type } = schema;

  return isString(type) ? [type] : strings(type);
};

export const inferredType = (schema: Raw): string[] => {
  const types = typesOf(schema);

  if (types.length > 0) {
    return types;
  }

  const container = containerHint(schema);

  return container === undefined ? [] : [container];
};

const valueMatches = (value: JsonValue, type: string) =>
  type === "integer"
    ? Number.isInteger(value)
    : z.util.getParsedType(value) === type;

const metadata = (
  values: JsonValue | undefined,
  value: JsonValue,
  index: number,
  nonNullIndex: number,
  length: number
): string => {
  if (isRecord(values) && isString(value)) {
    return getString(values[value]);
  }

  const items = list(values);

  return getString(items[items.length === length ? index : nonNullIndex]);
};

const enumMembers = (schema: Raw): Member[] => {
  const values = list(schema["enum"]);

  const metadataOf = (...keys: string[]) =>
    keys
      .map((key) => schema[key])
      .find((value) => value !== undefined && value !== null);

  const names = metadataOf(
    "x-enumNames",
    "x-enum-varnames",
    "x-enum-names",
    "x-enumnames",
    "xEnumNames"
  );

  const descriptions = metadataOf(
    "x-enumDescriptions",
    "x-enum-descriptions",
    "x-enumdescriptions",
    "xEnumDescriptions"
  );

  let nonNullIndex = 0;

  return values.map((value, index) => {
    const member = {
      value,
      index,
      label: metadata(names, value, index, nonNullIndex, values.length),
      description: metadata(
        descriptions,
        value,
        index,
        nonNullIndex,
        values.length
      ),
    };

    if (value !== null) {
      nonNullIndex += 1;
    }

    return member;
  });
};

const memberOf = (value: JsonValue): Member => ({
  value,
  index: 0,
  label: "",
  description: "",
});

export const acceptsAll = (constraint: JsonValue | undefined): boolean =>
  constraint === true ||
  (isRecord(constraint) && Object.keys(constraint).length === 0);

function equalJson(
  left: JsonValue,
  right: JsonValue | undefined,
  comparedPairs = new Map<object, Set<object>>()
): boolean {
  if (left === right) {
    return true;
  }

  if (
    !(Array.isArray(left) || isRecord(left)) ||
    !(Array.isArray(right) || isRecord(right))
  ) {
    return false;
  }

  const matches = comparedPairs.get(left) ?? new Set<object>();

  if (matches.has(right)) {
    return true;
  }

  comparedPairs.set(left, matches.add(right));

  if (Array.isArray(left)) {
    return (
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => equalJson(item, right[index], comparedPairs))
    );
  }

  return (
    !Array.isArray(right) &&
    Object.keys(left).length === Object.keys(right).length &&
    Object.entries(left).every(
      ([key, item]) =>
        Object.hasOwn(right, key) && equalJson(item, right[key], comparedPairs)
    )
  );
}

export function literals(schema: Raw) {
  const constant = schema["const"];

  if (Array.isArray(schema["enum"])) {
    const members = enumMembers(schema);

    return constant === undefined
      ? members
      : members.filter(({ value }) => equalJson(value, constant));
  }

  return constant === undefined ? undefined : [memberOf(constant)];
}

function ownCandidates(schema: Raw) {
  const members = literals(schema);

  if (members) {
    return members;
  }

  const types = typesOf(schema);

  return types.length &&
    types.every((type) => type === "null" || type === "boolean")
    ? [true, false, null].map(memberOf)
    : undefined;
}

// Find a finite upper bound first. A single bounded branch suffices for an
// intersection, whereas every branch of a choice must be bounded.
function candidates(
  graph: Graph,
  node: NodeRef,
  seen: Set<string>
): Member[] | undefined {
  if (node.value === false) {
    return [];
  }

  const schema = node.value;

  if (!isRecord(schema) || seen.has(node.id)) {
    return undefined;
  }

  const ancestors = new Set(seen).add(node.id);
  const ref = schema["$ref"];

  if (isString(ref)) {
    const inherited = candidates(graph, graph.resolve(node, ref), ancestors);

    if (
      graph.dialect !== "3.1" ||
      (inherited && !Array.isArray(schema["enum"]))
    ) {
      return inherited;
    }
  }

  const own = ownCandidates(schema);

  if (own) {
    return own;
  }

  for (const index of list(schema["allOf"]).keys()) {
    const branch = candidates(
      graph,
      graph.child(node, "allOf", index),
      ancestors
    );

    if (branch) {
      return branch;
    }
  }

  for (const key of ["oneOf", "anyOf"]) {
    if (Array.isArray(schema[key])) {
      const options = schema[key].map((_, index) =>
        candidates(graph, graph.child(node, key, index), ancestors)
      );

      if (options.every((option) => option !== undefined)) {
        return options.flat();
      }
    }
  }

  return undefined;
}

type Predicate = (value: JsonValue) => boolean | null;

function localPredicate(graph: Graph, schema: Raw): Predicate {
  const types = typesOf(schema);
  const check = scalarPredicate(schema);
  const nullable = legacyNullable(graph, schema);
  const values = schema["enum"];
  const allowed = Array.isArray(values) ? new Set(values) : undefined;
  const constant = schema["const"];

  return (value) => {
    if (nullable && value === null) {
      return true;
    }

    if (types.length && !types.some((type) => valueMatches(value, type))) {
      return false;
    }

    if (allowed && !allowed.has(value)) {
      return false;
    }

    return (constant === undefined || value === constant) && check(value);
  };
}

function predicate(graph: Graph, node: NodeRef, seen: Set<string>): Predicate {
  const schema = node.value;

  if (!isRecord(schema) || seen.has(node.id)) {
    return () => schema !== false;
  }

  const ancestors = new Set(seen).add(node.id);
  const checks: Predicate[] = [];
  const ref = schema["$ref"];

  if (isString(ref)) {
    const inherited = predicate(graph, graph.resolve(node, ref), ancestors);

    if (graph.dialect !== "3.1") {
      return inherited;
    }

    checks.push(inherited);
  }

  checks.push(localPredicate(graph, schema));

  for (const key of ["allOf", "anyOf", "oneOf"]) {
    if (!Array.isArray(schema[key])) {
      continue;
    }

    const options = schema[key].map((_, index) =>
      predicate(graph, graph.child(node, key, index), ancestors)
    );

    if (key === "allOf") {
      checks.push(...options);
    } else if (key === "anyOf") {
      checks.push((value) => {
        const results = new Set(options.map((match) => match(value)));

        return results.has(true) || (results.has(null) ? null : false);
      });
    } else {
      checks.push((value) => {
        const results = options.map((match) => match(value));
        const count = results.filter((result) => result === true).length;

        return count <= 1 && results.includes(null) ? null : count === 1;
      });
    }
  }

  if (schema["if"] !== undefined) {
    const condition = predicate(graph, graph.child(node, "if"), ancestors);
    const then = predicate(graph, graph.child(node, "then"), ancestors);
    const otherwise = predicate(graph, graph.child(node, "else"), ancestors);

    checks.push((value) => {
      const matches = condition(value);

      if (matches === null) {
        return null;
      }

      return matches ? then(value) : otherwise(value);
    });
  }

  if (schema["not"] !== undefined) {
    const excluded = predicate(graph, graph.child(node, "not"), ancestors);
    checks.push((value) => {
      const result = excluded(value);

      return result === null ? null : !result;
    });
  }

  return (value) => {
    let accepted = true;

    for (const check of checks) {
      const result = check(value);

      if (result === false) {
        return false;
      }

      if (result === null) {
        accepted = false;
      }
    }

    return accepted ? true : null;
  };
}

export const finite = (
  graph: Graph,
  node: NodeRef,
  int64 = false
): Member[] | undefined => {
  const members = candidates(graph, node, new Set());

  // Composite literals need the full object or array validator, including nested constraints.
  if (
    !members ||
    members.some(({ value }) => isRecord(value) || Array.isArray(value))
  ) {
    return undefined;
  }

  // A referenced or inherited enum may be nullable even when the enclosing node is not.
  if (graph.dialect !== "3.1" && !members.some(({ value }) => value === null)) {
    members.push(memberOf(null));
  }

  const accepts = predicate(graph, node, new Set());

  const allowed = members.filter(({ value }) => accepts(value) !== false);

  if (int64 || usesInt64(graph, node)) {
    for (const member of allowed) {
      if (isNumber(member.value)) {
        if (!Number.isSafeInteger(member.value)) {
          throw new GenerationError(
            "INPUT_SCHEMA",
            "An int64 constant or enum member cannot be represented exactly as a JavaScript number.",
            node.location
          );
        }

        member.int64 = true;
      }
    }
  }

  return allowed;
};
