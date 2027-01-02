import * as z from "zod/mini";

import {
  integerDigits,
  isNumber,
  isRecord,
  isString,
  list,
} from "../input/values.ts";
import type { Direction, JsonValue, NodeRef, Raw } from "../ir.ts";
import type { KeyPattern } from "../runtime/representations.ts";
import type { PatternSource } from "../runtime/types.ts";

export interface Field {
  name: string;
  required: boolean;
  type: TypeExpr;
  docs?: string;
  evaluated?: false;
  trigger?: true;
  fromIndex?: true;
}

interface PropertyPattern {
  plainNumber?: true;
  source: PatternSource;
  type: TypeExpr;
}

export interface Member {
  value: JsonValue;
  int64?: true | "conditional";
  index: number;
  label: string;
  description: string;
}

export interface EnumMember extends Member {
  value: string | number;
  int64?: true;
}

export interface Enumeration {
  kind: "enum";
  members: EnumMember[];
  nullable: boolean;
}

export type Scalar =
  | "string"
  | "number"
  | "integer"
  | "int64"
  | "boolean"
  | "unknown"
  | "Blob";

export type StringRule =
  | { kind: "minLength" | "maxLength"; value: number }
  | { kind: "regex"; value: string };

export interface NumberRule {
  kind: "gt" | "gte" | "lt" | "lte" | "multipleOf";
  value: number;
  exact?: string;
}

export interface AnnotationKeys {
  possible: string[];
  patterns: Omit<KeyPattern, "value">[];
}

export interface RemainingKeys extends AnnotationKeys {
  additional?: Scalar;
  declared?: Record<string, boolean>;
}

export type Constraint =
  | { kind: "binary"; max: number }
  | { kind: "string"; rules: StringRule[] }
  | { kind: "number"; rules: NumberRule[] }
  | { kind: "shareRequiredInt64" }
  | { kind: "formBranch"; id: string }
  | ArrayBounds
  | { kind: "uniqueItems" }
  | { kind: "contains"; schema: TypeExpr; min: number; max?: number }
  | { kind: "unevaluatedItems"; schema: TypeExpr }
  | { kind: "dependentRequired"; name: string; required: string[] }
  | { kind: "not"; schema: TypeExpr }
  | { kind: "propertyNames"; schema: ArrayTypeExpr }
  | { kind: "dependent"; name: string; schema: TypeExpr }
  | {
      kind: "if";
      condition: TypeExpr;
      consequent?: TypeExpr;
      alternative: TypeExpr;
    }
  | {
      kind: "unevaluatedProperties";
      schema: TypeExpr;
      id?: string;
      keys?: RemainingKeys & { objectOnly: boolean };
    };

export interface ArrayBounds {
  kind: "array";
  min: number;
  max?: number;
}

export interface ArrayTypeExpr extends ArrayBounds {
  prefix: TypeExpr[];
  item: TypeExpr;
  itemsDeclared?: true;
}

interface Untyped {
  kind: "untyped";
  text: TypeExpr;
  number: TypeExpr;
  array: TypeExpr;
  object: TypeExpr;
}

export function checkedArrayBounds(member: TypeExpr): ArrayBounds | undefined {
  if (isString(member) || member.kind !== "checked") {
    return undefined;
  }

  if (member.constraint.kind === "array") {
    return member.constraint;
  }

  return member.projection === undefined
    ? undefined
    : checkedArrayBounds(member.projection);
}

export function arrayOrOther(array: TypeExpr, additional?: "unknown"): Untyped {
  return {
    kind: "untyped",
    text: "string",
    number: union(["number", "int64"]),
    array,
    object: {
      kind: "object",
      fields: [],
      conditionalNames: "dynamic",
      ...(additional && { additional }),
    },
  };
}

export function untypedArrayBounds(min: number, max: number): TypeExpr {
  return min === 0 && max === Infinity
    ? "unknown"
    : {
        kind: "checked",
        type: "unknown",
        constraint: { kind: "array", min, ...(max !== Infinity && { max }) },
      };
}

export const tupleLimit = 128;

export function arrayLengthChoices(
  starts: ReadonlySet<number>,
  excluded: (length: number) => boolean | null
): TypeExpr[] | undefined {
  const limits: TypeExpr[] = [];
  let start: number | null = null;

  for (const length of [...starts].toSorted((a, b) => a - b)) {
    const matches = length === Infinity || excluded(length);

    if (matches === null) {
      return undefined;
    }

    if (!matches) {
      start ??= length;
    } else if (start !== null) {
      const max = length - 1;

      if (start > tupleLimit || (max !== Infinity && max > tupleLimit)) {
        return undefined;
      }

      limits.push(untypedArrayBounds(start, max));
      start = null;
    }
  }

  return limits;
}

