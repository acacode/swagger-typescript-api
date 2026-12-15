import { isRecord, isString } from "../input/values.ts";
import type { JsonValue, NodeRef } from "../ir.ts";

export interface Field {
  name: string;
  required: boolean;
  type: TypeExpr;
  docs?: string;
  evaluated?: false;
}

interface PropertyPattern {
  source: string;
  type: TypeExpr;
}

export interface Member {
  value: JsonValue;
  int64?: boolean;
  index: number;
  label: string;
  description: string;
}

export interface EnumMember extends Member {
  value: string | number;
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
      consequent: TypeExpr;
      alternative: TypeExpr;
    }
  | { kind: "unevaluatedProperties"; schema: TypeExpr; id?: string };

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

// Only the TypeScript projection limits how many repeated items to spell out.
export function tupleLength({ prefix, min, max }: ArrayTypeExpr) {
  const limit = Math.max(128, prefix.length);

  return max !== undefined && max <= limit
    ? max
    : Math.min(limit, Math.max(min, prefix.length));
}

export type TypeExpr =
  | Scalar
  | "never"
  | { kind: "checked"; type: TypeExpr; constraint: Constraint }
  | { kind: "literal"; value: JsonValue; docs?: string; int64?: boolean }
  | { kind: "ref"; id: string }
  | { kind: "mapped"; id?: string; wire: Scalar }
  | Untyped
  | ArrayTypeExpr
  | {
      kind: "object";
      fields: Field[];
      index?: TypeExpr;
      additional?: TypeExpr;
      patterns?: PropertyPattern[];
    }
  | { kind: "union" | "intersection" | "anyOf" | "oneOf"; members: TypeExpr[] };

export const isEnumeration = (
  expr: TypeExpr | Enumeration
): expr is Enumeration => !isString(expr) && expr.kind === "enum";

export interface TypeDeclaration {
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

export const annotation = (value: JsonValue | undefined): string => {
  if (!isRecord(value)) {
    return "";
  }

  return [
    getString(value["title"]),
    getString(value["description"]),
    value["deprecated"] === true ? "@deprecated" : "",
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

export function alternatives(
  type: Untyped,
  traversal: Traversal = "all"
): TypeExpr[] {
  let { object } = type;

  if (object === "unknown") {
    object = anyObject;
  } else if (traversal === "types" && type.array !== "unknown") {
    // Arrays can structurally match an object with a length property.
    object = intersect([object, anyObject]);
  }

  return [
    literal(null),
    "boolean",
    type.text,
    type.number,
    type.array === "unknown" ? anyArray : type.array,
    object,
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

type Traversal = "all" | "aliases" | "types";

function nestedTypes(
  expr: Extract<TypeExpr, { kind: "array" | "object" }>,
  traversal: Traversal
) {
  switch (expr.kind) {
    case "object": {
      const fields = expr.fields.map((field) => field.type);

      return traversal === "types"
        ? [...fields, expr.index ?? "never"]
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
  if (traversal === "types") {
    return [];
  }

  if (constraint.kind === "if") {
    return [
      constraint.condition,
      constraint.consequent,
      constraint.alternative,
    ];
  }

  if (
    traversal === "aliases" &&
    ["unevaluatedProperties", "unevaluatedItems", "contains"].includes(
      constraint.kind
    )
  ) {
    return [];
  }

  return "schema" in constraint ? [constraint.schema] : [];
}

export function references(
  expr: TypeExpr | Enumeration,
  traversal: Traversal = "all"
): string[] {
  if (isString(expr)) {
    return [];
  }

  const visit = (child: TypeExpr) => references(child, traversal);

  switch (expr.kind) {
    case "mapped":
    case "ref": {
      return expr.id === undefined ? [] : [expr.id];
    }

    case "checked": {
      return [
        expr.type,
        ...checkedReferences(expr.constraint, traversal),
      ].flatMap(visit);
    }

    case "anyOf": {
      return traversal === "types"
        ? visit(union(expr.members))
        : expr.members.flatMap(visit);
    }

    case "oneOf":
    case "intersection":
    case "union": {
      return expr.members.flatMap(visit);
    }

    case "untyped": {
      return alternatives(expr, traversal).flatMap(visit);
    }

    case "object":
    case "array": {
      if (traversal === "aliases") {
        return [];
      }

      return nestedTypes(expr, traversal).flatMap(visit);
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