// Only the TypeScript projection limits how many repeated items to spell out.
export function tupleLength({ prefix, min, max }: ArrayTypeExpr) {
  const limit = Math.max(tupleLimit, prefix.length);

  return max !== undefined && max <= limit
    ? max
    : Math.min(limit, Math.max(min, prefix.length));
}

export type LiteralInt64 =
  | true
  | "conditional"
  | { [key: string]: LiteralInt64 };

export function childInt64(
  projection: LiteralInt64 | undefined,
  key: string | number
) {
  return z.util.isObject(projection) && Object.hasOwn(projection, key)
    ? projection[key]
    : undefined;
}

export interface ObjectTypeExpr {
  kind: "object";
  fields: Field[];
  conditionalNames?: string[] | "dynamic";
  index?: TypeExpr;
  additional?: TypeExpr;
  patterns?: PropertyPattern[];
  sharedNumbers?: true;
  sharedFields?: true;
  guard?:
    | "excludeIterables"
    | "excludeArrays"
    | "open"
    | "closed"
    | "methods"
    | "empty";
  projection?: ObjectTypeExpr;
}

export const objectProjection = (object: ObjectTypeExpr) =>
  object.projection ?? object;

export type TypeExpr =
  | Scalar
  | "never"
  | {
      kind: "checked";
      type: TypeExpr;
      constraint: Constraint;
      projection?: TypeExpr;
    }
  | { kind: "literal"; value: JsonValue; docs?: string; int64?: LiteralInt64 }
  | { kind: "ref"; id: string }
  | {
      kind: "mapped";
      id?: string;
      wire: Scalar;
      projection?: Scalar | "object";
    }
  | Untyped
  | ArrayTypeExpr
  | ObjectTypeExpr
  | { kind: "union" | "intersection" | "anyOf"; members: TypeExpr[] }
  | { kind: "oneOf"; members: TypeExpr[]; domains?: TypeExpr[] };

export const isEnumeration = (
  expr: TypeExpr | Enumeration
): expr is Enumeration => !isString(expr) && expr.kind === "enum";

export interface DiscriminatorHint {
  property: string;
  mapping: Map<string, string>;
  fallback?: string;
}

export interface TypeUse {
  readonly expr: TypeExpr;
  readonly direction: Direction;
  readonly node: NodeRef;
}

export interface TypeDeclaration {
  role: "model" | "base" | "enum";
  discriminator?: DiscriminatorHint;
  id: string;
  node: NodeRef;
  suggested: string;
  exact: boolean;
  output: TypeExpr | Enumeration;
  input: TypeExpr | Enumeration;
}

export interface TypeImport {
  from: string;
  name: string;
}

export const getString = (value: JsonValue | undefined): string =>
  isString(value) ? value : "";

function annotationJson(item: JsonValue, digits: string | undefined) {
  if (digits !== undefined) {
    return digits;
  }

  return JSON.stringify(
    item,
    function preserveInteger(this: Raw | JsonValue[], key, child: JsonValue) {
      const exact = isNumber(child) ? integerDigits(this, key) : undefined;

      return exact === undefined ? child : JSON.rawJSON(exact);
    }
  )
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

export const annotation = (value: JsonValue | undefined): string => {
  if (!isRecord(value)) {
    return "";
  }

  const { format, pattern } = value;
  const examples = list(value["examples"]);

  const jsonTag = (key: "default" | "example") => {
    const item = value[key];

    return item === undefined
      ? ""
      : `@${key} ${annotationJson(item, integerDigits(value, key))}`;
  };

  return [
    getString(value["title"]),
    getString(value["description"]),
    value["deprecated"] === true ? "@deprecated" : "",
    isString(format) && `@format ${format}`,
    jsonTag("default"),
    isString(pattern) && `@pattern ${pattern}`,
    jsonTag("example"),
    ...examples.map(
      (item, index) =>
        `@example ${annotationJson(item, integerDigits(examples, String(index)))}`
    ),
  ]
    .filter(Boolean)
    .join("\n");
};

export const literal = (value: JsonValue): TypeExpr => ({
  kind: "literal",
  value,
});

export const anyObject: TypeExpr = {
  kind: "object",
  fields: [],
  index: "unknown",
};

const anyArray: TypeExpr = {
  kind: "array",
  min: 0,
  prefix: [],
  item: "unknown",
};

export function alternatives(type: Untyped): TypeExpr[] {
  return [
    literal(null),
    "boolean",
    type.text,
    type.number,
    type.array === "unknown" ? anyArray : type.array,
    type.object === "unknown" ? anyObject : type.object,
  ];
}

export const union = (expressions: TypeExpr[]): TypeExpr => {
  const members = expressions.filter((value) => value !== "never");

  if (members.includes("unknown")) {
    return "unknown";
  }

  if (members.length < 2) {
    return members[0] ?? "never";
  }

  return { kind: "union", members };
};

export const intersect = (expressions: TypeExpr[]): TypeExpr => {
  const members = [...new Set(expressions)].filter(
    (value) => value !== "unknown"
  );

  if (members.includes("never")) {
    return "never";
  }

  if (members.length < 2) {
    return members[0] ?? "unknown";
  }

  // Intersect matching JSON types once. Distributing a six-way union per
  // untyped allOf member quickly exceeds TypeScript's union size limit.
  const untyped = members.filter(
    (part): part is Untyped => !isString(part) && part.kind === "untyped"
  );

  if (untyped.length > 1) {
    const rest = members.filter(
      (part) => isString(part) || part.kind !== "untyped"
    );

    return intersect([
      ...rest,
      {
        kind: "untyped",
        text: intersect(untyped.map((part) => part.text)),
        number: intersect(untyped.map((part) => part.number)),
        array: intersect(untyped.map((part) => part.array)),
        object: intersect(untyped.map((part) => part.object)),
      },
    ]);
  }

  return { kind: "intersection", members };
};

export function projectedAlternatives(
  choice: Extract<TypeExpr, { members: TypeExpr[] }>
) {
  if (choice.kind !== "oneOf" || !choice.domains) {
    return choice.members;
  }

  const { domains } = choice;

  return choice.members.map((member, index) => {
    const domain = domains[index] ?? "unknown";

    if (!isString(member) && !isString(domain) && member.kind === domain.kind) {
      if (domain.kind === "object") {
        return domain.fields.length
          ? intersect([member, { kind: "object", fields: domain.fields }])
          : member;
      }

      if (domain.kind === "array" && !domain.min) {
        return member;
      }
    }

    return intersect([member, domain]);
  });
}

type Traversal = "all" | "sameValueOccurrences" | "types";

interface Part {
  value: unknown;
  raw: boolean;
}

export function typeKeys(mode: "binding" | "index") {
  const seen = new Map<object, number>();
  const ids = new Map<string, number>();
  const metadata = ["docs", "itemsDeclared"];
  const plainMetadata = [...metadata, "additional", "sharedNumbers"];

  function intern(signature: string) {
    const id = ids.get(signature) ?? ids.size;
    ids.set(signature, id);

    return id;
  }

  function key({ value, raw }: Part): number {
    if (!Array.isArray(value) && !z.util.isObject(value)) {
      return intern(JSON.stringify(value ?? null));
    }

    const cached = seen.get(value);

    if (cached !== undefined) {
      return cached;
    }

    const index = mode === "index" && !raw;

    if (index && !Array.isArray(value) && value["kind"] === "checked") {
      const { constraint } = value;

      if (!z.util.isObject(constraint) || constraint["kind"] !== "array") {
        return key({ value: value["projection"] ?? value["type"], raw });
      }
    }

    const ignored = Object.hasOwn(value, "patterns") ? metadata : plainMetadata;

    const parts: [string, number][] = [];

    for (const [name, item] of Object.entries(value)) {
      const omitted = item === undefined && !Array.isArray(value);

      if (omitted || (index && ignored.includes(name))) {
        continue;
      }

      parts.push([
        name,
        key({ value: item, raw: raw || name === "value" || name === "int64" }),
      ]);
    }

    const id = intern(JSON.stringify([Array.isArray(value), parts]));
    seen.set(value, id);

    return id;
  }

  return (value: TypeExpr | Enumeration) => key({ value, raw: false });
}

function nestedTypes(
  expr: Extract<TypeExpr, { kind: "array" | "object" }>,
  traversal: Traversal
) {
  switch (expr.kind) {
    case "object": {
      const object = traversal === "types" ? objectProjection(expr) : expr;
      const fields = object.fields.map((field) => field.type);

      return traversal === "types"
        ? [...fields, object.index ?? "never"]
        : [
            ...fields,
            expr.additional ?? "never",
            ...(expr.patterns ?? []).map((pattern) => pattern.type),
          ];
    }

    case "array": {
      return [...expr.prefix, expr.item];
    }

    default: {
      expr satisfies never;
      throw new Error("Unknown container");
    }
  }
}

function checkedReferences(
  constraint: Constraint,
  traversal: Traversal
): TypeExpr[] {
  if (constraint.kind === "if") {
    return [
      constraint.condition,
      constraint.consequent ?? "unknown",
      constraint.alternative,
    ];
  }

  if (
    traversal === "sameValueOccurrences" &&
    ["unevaluatedProperties", "unevaluatedItems", "contains"].includes(
      constraint.kind
    )
  ) {
    return [];
  }

  return "schema" in constraint ? [constraint.schema] : [];
}

type Traversable = Exclude<
  TypeExpr | Enumeration,
  string | { kind: "ref" | "mapped" }
>;

function dependencies(expr: Traversable, traversal: Traversal): TypeExpr[] {
  switch (expr.kind) {
    case "checked": {
      return traversal === "types"
        ? [expr.projection ?? expr.type]
        : [expr.type, ...checkedReferences(expr.constraint, traversal)];
    }

    case "anyOf": {
      return traversal === "types" ? [union(expr.members)] : expr.members;
    }

    case "oneOf":
    case "intersection":
    case "union": {
      return expr.members;
    }

    case "untyped": {
      return alternatives(expr);
    }

    case "object":
    case "array": {
      return traversal === "sameValueOccurrences"
        ? []
        : nestedTypes(expr, traversal);
    }

    case "enum":
    case "literal": {
      return [];
    }

    default: {
      expr satisfies never;
      throw new Error("Unknown schema expression");
    }
  }
}

function unrefinedChildren(type: Exclude<TypeExpr, string>) {
  if (type.kind === "object") {
    const { index } = objectProjection(type);

    return index !== undefined && !isString(index);
  }

  return (
    type.kind === "untyped" ||
    ("members" in type && type.kind !== "intersection")
  );
}

// TypeScript checks inherited methods first when a union is intersected
// with another object. Follow its alternatives through aliases, stopping
// at the object itself so child dictionaries keep their own constraints.
export function patternBranches(
  roots: TypeExpr[],
  lookup: (id: string) => TypeExpr[],
  indexedChoice: (members: TypeExpr[]) => boolean
) {
  const branches: TypeExpr[] = [];
  const intersections: TypeExpr[] = [];

  const patterns = new Map<
    ObjectTypeExpr["patterns"],
    "direct" | "intersected"
  >();

  function visit(
    type: Exclude<TypeExpr, string | { kind: "mapped" }>,
    pending: TypeExpr[]
  ) {
    if (pending !== roots && type.kind === "object") {
      const rules = objectProjection(type).patterns;

      if (pending === branches) {
        patterns.set(rules, "direct");
      } else if (patterns.has(rules)) {
        patterns.set(rules, "intersected");
      }
    }

    if (
      pending === intersections &&
      (type.kind === "object" || type.kind === "array")
    ) {
      return;
    }

    const target =
      pending === roots && unrefinedChildren(type) ? branches : pending;

    const children =
      type.kind === "ref" ? lookup(type.id) : dependencies(type, "types");

    const intersected =
      type.kind === "intersection" &&
      pending !== intersections &&
      !indexedChoice(type.members);

    for (const child of children) {
      target.push(child);

      if (intersected && !isString(child) && child.kind !== "object") {
        intersections.push(child);
      }
    }
  }

  for (const pending of [roots, branches, intersections]) {
    const seen = new WeakSet<object>();

    for (let type = pending.pop(); type !== undefined; type = pending.pop()) {
      if (isString(type) || type.kind === "mapped" || seen.has(type)) {
        continue;
      }

      seen.add(type);
      visit(type, pending);
    }
  }

  return patterns;
}

function constrainsArray(type: Exclude<TypeExpr, string>) {
  if (type.kind === "literal") {
    return Array.isArray(type.value);
  }

  if (
    type.kind === "array" &&
    (type.prefix.length > 0 || type.item !== "unknown")
  ) {
    return true;
  }

  const bounds = type.kind === "array" ? type : checkedArrayBounds(type);

  return (
    bounds !== undefined &&
    (bounds.min > 0 || (bounds.max ?? Infinity) <= tupleLimit)
  );
}

function includeArrayAliases(
  arrays: Set<TypeExpr>,
  parents: Map<TypeExpr, Set<Exclude<TypeExpr, string>>>
) {
  for (const type of arrays) {
    for (const parent of parents.get(type) ?? []) {
      if (parent.kind !== "object" && parent.kind !== "array") {
        arrays.add(parent);
      }
    }
  }
}

export function typeParents(
  roots: Iterable<TypeExpr>,
  lookup: (id: string) => TypeExpr | undefined,
  descend: (type: Exclude<TypeExpr, string>) => boolean
) {
  const pending = new Set(roots);
  const parents = new Map<TypeExpr, Set<Exclude<TypeExpr, string>>>();

  for (const type of pending) {
    if (isString(type) || !descend(type) || type.kind === "mapped") {
      continue;
    }

    const children =
      type.kind === "ref" ? [lookup(type.id)] : dependencies(type, "types");

    for (const child of children) {
      if (child !== undefined && (!isString(child) || child === "unknown")) {
        const set = parents.get(child) ?? new Set<Exclude<TypeExpr, string>>();
        set.add(type);
        parents.set(child, set);
        pending.add(child);
      }
    }
  }

  return parents;
}

function jsonParents(
  roots: Iterable<TypeExpr>,
  lookup: (id: string) => TypeExpr | undefined
) {
  const unknowns = new Set<TypeExpr>(["unknown"]);
  const arrays = new Set<TypeExpr>();

  const parents = typeParents(roots, lookup, (type) => {
    // Only the consumer can resolve an imported type to unknown.
    if (type.kind === "mapped" && type.projection === undefined) {
      unknowns.add(type);
    }

    if (constrainsArray(type)) {
      arrays.add(type);
    }

    return true;
  });

  includeArrayAliases(arrays, parents);

  return {
    parents: (type: TypeExpr) => parents.get(type) ?? [],
    arrays,
    unknowns,
  };
}

export function nestedJsonFields(
  roots: Iterable<TypeExpr>,
  lookup: (id: string) => TypeExpr | undefined
) {
  const { parents, arrays, unknowns } = jsonParents(roots, lookup);
  const unknownMembers = new Map<TypeExpr, number>();
  const required = new Set<TypeExpr>();
  const nested = new Set<TypeExpr>();

  function propagateUnknown(parent: Exclude<TypeExpr, string>) {
    if (parent.kind === "intersection") {
      const count = (unknownMembers.get(parent) ?? 0) + 1;
      unknownMembers.set(parent, count);

      if (count === parent.members.length) {
        unknowns.add(parent);
      }
    } else if (
      parent.kind === "ref" ||
      parent.kind === "checked" ||
      "members" in parent
    ) {
      unknowns.add(parent);
    }
  }

  for (const type of unknowns) {
    for (const parent of parents(type)) {
      if (
        parent.kind === "object" &&
        parent.fields.some((field) => field.required && field.type === type)
      ) {
        required.add(parent);
      } else {
        propagateUnknown(parent);
      }
    }
  }

  for (const type of required) {
    for (const parent of parents(type)) {
      if (parent.kind === "object" || parent.kind === "array") {
        nested.add(parent);
      } else {
        required.add(parent);
      }
    }
  }

  for (const type of nested) {
    for (const parent of parents(type)) {
      nested.add(parent);
    }
  }

  return { arrays, nested, required };
}

function bindingDependencies(expr: Traversable): TypeExpr[] {
  const raw = dependencies(expr, "all");

  if (expr.kind === "object") {
    return [...raw, expr.index ?? "never", expr.projection ?? "never"];
  }

  if (expr.kind === "checked" && expr.projection !== undefined) {
    return [...raw, expr.projection];
  }

  return expr.kind === "oneOf" && expr.domains
    ? [...raw, ...expr.domains]
    : raw;
}

export function references(
  expr: TypeExpr | Enumeration,
  traversal: Traversal | "binding" = "all"
): string[] {
  const pending = [expr];
  const seen = new Set<TypeExpr | Enumeration>();
  const ids: string[] = [];

  for (
    let current = pending.pop();
    current !== undefined;
    current = pending.pop()
  ) {
    if (isString(current) || seen.has(current)) {
      continue;
    }

    if (traversal !== "sameValueOccurrences") {
      seen.add(current);
    }

    if (current.kind === "ref" || current.kind === "mapped") {
      if (current.id !== undefined) {
        ids.push(current.id);
      }
    } else {
      const children =
        traversal === "binding"
          ? bindingDependencies(current)
          : dependencies(current, traversal);

      for (const child of children.toReversed()) {
        pending.push(child);
      }
    }
  }

  return ids;
}
