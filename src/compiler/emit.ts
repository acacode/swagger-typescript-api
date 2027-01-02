import * as ts from "typescript/ast";

import { proposeName } from "../api/plugins.ts";
import {
  arrayIndex,
  isBoolean,
  isNumber,
  isRecord,
  isString,
} from "../input/values.ts";
import type { Direction, JsonValue, NodeRef, Options } from "../ir.ts";
import { GenerationError } from "../ir.ts";
import type {
  IntegerItems,
  KeyPattern,
  PropertyArm,
  PropertyChoice,
} from "../runtime/representations.ts";
import * as compilerApi from "../typescript.ts";
import type { ClosedBound } from "./composition.ts";
import { patternKey, scalarFallback } from "./composition.ts";
import type { TypeBinding, TypeEnvironment } from "./names.ts";
import { allocate, enumKey, sortedEntries, typeProjection } from "./names.ts";
import { canOverlap } from "./numbers.ts";
import type { PropertyProjection } from "./property-choices.ts";
import {
  anyOfType,
  literalPropertyChoice,
  objectMethods,
  propertyChoices,
  untypedObject,
} from "./property-choices.ts";
import { typeProductLimit, typeProducts } from "./type-products.ts";
import type {
  ArrayBounds,
  ArrayTypeExpr,
  Constraint,
  Enumeration,
  Field,
  LiteralInt64,
  TypeExpr,
  TypeUse,
} from "./types.ts";
import {
  alternatives,
  annotation,
  anyObject,
  arrayLengthChoices,
  arrayOrOther,
  checkedArrayBounds,
  childInt64,
  intersect,
  isEnumeration,
  literal,
  objectProjection,
  patternBranches,
  projectedAlternatives,
  references,
  tupleLength,
  tupleLimit,
  typeKeys,
  typeParents,
  union,
} from "./types.ts";

const f = compilerApi.factory;
const exported = () => f.createModifier(ts.SyntaxKind.ExportKeyword);
const optional = () => f.createToken(ts.SyntaxKind.QuestionToken);

const key = (name: string): ts.PropertyName =>
  ts.isIdentifierText(name)
    ? f.createIdentifier(name)
    : f.createStringLiteral(name);

const documented = <T extends ts.Node>(node: T, text?: string): T => {
  if (text === undefined || text === "") {
    return node;
  }

  const escaped = text
    .replaceAll("*/", "*\\/")
    .replaceAll(/\r\n?|\n|\u2028|\u2029/gu, "\n * ");

  return compilerApi.addSyntheticLeadingComment(
    node,
    ts.SyntaxKind.MultiLineCommentTrivia,
    `* ${escaped} `,
    true
  );
};

export const scalarLiteral = (value: string | number, int64 = false) => {
  if (isString(value)) {
    return f.createStringLiteral(value);
  }

  const magnitude = Math.abs(value);

  const node = int64
    ? f.createBigIntLiteral(`${magnitude}n`, ts.TokenFlags.None)
    : f.createNumericLiteral(magnitude);

  return value < 0
    ? f.createPrefixUnaryExpression(ts.SyntaxKind.MinusToken, node)
    : node;
};

function indexSignature(
  type: ts.TypeNode,
  keyType: ts.TypeNode = f.createKeywordTypeNode(ts.SyntaxKind.StringKeyword)
) {
  const index = f.createParameterDeclaration(
    undefined,
    undefined,
    f.createIdentifier("key"),
    undefined,
    keyType
  );

  return f.createIndexSignature(undefined, [index], type);
}

const arrayProperty = (name: string) =>
  name === "length" || arrayIndex.test(name);

function forbidSymbol(name: "iterator" | "unscopables") {
  const symbol = f.createPropertyAccessExpression(
    f.createIdentifier("Symbol"),
    undefined,
    f.createIdentifier(name),
    ts.NodeFlags.None
  );

  return f.createPropertySignature(
    undefined,
    f.createComputedPropertyName(symbol),
    optional(),
    f.createKeywordTypeNode(ts.SyntaxKind.NeverKeyword)
  );
}

// A merged namespace with a value preserves assignment to Record<string, unknown>.
// Keep Symbol.iterator as the key so exported spreads can name it in declarations.
function closedObjectNamespace(name: string) {
  const nonIterable = f.createVariableDeclaration(
    f.createIdentifier("nonIterable"),
    undefined,
    f.createIntersectionTypeNode([
      objectTypeNode([]),
      objectTypeNode([forbidSymbol("iterator")]),
    ])
  );

  const declaration = f.createVariableStatement(
    undefined,
    f.createVariableDeclarationList([nonIterable], ts.NodeFlags.Const)
  );

  return f.createModuleDeclaration(
    [f.createModifier(ts.SyntaxKind.DeclareKeyword)],
    ts.SyntaxKind.NamespaceKeyword,
    f.createIdentifier(name),
    undefined,
    f.createModuleBlock([declaration])
  );
}

const literalType = (value: JsonValue, int64?: LiteralInt64): ts.TypeNode => {
  if (Array.isArray(value)) {
    return f.createTupleTypeNode(
      value.map((item, index) => literalType(item, childInt64(int64, index)))
    );
  }

  if (isRecord(value)) {
    const entries = sortedEntries(value);

    // A literal {} has no keys. TypeScript's {} accepts every non-nullish value.
    if (!entries.length) {
      return f.createTypeLiteralNode([
        indexSignature(f.createKeywordTypeNode(ts.SyntaxKind.NeverKeyword)),
      ]);
    }

    const fields = entries.map(([name, item]) =>
      f.createPropertySignature(
        undefined,
        key(name),
        undefined,
        literalType(item, childInt64(int64, name))
      )
    );

    if (entries.every(([name]) => arrayProperty(name))) {
      fields.push(forbidSymbol("iterator"));
    }

    return f.createTypeLiteralNode(fields);
  }

  if (isBoolean(value)) {
    return f.createLiteralTypeNode(value ? f.createTrue() : f.createFalse());
  }

  if (int64 === "conditional") {
    return f.createUnionTypeNode([
      literalType(value),
      literalType(value, true),
    ]);
  }

  return f.createLiteralTypeNode(
    value === null ? f.createNull() : scalarLiteral(value, int64 === true)
  );
};

const keywords = {
  string: ts.SyntaxKind.StringKeyword,
  number: ts.SyntaxKind.NumberKeyword,
  integer: ts.SyntaxKind.NumberKeyword,
  int64: ts.SyntaxKind.BigIntKeyword,
  boolean: ts.SyntaxKind.BooleanKeyword,
  never: ts.SyntaxKind.NeverKeyword,
  unknown: ts.SyntaxKind.UnknownKeyword,
} as const;

function referenceType(id: string | undefined, names: Map<string, string>) {
  if (id === undefined) {
    return f.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword);
  }

  const name = names.get(id);

  if (name === undefined) {
    throw new Error("Unbound schema symbol");
  }

  return f.createTypeReferenceNode(name);
}

const isContainer = (
  part: TypeExpr
): part is Extract<TypeExpr, { kind: "array" | "object" }> =>
  !isString(part) && (part.kind === "array" || part.kind === "object");

type Lookup = (id: string, mode?: "constraints") => TypeExpr | undefined;

type ObjectExpr = Extract<TypeExpr, { kind: "object" }> & {
  emittedFields?: Field[];
};

function isScalarArm(type: TypeExpr): boolean {
  if (isString(type)) {
    return type !== "unknown" && type !== "Blob";
  }

  if (type.kind === "anyOf" || type.kind === "union") {
    return type.members.every((member) => isScalarArm(typeProjection(member)));
  }

  return (
    type.kind === "literal" &&
    !Array.isArray(type.value) &&
    !isRecord(type.value)
  );
}

function matchesBuiltIn({ name, type }: Field) {
  const method =
    primitiveMethods.has(name) ||
    name in Array.prototype ||
    name in String.prototype;

  return arrayProperty(name) || (method && !isScalarArm(typeProjection(type)));
}

function objectGuard(expr: ObjectExpr) {
  if (expr.guard) {
    return expr.guard;
  }

  if (expr.index !== undefined) {
    return null;
  }

  const required = expr.fields.filter((field) => field.required);

  if (required.length) {
    if (required.every(({ name }) => arrayProperty(name))) {
      return "excludeIterables";
    }

    if (!required.every(matchesBuiltIn)) {
      return null;
    }

    if (expr.additional === "never") {
      return "open";
    }

    return required.some(({ name }) => !objectMethods.has(name))
      ? "methods"
      : null;
  }

  if (expr.additional !== "never") {
    return expr.fields.length || expr.conditionalNames !== undefined
      ? "open"
      : null;
  }

  if (expr.fields.some(({ name }) => primitiveMethods.has(name))) {
    return "closed";
  }

  return expr.fields.some(matchesBuiltIn) ? "excludeIterables" : null;
}

// Omit the index signature for interfaces only when the object already
// excludes iterables. The methods guard still allows Map.prototype.entries.
function guardExcludesIterables(object: ObjectExpr) {
  const guard = objectGuard(object);

  return guard !== null && guard !== "methods" && guard !== "excludeArrays";
}

function isArrayLimit(type: TypeExpr) {
  if (isString(type) || type.kind !== "array" || type.itemsDeclared) {
    return false;
  }

  return (
    type.max !== undefined &&
    type.min === 0 &&
    !type.prefix.length &&
    type.item === "unknown"
  );
}

function objectAlternative(member: TypeExpr, array: TypeExpr, lookup: Lookup) {
  const arm = typeProjection(member);
  const type = !isString(arm) && arm.kind === "ref" ? lookup(arm.id) : arm;

  if (type !== undefined && !isString(type) && type.kind === "object") {
    if (guardExcludesIterables(type)) {
      return member;
    }

    // A tuple limit must exclude arrays carrying extra fields without
    // requiring a string index on the original object interface.
    if (type.index === undefined) {
      return intersect([member, arrayOrOther(array).object]);
    }
  }

  // A named intersection already carries its closed keys. An implicit
  // string index would admit fresh keys and reject named interfaces.
  if (
    type !== undefined &&
    !isString(type) &&
    type.kind === "intersection" &&
    type.members.some(
      (row) =>
        isContainer(row) &&
        row.kind === "object" &&
        row.projection?.additional === "never"
    )
  ) {
    const guard: ObjectExpr = {
      kind: "object",
      fields: [],
      guard: "excludeIterables",
    };

    return intersect([member, guard]);
  }

  return intersect([member, anyObject]);
}

type Constraints = Pick<
  Extract<TypeExpr, { kind: "untyped" }>,
  "array" | "object"
> & { scalar?: TypeExpr };

function numericItem(member: TypeExpr) {
  const type = typeProjection(member);

  return type === "number" || type === "integer" || type === "int64";
}

function implicitIndex(choice: ObjectExpr) {
  return (
    choice.index === "unknown" &&
    choice.additional === undefined &&
    choice.patterns === undefined
  );
}

function implicitDictionary(choice: TypeExpr) {
  return (
    isContainer(choice) &&
    choice.kind === "object" &&
    !choice.fields.length &&
    implicitIndex(choice)
  );
}

function untypedScalars(type: Extract<TypeExpr, { kind: "untyped" }>) {
  const { text, number } = type;

  return text === "never" || number === "never"
    ? union([literal(null), "boolean", text, number])
    : "unknown";
}

function projectedIntersection(expr: TypeExpr): TypeExpr {
  const type = typeProjection(expr);

  if (isString(type) || type.kind !== "intersection") {
    return type;
  }

  const parts = new Map<TypeExpr | number, TypeExpr>();
  const unionKey = typeKeys("binding");

  function collect(members: TypeExpr[]) {
    for (const member of members) {
      const part = checkedArrayBounds(member) ? member : typeProjection(member);

      if (!isString(part) && part.kind === "intersection") {
        collect(part.members);
      } else if (
        !isString(part) &&
        part.kind === "anyOf" &&
        part.members.length > 0 &&
        part.members.every(implicitDictionary)
      ) {
        parts.set(anyObject, anyObject);
      } else {
        const id =
          !isString(part) &&
          part.kind === "union" &&
          part.members.every(numericItem)
            ? unionKey(part)
            : part;

        parts.set(id, part);
      }
    }
  }

  collect(type.members);

  const terms = [...parts.values()];
  const container = terms.find(isContainer);

  if (!container && !terms.some(isScalarArm)) {
    return intersect(terms);
  }

  function compatible(arm: TypeExpr) {
    const projected = typeProjection(arm);

    return isContainer(projected)
      ? projected.kind === container?.kind
      : !container || !isScalarArm(projected);
  }

  return intersect(
    terms.map((part) => {
      if (isString(part)) {
        return part;
      }

      if (!container && part.kind === "untyped") {
        const scalar = untypedScalars(part);

        return scalar === "unknown" ? part : scalar;
      }

      return "members" in part && (!container || part.kind === "union")
        ? union(projectedAlternatives(part).filter(compatible))
        : part;
    })
  );
}

function projectedTarget(member: TypeExpr, lookup: Lookup) {
  const target =
    !isString(member) && member.kind === "ref" ? lookup(member.id) : member;

  return target === undefined ? "unknown" : projectedIntersection(target);
}

function itemKind(array: ArrayTypeExpr, index: number, lookup: Lookup) {
  const item = projectedTarget(array.prefix[index] ?? array.item, lookup);

  if (
    numericItem(item) ||
    (!isString(item) &&
      item.kind === "union" &&
      item.members.every(numericItem))
  ) {
    return "number";
  }

  return item === "string" || item === "boolean" ? item : undefined;
}

function arrayArm(member: TypeExpr) {
  const choices =
    !isString(member) && member.kind === "union"
      ? member.members.map(typeProjection)
      : [member];

  const tuple = choices.find(isContainer);

  return tuple?.kind === "array" &&
    choices.every((choice) => choice === tuple || isScalarArm(choice))
    ? tuple
    : undefined;
}

interface ArrayRequirements {
  arrays: ArrayTypeExpr[];
  min: number;
  max: number;
}

export function resolveReference(member: TypeExpr, lookup: Lookup): TypeExpr {
  if (isString(member) || member.kind !== "ref") {
    return member;
  }

  const seen = new Set<string>();
  let type: TypeExpr = member;

  while (!isString(type) && type.kind === "ref" && !seen.has(type.id)) {
    seen.add(type.id);
    type = lookup(type.id) ?? type;
  }

  return type;
}

function arrayLimit(min: number, max = Infinity): TypeExpr {
  return min > max
    ? "never"
    : {
        kind: "array",
        min,
        ...(max !== Infinity && { max }),
        prefix: [],
        item: "unknown",
      };
}

function arrayRequirements(members: TypeExpr[], lookup: Lookup) {
  const parts: TypeExpr[] = [];
  let min = 0;
  let max = Infinity;

  for (const member of members) {
    const bounds = checkedArrayBounds(resolveReference(member, lookup));

    if (bounds) {
      min = Math.max(min, bounds.min);
      max = Math.min(max, bounds.max ?? Infinity);
    } else {
      parts.push(member);
    }
  }

  const limit =
    parts.length < members.length ? arrayLimit(min, max) : "unknown";

  const arrays: ArrayTypeExpr[] = [];

  for (const part of parts) {
    const array = arrayArm(part);

    if (array) {
      arrays.push(array);
      min = Math.max(min, array.min);
      max = Math.min(max, array.max ?? Infinity);
    }
  }

  const requirements = arrays.length ? { arrays, min, max } : undefined;

  return { parts, limit, requirements, min };
}

function* intersectionMembers(members: TypeExpr[], lookup: Lookup) {
  const pending = new Set(members);

  for (const member of pending) {
    const type = resolveReference(member, lookup);

    if (!isString(type) && type.kind === "intersection") {
      for (const term of type.members) {
        pending.add(term);
      }
    } else {
      yield type;
    }
  }
}

function compatibleItems(
  array: ArrayTypeExpr,
  siblings: ArrayTypeExpr[],
  min: number,
  lookup: Lookup
) {
  for (const other of siblings) {
    const tail = Math.max(array.prefix.length, other.prefix.length);

    for (let index = 0; index < min && index <= tail; index += 1) {
      const left = itemKind(array, index, lookup);
      const right = itemKind(other, index, lookup);

      if (left !== undefined && right !== undefined && left !== right) {
        return false;
      }
    }
  }

  return true;
}

function compatibleArray(
  arm: TypeExpr,
  requirements: ArrayRequirements,
  lookup: Lookup
) {
  const parts = intersectionMembers([arm], lookup)
    .map((part) => (checkedArrayBounds(part) ? part : typeProjection(part)))
    .toArray();

  const { requirements: branch } = arrayRequirements(parts, lookup);

  if (!branch) {
    return true;
  }

  const min = Math.max(requirements.min, branch.min);

  return (
    min <= Math.min(requirements.max, branch.max) &&
    branch.arrays.every((array) =>
      compatibleItems(array, requirements.arrays, min, lookup)
    )
  );
}

function requiredArm(type: TypeExpr, lookup: Lookup) {
  if (!isString(type) && type.kind === "intersection") {
    return (
      intersectionMembers(type.members, lookup).find(
        (part) => isContainer(part) || isScalarArm(part)
      ) ?? type
    );
  }

  return type;
}

function choiceConstraints(
  branches: TypeExpr[],
  lookup: Lookup,
  requirements: ArrayRequirements | undefined
): Constraints | undefined {
  const array: TypeExpr[] = [];
  const object: TypeExpr[] = [];
  const scalar: TypeExpr[] = [];
  const arms = { array, object };
  let implicit = false;

  for (const branch of branches) {
    const arm = projectedIntersection(branch);
    const type = projectedTarget(arm, lookup);

    if (!isString(type) && type.kind === "untyped") {
      array.push(type.array);
      object.push(type.object);
      implicit = true;
      continue;
    }

    const explicit = requiredArm(type, lookup);

    if (isContainer(explicit)) {
      arms[explicit.kind].push(arm);
    } else if (isScalarArm(explicit)) {
      scalar.push(arm);
    } else {
      return undefined;
    }
  }

  const mixedObject = object.length > 0 && scalar.length > 0;

  if (!requirements || (!array.length && !mixedObject)) {
    return implicit
      ? { array: union(array), object: union(object) }
      : undefined;
  }

  const matching = array.filter((arm) =>
    compatibleArray(arm, requirements, lookup)
  );

  return {
    array: union(matching),
    object: union(object),
    scalar: implicit ? "unknown" : union(scalar),
  };
}

function arrayBranches(member: TypeExpr) {
  if (isString(member) || !("members" in member)) {
    return [member];
  }

  return projectedAlternatives(member);
}

function constraintArms(
  member: TypeExpr,
  lookup: Lookup,
  requirements: ArrayRequirements | undefined
): Constraints | undefined {
  if (isString(member)) {
    return undefined;
  }

  if (member.kind === "untyped") {
    return { ...member, scalar: untypedScalars(member) };
  }

  return member.kind === "anyOf" || member.kind === "oneOf"
    ? choiceConstraints(arrayBranches(member), lookup, requirements)
    : undefined;
}

function objectCases(type: TypeExpr, missing?: Set<string>): TypeExpr {
  const value = typeProjection(type);

  if (isString(value)) {
    return value;
  }

  if (value.kind === "untyped") {
    return objectCases(value.object, missing);
  }

  if ("members" in value) {
    const combine = value.kind === "intersection" ? intersect : union;

    return combine(
      projectedAlternatives(value).map((part) => objectCases(part, missing))
    );
  }

  if (
    missing &&
    value.kind === "object" &&
    value.fields.some((field) => field.required && missing.has(field.name))
  ) {
    return "never";
  }

  return value;
}

const primitiveMethods = new Set<string>([
  "toExponential",
  "toFixed",
  "toLocaleString",
  "toPrecision",
  "toString",
  "valueOf",
] satisfies (keyof number)[]);

function projectedGuard(type: TypeExpr) {
  if (
    isString(type) ||
    type.kind !== "object" ||
    type.additional !== "never" ||
    type.fields.some((field) => field.required)
  ) {
    return "open";
  }

  return objectGuard(type) ?? "excludeIterables";
}

function projectedObject(
  choice: ObjectExpr,
  constraint: TypeExpr
): ObjectExpr | "unknown" {
  if (choice.index === undefined) {
    return { ...choice, guard: projectedGuard(choice) };
  }

  if (implicitDictionary(choice) && constraint !== "unknown") {
    const guard = projectedGuard(constraint);

    return guard === "closed"
      ? "unknown"
      : { kind: "object", fields: [], guard };
  }

  return choice;
}

function applyArrayLimit(value: TypeExpr, limit: TypeExpr, lookup: Lookup) {
  function apply(arm: TypeExpr): TypeExpr {
    const type = projectedIntersection(
      intersect(intersectionMembers([arm], lookup).toArray())
    );

    if (!isString(type) && type.kind === "untyped") {
      return { ...type, array: intersect([type.array, limit]) };
    }

    const explicit = requiredArm(type, lookup);

    if (
      isScalarArm(explicit) ||
      (isContainer(explicit) && explicit.kind === "object")
    ) {
      return arm;
    }

    return intersect([
      arm,
      isContainer(explicit) ? limit : arrayOrOther(limit),
    ]);
  }

  return !isString(value) && "members" in value && value.kind !== "intersection"
    ? union(value.members.map(apply))
    : apply(value);
}

function constrainArray(member: TypeExpr, limit: TypeExpr) {
  return limit !== "unknown" && !isString(member) && member.kind === "union"
    ? union(member.members.map((arm) => intersect([arm, limit])))
    : intersect([member, limit]);
}

function containerConstraints(members: TypeExpr[], lookup: Lookup) {
  const { parts, limit, requirements } = arrayRequirements(members, lookup);
  const rest: TypeExpr[] = [];
  const groups: Constraints[] = [];

  for (const member of parts) {
    const group = constraintArms(member, lookup, requirements);

    if (group) {
      groups.push(group);
    } else {
      rest.push(member);
    }
  }

  return { parts, limit, rest, groups };
}

function onlyArrays(type: TypeExpr): boolean {
  return (
    !isString(type) &&
    (type.kind === "array" ||
      (type.kind === "union" && type.members.every(onlyArrays)))
  );
}

type ArrayChoice = Extract<TypeExpr, { members: TypeExpr[] }>;

function sharedArrayChoices(
  variants: ArrayChoice[],
  { parts, limit, min }: ReturnType<typeof arrayRequirements>,
  lookup: Lookup
): TypeExpr | undefined {
  if (variants.length < 2) {
    return parts.every(onlyArrays) ? undefined : (variants[0] ?? "unknown");
  }

  if (
    limit !== "unknown" &&
    new Set(variants.map(typeKeys("binding"))).size === 1
  ) {
    return variants[0];
  }

  if (min === 0) {
    return undefined;
  }

  const groups = new Map<string, TypeExpr[]>();

  for (const variant of variants) {
    const seen = new Set<string>();

    for (const arm of variant.members) {
      const type = projectedTarget(arm, lookup);

      const kind =
        isContainer(type) && type.kind === "array"
          ? itemKind(type, 0, lookup)
          : undefined;

      if (!kind || seen.has(kind)) {
        return undefined;
      }

      seen.add(kind);
      const group = groups.get(kind) ?? [];
      group.push(arm);
      groups.set(kind, group);
    }
  }

  return union(
    groups
      .values()
      .filter((group) => group.length === variants.length)
      .map(intersect)
      .toArray()
  );
}

function intersectScalars(terms: TypeExpr[]) {
  if (terms.length < 2) {
    return intersect(terms);
  }

  const nil = literal(null);
  const kinds: TypeExpr[] = [nil, "boolean", "string", "number", "int64"];
  let exact = true;

  function accepts(part: TypeExpr, kind: TypeExpr): boolean {
    if (kinds.includes(part)) {
      return part === kind;
    }

    if (!isString(part)) {
      if (part.kind === "literal" && part.value === null) {
        return kind === nil;
      }

      if (part.kind === "union") {
        return part.members.some((arm) => accepts(arm, kind));
      }

      if (part.kind === "intersection") {
        return part.members.every((arm) => accepts(arm, kind));
      }
    }

    exact = false;

    return true;
  }

  const common = kinds.filter((kind) =>
    terms.every((term) => accepts(term, kind))
  );

  return exact || !common.length ? union(common) : intersect(terms);
}

function projectArrayChoices(members: TypeExpr[], lookup: Lookup) {
  const resolved = intersectionMembers(members, lookup)
    .map((part) => (checkedArrayBounds(part) ? part : typeProjection(part)))
    .filter((part) => part !== "unknown")
    .toArray();

  const bounds = arrayRequirements(resolved, lookup);
  const { parts, limit, requirements } = bounds;

  const requiresArray = parts.some(
    (part) => isContainer(part) && part.kind === "array"
  );

  const groups = Map.groupBy(parts, implicitDictionary);
  const arrays: TypeExpr[] = [limit];
  const objects = groups.get(true) ?? [];
  const scalars: TypeExpr[] = [];
  const untyped: Extract<TypeExpr, { kind: "untyped" }>[] = [];
  const variants: ArrayChoice[] = [];

  for (const part of groups.get(false) ?? []) {
    if (isString(part)) {
      return members;
    }

    if (part.kind === "untyped") {
      untyped.push(part);
      continue;
    }

    const group = choiceConstraints(
      arrayBranches(part),
      lookup,
      requirements ?? { arrays: [], min: 0, max: Infinity }
    );

    if (
      group?.scalar === undefined ||
      (group.scalar === "unknown" && !requiresArray)
    ) {
      return members;
    }

    if (!isString(group.array) && group.array.kind === "union") {
      variants.push(group.array);
    } else {
      arrays.push(group.array);
    }

    objects.push(group.object);
    scalars.push(group.scalar);
  }

  if (!scalars.length) {
    return limit !== "unknown" && untyped.length
      ? [applyArrayLimit(intersect(untyped), limit, lookup)]
      : members;
  }

  const variant = sharedArrayChoices(variants, bounds, lookup);

  if (variant === undefined) {
    return members;
  }

  const common = intersect([...arrays, ...untyped.map((item) => item.array)]);
  const array = constrainArray(variant, common);

  const constraint = intersect(untyped.map((item) => item.object));

  const sibling =
    objects.find((item) => !implicitDictionary(item)) ?? constraint;

  const object = intersect([
    constraint,
    ...objects.map((part) =>
      !isString(part) && part.kind === "object"
        ? projectedObject(part, sibling)
        : part
    ),
  ]);

  const scalar = intersectScalars([
    ...scalars,
    ...untyped
      .values()
      .map(untypedScalars)
      .filter((type) => type !== "unknown"),
  ]);

  return groups.has(true) ? [object] : [union([array, object, scalar])];
}

function possibleObject(type: TypeExpr) {
  return !isScalarArm(type) && !(isContainer(type) && type.kind === "array");
}

function objectChoices(type: TypeExpr) {
  return !isString(type) && type.kind === "union"
    ? type.members.filter(possibleObject)
    : [type];
}

function patternMayNarrow(
  patterns: NonNullable<ObjectExpr["patterns"]>,
  fields: Field[]
) {
  if (patterns.length * fields.length > typeProductLimit) {
    return true;
  }

  return patterns.some(({ source, type }) => {
    if (!isString(source)) {
      return true;
    }

    if (type === "unknown" || fields.every((field) => field.type === type)) {
      return false;
    }

    const pattern = new RegExp(source, "u");

    return fields.some(
      (field) => field.type !== type && pattern.test(field.name)
    );
  });
}

// A string index admits surplus fresh keys and excludes interfaces.
// Keep its value constraint on each key the closed sibling allows.
function closedDictionaryFields(
  object: ObjectExpr,
  closed: ObjectExpr
): Field[] | undefined {
  const { additional, fields, index, patterns, conditionalNames } =
    objectProjection(object);

  if (
    index === undefined ||
    index === "never" ||
    conditionalNames !== undefined
  ) {
    return undefined;
  }

  if (additional === undefined && !patterns) {
    return undefined;
  }

  const implied =
    additional === undefined ||
    additional === "unknown" ||
    closed.fields.every(({ type }) => type === additional);

  if (!implied || patterns) {
    const declared = new Set(fields.map(({ name }) => name));

    const missing = closed.fields.filter(
      ({ name, type }) => type !== "never" && !declared.has(name)
    );

    if (!implied && missing.some(({ type }) => type !== additional)) {
      return undefined;
    }

    if (patterns && missing.length && patternMayNarrow(patterns, missing)) {
      return undefined;
    }
  }

  return implied &&
    fields.every(({ fromIndex, required }) => fromIndex === true && !required)
    ? []
    : fields;
}

function presenceBranch(
  member: TypeExpr,
  lookup: Lookup,
  allowOptional: boolean | "pattern" = false,
  parent?: ObjectExpr
):
  | {
      object: ObjectExpr;
      untyped: Extract<TypeExpr, { kind: "untyped" }> | undefined;
    }
  | undefined {
  const lookupConstraints = (id: string) => lookup(id, "constraints");
  const source = resolveReference(member, lookupConstraints);

  const untyped =
    !isString(source) && source.kind === "untyped" ? source : undefined;

  const branch = untyped ? untypedObject(untyped) : source;

  if (branch === undefined) {
    return undefined;
  }

  const sourceObject = resolveReference(branch, lookupConstraints);

  if (!isContainer(sourceObject) || sourceObject.kind !== "object") {
    return undefined;
  }

  const fields =
    parent?.additional === "never"
      ? closedDictionaryFields(sourceObject, parent)
      : undefined;

  const object: ObjectExpr =
    fields?.every(({ required }) => required) === true
      ? { kind: "object", fields }
      : sourceObject;

  if (
    object.additional !== undefined ||
    object.patterns ||
    object.index === "never" ||
    object.conditionalNames !== undefined
  ) {
    return undefined;
  }

  function optionalAllowed(field: Field) {
    return (
      allowOptional === "pattern" ||
      (allowOptional && !Object.hasOwn(Object.prototype, field.name))
    );
  }

  if (
    (allowOptional === false && !object.fields.length) ||
    object.fields.some(
      (field) =>
        matchesBuiltIn(field) || (!field.required && !optionalAllowed(field))
    )
  ) {
    return undefined;
  }

  return { object, untyped };
}

function presenceObject(parent: TypeExpr): ObjectExpr | undefined {
  const type = typeProjection(parent);

  const source =
    !isString(type) && type.kind === "untyped" ? type.object : type;

  const [object, ...others] = objectChoices(source);

  if (others.length || object === undefined || !isContainer(object)) {
    return undefined;
  }

  return object.kind === "object" && !object.patterns ? object : undefined;
}

function choiceParent(parent?: TypeExpr): ObjectExpr | undefined {
  if (parent === undefined) {
    return undefined;
  }

  return isContainer(parent) && parent.kind === "object"
    ? objectProjection(parent)
    : presenceObject(parent);
}

// A key required by one branch and forbidden by its closed peer proves
// exclusivity. Only the parent decides whether to admit fresh extra keys.
function disjointPresence(
  choice: Extract<TypeExpr, { members: TypeExpr[] }>,
  closed: TypeExpr,
  parent: ObjectExpr | undefined,
  lookup: Lookup
): PropertyProjection | undefined {
  if (
    !parent ||
    parent.index !== undefined ||
    choice.kind !== "oneOf" ||
    choice.members.length !== 2
  ) {
    return undefined;
  }

  if (
    isString(closed) ||
    closed.kind !== "object" ||
    closed.additional !== "never" ||
    closed.patterns
  ) {
    return undefined;
  }

  const other = choice.members.find((arm) => arm !== closed);

  if (other === undefined) {
    return undefined;
  }

  const branch = presenceBranch(other, lookup)?.object;

  if (!branch || !implicitIndex(branch)) {
    return undefined;
  }

  const required = new Set(branch.fields.map(({ name }) => name));

  const forbidden = objectProjection(closed).fields.some(
    ({ name, type }) => type === "never" && required.has(name)
  );

  if (
    !forbidden ||
    (parent.additional === "never" &&
      !required.isSubsetOf(new Set(parent.fields.map(({ name }) => name))))
  ) {
    return undefined;
  }

  const structural: ObjectExpr = {
    kind: "object",
    fields: branch.fields,
    ...(parent.additional === undefined && { conditionalNames: "dynamic" }),
  };

  return { type: intersect([parent, union([structural, closed])]) };
}

const prototypeKeys = Object.getOwnPropertyNames(Object.prototype);

function patternIndexKey(source: string) {
  const match = patternKey(source);

  if (!match || !match.name || !(match.prefix || match.suffix)) {
    return null;
  }

  // A missing key may still read a method inherited from Object.prototype.
  const pattern = new RegExp(source, "u");

  return prototypeKeys.some((name) => pattern.test(name)) ? null : match;
}

function choiceWithIntegerPrefix(
  arms: ObjectExpr[],
  exclusive: boolean,
  parent?: ObjectExpr
): PropertyProjection | undefined {
  if (!parent || parent.sharedNumbers || parent.additional !== "unknown") {
    return undefined;
  }

  const [pattern, other] = parent.patterns ?? [];

  if (
    !pattern ||
    other ||
    pattern.type !== "integer" ||
    !isString(pattern.source)
  ) {
    return undefined;
  }

  const match = patternIndexKey(pattern.source);

  if (!match || !match.prefix || match.suffix) {
    return undefined;
  }

  const fields = new Map(parent.fields.map((field) => [field.name, field]));

  for (const arm of arms) {
    for (const { name } of arm.fields) {
      if (!fields.has(name) && name.startsWith(match.name)) {
        fields.set(name, { name, type: "integer", required: false });
      }
    }
  }

  const projected = propertyChoices(arms, exclusive, {
    ...parent,
    fields: [...fields.values()],
  });

  return projected && { ...projected, integerPrefix: match.name };
}

function presenceParent(parent?: TypeExpr) {
  const source = choiceParent(parent);

  const kind =
    parent === undefined || isString(parent) ? undefined : parent.kind;

  const closedProjection =
    kind === "untyped" && source?.projection?.additional === "never";

  return {
    object: closedProjection ? source.projection : source,
    objectOnly: kind === "object",
    closedProjection,
  };
}

function projectPresence(
  choice: Extract<TypeExpr, { members: TypeExpr[] }>,
  lookup: Lookup,
  parent?: TypeExpr
): PropertyProjection | undefined {
  const { object, objectOnly, closedProjection } = presenceParent(parent);

  if (parent !== undefined && object === undefined) {
    return undefined;
  }

  const arms: ObjectExpr[] = [];
  const untyped = [];
  const exclusive = choice.kind === "oneOf";

  // Pattern keys can be present even when additionalProperties is false.
  const plain = objectOnly && !object?.patterns ? object : undefined;

  function allowOptional(member: TypeExpr) {
    if (parent !== undefined && !plain) {
      return closedProjection;
    }

    // A discriminator can select named models with identical optional fields.
    return (
      object?.additional === "never" ||
      (exclusive && !isString(member) && member.kind === "object")
    );
  }

  function branch(member: TypeExpr) {
    // A bare anyOf arm matches every value but evaluates no properties.
    if (member === "unknown" && !exclusive && object?.additional === "never") {
      const empty: ObjectExpr = { kind: "object", fields: [] };

      const nonObjects =
        parent !== undefined && !isString(parent) && parent.kind === "untyped"
          ? parent
          : undefined;

      return { object: empty, untyped: nonObjects };
    }

    return presenceBranch(member, lookup, allowOptional(member), plain);
  }

  for (const member of choice.members) {
    const arm = branch(member);

    if (!arm) {
      return disjointPresence(choice, member, plain, lookup);
    }

    if (arm.untyped) {
      untyped.push(arm.untyped);
    }

    arms.push(arm.object);
  }

  const projected = propertyChoices(arms, exclusive, object);

  if (projected === undefined) {
    return choiceWithIntegerPrefix(arms, exclusive, object);
  }

  // A non-object satisfies every bare required keyword, including duplicates.
  const matches = exclusive ? untyped.length === 1 : untyped.length > 0;

  if (!matches || objectOnly) {
    return projected;
  }

  const type = parent ?? untyped[0];

  if (type === undefined || isString(type)) {
    return undefined;
  }

  if (type.kind === "untyped") {
    return { type: { ...type, object: projected.type } };
  }

  return type.kind === "union"
    ? {
        type: union(
          type.members.map((part) => (part === object ? projected.type : part))
        ),
      }
    : undefined;
}

const plainValues = new Set<TypeExpr>(["string", "number", "boolean"]);
const patternValues = new Set<TypeExpr>([...plainValues, "integer"]);

function closedPattern(type: TypeExpr | undefined): type is ObjectExpr {
  if (type === undefined || !isContainer(type) || type.kind !== "object") {
    return false;
  }

  return !!type.patterns && type.additional === "never" && !type.sharedNumbers;
}

function patternFields(parent: ObjectExpr) {
  return new Map(
    objectProjection(parent).fields.map(({ name, type }) => [name, type])
  );
}

// Absent keys satisfy both optional tests. If the parent guarantees a
// required field's value, its presence must instead defeat the optional
// test. A required scalar key cannot come from Object.prototype.
function patternPresence(
  fields: Field[],
  known: Map<string, TypeExpr>
): TypeExpr | undefined {
  if (fields.every((field) => field.required)) {
    return undefined;
  }

  const guards: TypeExpr[] = [];

  for (const { name, type, required } of fields) {
    const value = known.get(name) ?? "never";

    if (
      !patternValues.has(value) ||
      !patternValues.has(type) ||
      (required && value !== type)
    ) {
      return undefined;
    }

    guards.push({
      kind: "object",
      ...(required && { additional: "never" }),
      fields: [{ name, required: !required, type: required ? "never" : value }],
    });
  }

  return union(guards);
}

// Only count direct tests with known constraints. An unlisted name can
// still match a pattern even if additional properties are forbidden.
function optionalPatternChoice(
  choice: Extract<TypeExpr, { members: TypeExpr[] }>,
  parent: ObjectExpr,
  lookup: Lookup,
  request: boolean
): PropertyProjection | undefined {
  const arms: ObjectExpr[] = [];
  const known = patternFields(parent);

  for (const member of choice.members) {
    if (isString(member) || member.kind !== "object" || member.projection) {
      return undefined;
    }

    const [field, other] = member.fields;

    if (!field || other || field.trigger) {
      return undefined;
    }

    if (!known.has(field.name) || !presenceBranch(member, lookup, "pattern")) {
      return undefined;
    }

    arms.push(member);
  }

  const fields = arms.flatMap((arm) => arm.fields);

  if (
    fields.some(
      ({ name, required }) => required || Object.hasOwn(Object.prototype, name)
    )
  ) {
    const needed = request ? undefined : patternPresence(fields, known);

    return needed === undefined
      ? undefined
      : { type: intersect([choice, parent, needed]) };
  }

  const same = fields[0]?.name === fields[1]?.name;

  function canCheckPresentField({ name, type }: Field) {
    const value = known.get(name) ?? "never";
    const fixed = same || value === "never" || plainValues.has(value);

    return (
      plainValues.has(type) &&
      (fixed || (value === "integer" && type !== "number"))
    );
  }

  if (request && !fields.every(canCheckPresentField)) {
    return undefined;
  }

  const projected = propertyChoices(arms, true, objectProjection(parent));

  return projected && { type: intersect([choice, projected.type]) };
}

function keyGuard(present?: string, absent?: string): ObjectExpr {
  const fields: Field[] = [];

  if (present !== undefined) {
    fields.push({ name: present, required: true, type: "unknown" });
  }

  if (absent !== undefined) {
    fields.push({ name: absent, required: false, type: "never" });
  }

  return {
    kind: "object",
    fields,
    ...(present !== undefined && { conditionalNames: "dynamic" }),
  };
}

function checkAlternatives(
  check: Constraint
): { pass: TypeExpr; fail: TypeExpr } | undefined {
  if (check.kind === "not") {
    const row = untypedObject(check.schema) ?? check.schema;

    if (isString(row) || row.kind !== "object" || !implicitIndex(row)) {
      return undefined;
    }

    const [field, other] = row.fields;

    if (field?.required !== true || other || field.type !== "unknown") {
      return undefined;
    }

    return Object.hasOwn(Object.prototype, field.name)
      ? undefined
      : { pass: keyGuard(undefined, field.name), fail: keyGuard(field.name) };
  }

  if (check.kind === "propertyNames") {
    const { item, min, max } = check.schema;

    if (min === 1 && max === undefined && item === "unknown") {
      const empty: ObjectExpr = { kind: "object", fields: [], guard: "empty" };

      return { pass: "unknown", fail: empty };
    }
  }

  if (check.kind === "dependentRequired") {
    const [first, other] = check.required;
    const { name } = check;

    if (
      first !== undefined &&
      other === undefined &&
      ![first, name].some((item) => Object.hasOwn(Object.prototype, item))
    ) {
      return {
        pass: union([keyGuard(undefined, name), keyGuard(first)]),
        fail: first === name ? "never" : keyGuard(name, first),
      };
    }
  }

  return undefined;
}

export function openRow(type?: TypeExpr): type is ObjectExpr {
  if (type === undefined || isString(type) || type.kind !== "object") {
    return false;
  }

  return (
    !type.patterns &&
    !type.projection &&
    type.index === undefined &&
    type.additional === undefined
  );
}

function checkedRow(
  member?: TypeExpr
): { row: TypeExpr | undefined; check: Constraint } | undefined {
  if (member === undefined || isString(member)) {
    return undefined;
  }

  if (member.kind === "checked") {
    return { row: member.type, check: member.constraint };
  }

  if (member.kind !== "intersection" || member.members.length !== 2) {
    return undefined;
  }

  const [row, part] = member.members;

  if (part === undefined || isString(part)) {
    return undefined;
  }

  return part.kind === "checked" && part.type === "unknown"
    ? { row, check: part.constraint }
    : undefined;
}

function openChoice(
  choice: Extract<TypeExpr, { kind: "oneOf" }>,
  parent?: TypeExpr
): PropertyProjection | undefined {
  if (!openRow(parent) || !choice.domains) {
    return undefined;
  }

  const index = choice.members.findIndex(openRow);
  const plain = choice.members[index];
  const other = checkedRow(choice.members[1 - index]);

  if (!openRow(plain) || !other || !openRow(other.row)) {
    return undefined;
  }

  const { row, check } = other;
  const known = patternFields(parent);
  const implied = (field: Field) => known.get(field.name) === field.type;
  const fields = [...row.fields, ...plain.fields];

  if (
    !row.fields.every(implied) ||
    fields.some(
      (field) =>
        field.required ||
        field.trigger === true ||
        !plainValues.has(field.type) ||
        Object.hasOwn(Object.prototype, field.name)
    )
  ) {
    return undefined;
  }

  const [field, next] = plain.fields.filter((item) => !implied(item));
  const guards = checkAlternatives(check);

  if (!guards || next || (field && known.has(field.name))) {
    return undefined;
  }

  const arms = projectedAlternatives(choice);
  const plainWinner = intersect([arms[index] ?? "never", guards.fail]);

  if (!field) {
    return { type: intersect([parent, plainWinner]) };
  }

  const type = union([
    ...plainValues.difference(new Set([field.type])),
    literal(null),
    { kind: "mapped", wire: "unknown", projection: "object" },
  ]);

  const checkedWinner = intersect([
    arms[1 - index] ?? "never",
    guards.pass,
    { kind: "object", fields: [{ name: field.name, required: true, type }] },
  ]);

  return { type: intersect([parent, union([plainWinner, checkedWinner])]) };
}

function unrestrictedObject(type: TypeExpr) {
  if (openRow(type) && !type.fields.length) {
    return type.conditionalNames === "dynamic";
  }

  return !isString(type) && type.kind === "union"
    ? type.members.some(implicitDictionary)
    : implicitDictionary(type);
}

// With no then branch, a presence test succeeds if either its predicate or
// its alternative succeeds. Neither required keyword evaluates a property.
function presenceTests(check: Constraint, lookup: Lookup) {
  if (check.kind !== "if" || check.consequent !== undefined) {
    return null;
  }

  const tests = [];

  for (const branch of [check.condition, check.alternative]) {
    const arm = presenceBranch(branch, lookup);

    if (
      !arm?.untyped ||
      arm.object.fields.some((field) => field.evaluated !== false)
    ) {
      return null;
    }

    tests.push(arm.object.fields);
  }

  return tests;
}

function annotatedRows(
  parts: Untyped[],
  tests: Field[][] | null,
  lookup: Lookup
) {
  const fields = new Map<string, Field>();

  for (const row of intersectionMembers(
    parts.map((part) => part.object),
    (id) => lookup(id, "constraints")
  )) {
    if (row === "unknown" || unrestrictedObject(row)) {
      continue;
    }

    const object: TypeExpr =
      tests && openRow(row) && Array.isArray(row.conditionalNames)
        ? { kind: "object", fields: row.fields }
        : row;

    const arm = presenceBranch(object, lookup, true);

    if (!arm || arm.object.projection || arm.untyped) {
      return null;
    }

    for (const field of arm.object.fields) {
      if (fields.has(field.name)) {
        return null;
      }

      fields.set(field.name, field);
    }
  }

  return (tests ?? [[]]).map<ObjectExpr>((required) => {
    const merged = new Map(fields);

    for (const field of required) {
      merged.set(field.name, {
        ...(fields.get(field.name) ?? field),
        required: true,
      });
    }

    return { kind: "object", fields: [...merged.values()] };
  });
}

// An array or scalar rule can be vacuous on objects without being vacuous
// on the other JSON kinds. Preserve the named array projection separately.
function annotatedArm(member: TypeExpr, lookup: Lookup) {
  const parts: Untyped[] = [];
  let tests: Field[][] | null = null;

  for (const part of intersectionMembers([member], lookup)) {
    const check =
      !isString(part) && part.kind === "checked" ? part.constraint : undefined;

    const type = typeProjection(part);

    if (
      type === "unknown" &&
      (part === "unknown" ||
        check?.kind === "number" ||
        check?.kind === "string")
    ) {
      continue;
    }

    if (!isString(type) && type.kind === "untyped") {
      parts.push(type);
    } else if (check && !tests) {
      tests = presenceTests(check, lookup);

      if (!tests) {
        return null;
      }
    } else {
      return null;
    }
  }

  const objects = annotatedRows(parts, tests, lookup);

  return (
    objects && {
      objects,
      array: intersect(parts.map((part) => part.array)),
      number: intersect(parts.map((part) => part.number)),
      text: intersect(parts.map((part) => part.text)),
    }
  );
}

function annotatedChoice(
  members: TypeExpr[],
  parent: TypeExpr | undefined,
  lookup: Lookup
): PropertyProjection | undefined {
  const { object } = presenceParent(parent);

  if (
    object?.additional !== "never" ||
    !object.fields.some((field) => field.evaluated === false)
  ) {
    return undefined;
  }

  const arms: ObjectExpr[] = [];
  const binding = typeKeys("binding");
  const arrays = new Map<number, TypeExpr>();
  const allowed = new Set(object.fields.map(({ name }) => name));
  const text = new Set<TypeExpr>();
  const numbers = new Set<TypeExpr>();

  for (const member of members) {
    const arm = annotatedArm(member, lookup);

    if (!arm) {
      return undefined;
    }

    for (const row of arm.objects) {
      if (
        !row.fields.some(({ name, required }) => required && !allowed.has(name))
      ) {
        arms.push(row);
      }
    }

    text.add(arm.text);
    numbers.add(arm.number);

    const array = resolveReference(arm.array, lookup);
    const signature = binding(array);

    if (array !== arm.array || !arrays.has(signature)) {
      arrays.set(signature, arm.array);
    }
  }

  if (parent === undefined || isString(parent)) {
    return undefined;
  }

  if (parent.kind === "object") {
    return propertyChoices(arms, false, object);
  }

  if (parent.kind !== "untyped") {
    return undefined;
  }

  const array = intersect([parent.array, union([...arrays.values()])]);
  const closed: ObjectExpr = { ...object, guard: projectedGuard(object) };
  const projected = propertyChoices(arms, false, closed);

  return (
    projected && {
      type: union(
        alternatives({
          ...parent,
          text: intersect([parent.text, union([...text])]),
          number: intersect([parent.number, union([...numbers])]),
          array,
          object: projected.type,
        })
      ),
    }
  );
}

function projectKeyChoices(
  members: TypeExpr[],
  lookup: Lookup,
  request = false
): PropertyProjection | undefined {
  if (members.length !== 2) {
    return undefined;
  }

  for (const [index, member] of members.entries()) {
    const choice = resolveReference(member, lookup);

    if (
      !isString(choice) &&
      (choice.kind === "oneOf" || choice.kind === "anyOf")
    ) {
      const parent = members[1 - index];
      const projected = projectPresence(choice, lookup, parent);

      if (!projected && choice.kind === "anyOf") {
        return annotatedChoice(choice.members, parent, lookup);
      }

      if (projected || choice.kind !== "oneOf" || choice.members.length !== 2) {
        return projected;
      }

      return closedPattern(parent)
        ? optionalPatternChoice(choice, parent, lookup, request)
        : openChoice(choice, parent);
    }
  }

  return undefined;
}

export type InputDictionary = ObjectExpr & {
  choice?: PropertyChoice;
  finite?: true;
  checkOnly?: true;
  integerPrefix?: string;
  integerItems?: IntegerItems;
};

function scalarRequirements(fields: Field[]): PropertyArm | undefined {
  const required: [string, PropertyArm[string]][] = [];

  for (const { name, type } of fields) {
    if (
      !isString(type) ||
      type === "never" ||
      type === "Blob" ||
      type === "int64"
    ) {
      return undefined;
    }

    required.push([name, type]);
  }

  return Object.fromEntries(required);
}

function propertyRule(
  choice: Extract<TypeExpr, { members: TypeExpr[] }>,
  lookup: Lookup,
  untyped: boolean
): PropertyChoice | undefined {
  if (untyped && choice.members.length < 2) {
    return undefined;
  }

  const arms: PropertyArm[] = [];
  let budget = typeProductLimit;

  for (const item of choice.members) {
    const inline = isString(item) || item.kind !== "ref";
    const branch = untyped || inline ? presenceBranch(item, lookup) : undefined;

    if (untyped && !branch?.untyped) {
      return undefined;
    }

    const arm = branch && scalarRequirements(branch.object.fields);

    if (!arm) {
      return undefined;
    }

    budget -= 1 + Object.keys(arm).length;

    if (budget < 0) {
      return undefined;
    }

    arms.push(arm);
  }

  return { alternatives: arms, exclusive: choice.kind === "oneOf" };
}

function typedDictionary(
  members: TypeExpr[],
  lookup: Lookup
): InputDictionary | undefined {
  if (members.length !== 2) {
    return undefined;
  }

  const dictionary = members.find(
    (part): part is ObjectExpr => isContainer(part) && part.kind === "object"
  );

  const choice = members.find((part) => part !== dictionary);

  if (
    !dictionary ||
    dictionary.patterns ||
    dictionary.index !== dictionary.additional
  ) {
    return undefined;
  }

  if (dictionary.index !== undefined && dictionary.index !== "unknown") {
    return undefined;
  }

  if (
    choice === undefined ||
    isString(choice) ||
    (choice.kind !== "oneOf" && choice.kind !== "anyOf")
  ) {
    return undefined;
  }

  const rule = propertyRule(choice, lookup, false);

  return rule && { ...dictionary, choice: rule };
}

export function integerValues(type: TypeExpr) {
  if (type === "integer") {
    return true;
  }

  if (isString(type) || !("members" in type) || type.kind === "intersection") {
    return false;
  }

  return (
    type.members.includes("integer") &&
    type.members.every((part) => {
      if (isString(part)) {
        return part === "integer" || part === "string" || part === "boolean";
      }

      return (
        isContainer(part) || (part.kind === "literal" && !isNumber(part.value))
      );
    })
  );
}

export interface InputIntegers {
  names: Set<string>;
  patterns: Omit<KeyPattern, "value">[];
}

export function inputIntegers(expr: TypeExpr, lookup: Lookup): InputIntegers {
  function project(member: TypeExpr): TypeExpr {
    const value = typeProjection(member);

    if (
      isString(value) ||
      !("members" in value) ||
      value.kind === "intersection"
    ) {
      return value;
    }

    return {
      ...value,
      members: value.members.map((type) =>
        typeProjection(resolveReference(type, lookup))
      ),
    };
  }

  const names = new Set<string>();
  const patterns: InputIntegers["patterns"] = [];
  const parts = intersectionMembers([expr], lookup).toArray();

  // Intersected dictionaries have separate fallback rules. Their integer
  // patterns still constrain every matching key on the object arm.
  function collectPatterns(part: TypeExpr) {
    const input = typeProjection(part);

    if (isString(input) || input.kind !== "untyped") {
      return;
    }

    const object = resolveReference(input.object, lookup);

    if (part === input && parts.length === 1 && isContainer(object)) {
      return;
    }

    for (const term of intersectionMembers([object], lookup)) {
      if (!isContainer(term) || term.kind !== "object") {
        continue;
      }

      for (const { source, type } of term.patterns ?? []) {
        const match = isString(source) ? patternKey(source) : undefined;

        if (match && integerValues(project(resolveReference(type, lookup)))) {
          patterns.push(match);
        }
      }
    }
  }

  const pattern = parts.length === 2 ? parts.find(closedPattern) : undefined;
  const projected = pattern?.projection && patternFields(pattern);

  for (const part of parts) {
    collectPatterns(part);

    const parent = presenceObject(
      !isString(part) && part.kind === "untyped"
        ? resolveReference(part.object, lookup)
        : part
    );

    const matching = parent?.additional === "never" ? projected : undefined;

    for (const { name, type } of parent?.fields ?? []) {
      const constraint = type === "number" ? matching?.get(name) : undefined;
      const terms = constraint === undefined ? [type] : [type, constraint];

      if (intersectionMembers(terms, lookup).map(project).some(integerValues)) {
        names.add(name);
      }
    }
  }

  return { names, patterns };
}

export function isScalarChoice(expr: TypeExpr, lookup: Lookup) {
  const root = resolveReference(expr, lookup);

  return (
    !isString(root) &&
    root.kind === "intersection" &&
    projectKeyChoices(root.members, lookup)?.scalarChoice === true
  );
}

function nonnegativeInteger(type: TypeExpr) {
  if (isString(type) || projectedIntersection(type) !== "integer") {
    return false;
  }

  const checks =
    type.kind === "intersection"
      ? type.members.filter((part) => part !== "integer")
      : [type];

  return (
    checks.length > 0 &&
    checks.every((part) => {
      if (
        isString(part) ||
        part.kind !== "checked" ||
        part.constraint.kind !== "number"
      ) {
        return false;
      }

      const [rule, other] = part.constraint.rules;

      return !other && rule?.kind === "gte" && rule.value === 0;
    })
  );
}

function itemFractions(
  array: ArrayTypeExpr,
  lookup: Lookup
): Set<number> | "nonnegative" | false | undefined {
  const resolve = (type: TypeExpr) =>
    resolveReference(type, (id) => lookup(id, "constraints"));

  const items = [array.item, ...array.prefix].flatMap((part) => {
    const item = resolve(part);

    if (
      isString(item) ||
      !("members" in item) ||
      item.kind === "intersection"
    ) {
      return [item];
    }

    return item.members.map(resolve);
  });

  const numeric = items.filter((item) => {
    if (isString(item)) {
      return item !== "string" && item !== "boolean" && item !== "never";
    }

    return item.kind !== "literal" || isNumber(item.value);
  });

  if (numeric.length && numeric.every(nonnegativeInteger)) {
    return "nonnegative";
  }

  const values = numeric.map(typeProjection);

  if (!values.includes("integer")) {
    return numeric.every(
      (item) => isString(item) || item.kind === "ref" || item.kind === "literal"
    )
      ? false
      : undefined;
  }

  const exceptions = new Set<number>();

  for (const item of values) {
    if (item === "integer") {
      continue;
    }

    if (isString(item) || item.kind !== "literal" || !isNumber(item.value)) {
      return undefined;
    }

    if (!Number.isInteger(item.value)) {
      exceptions.add(item.value);
    }
  }

  return array.prefix.length && exceptions.size ? undefined : exceptions;
}

function integerItems(
  parts: TypeExpr[],
  lookup: Lookup
): IntegerItems | undefined {
  let allowed: Set<number> | undefined;
  let nonnegative = false;

  for (const array of intersectionMembers(parts, lookup)) {
    if (typeProjection(array) === "unknown" || array === "never") {
      continue;
    }

    if (!isContainer(array) || array.kind !== "array") {
      return undefined;
    }

    const fractions = itemFractions(array, lookup);

    if (fractions === undefined) {
      return undefined;
    }

    if (fractions === "nonnegative") {
      nonnegative = true;
    } else if (fractions !== false) {
      allowed = allowed?.intersection(fractions) ?? fractions;
    }
  }

  if (nonnegative) {
    return "nonnegative";
  }

  return allowed ? [...allowed] : false;
}

export function inputIntegerItems(expr: TypeExpr, lookup: Lookup) {
  const root = typeProjection(resolveReference(expr, lookup));

  if (!isString(root) && "members" in root && root.kind !== "intersection") {
    const members = root.members.map((part) => resolveReference(part, lookup));
    const array = arrayArm({ kind: "union", members });

    return array && integerItems([array], lookup);
  }

  return integerItems([root], lookup);
}

function dictionaryObject(
  type: TypeExpr,
  pattern?: ObjectExpr
): ObjectExpr | undefined {
  const object =
    isContainer(type) && type.kind === "object" && type.index === "unknown"
      ? type
      : presenceObject(type);

  if (
    !object ||
    object.conditionalNames !== undefined ||
    object.additional === "never"
  ) {
    return undefined;
  }

  const covered = pattern !== undefined && pattern.index === object.additional;

  if (
    !covered &&
    object.index !== undefined &&
    !isString(object.index) &&
    !integerValues(object.index)
  ) {
    return undefined;
  }

  return object.fields.some(
    ({ required, type: field, name }) =>
      !isString(field) ||
      (required && (field === "unknown" || name in Object.prototype))
  )
    ? undefined
    : object;
}

function dictionaryParts(
  member: TypeExpr,
  lookup: Lookup
): Constraints | undefined {
  if (isString(member)) {
    return undefined;
  }

  if (member.kind === "union") {
    return choiceConstraints(member.members, lookup, {
      arrays: [],
      min: 0,
      max: Infinity,
    });
  }

  if (member.kind === "object") {
    return { object: member, array: "never" };
  }

  return member.kind === "untyped" ? member : undefined;
}

// A dictionary applies to the object arm of a mixed schema. Array items
// can have their own integer constraint, independent of the string index.
function mixedDictionary(
  members: TypeExpr[],
  lookup: Lookup
): InputDictionary | undefined {
  const records: ObjectExpr[] = [];
  const arrays: TypeExpr[] = [];

  for (const member of members) {
    const parts = dictionaryParts(member, lookup);

    if (!parts) {
      return undefined;
    }

    if (parts.object !== "unknown") {
      const object = dictionaryObject(parts.object);

      if (!object) {
        return undefined;
      }

      records.push(object);
    }

    arrays.push(parts.array);
  }

  const explicit = records.filter((object) => !implicitDictionary(object));

  const [entry, other] = explicit.filter(
    (object) => object.index !== undefined
  );

  const dictionary = explicit.length ? entry : records[0];

  if (!dictionary || other) {
    return undefined;
  }

  const open =
    dictionary.index === "unknown" &&
    (dictionary.additional ?? "unknown") === "unknown";

  if (dictionary.fields.length && !open) {
    return undefined;
  }

  return { ...dictionary, integerItems: integerItems(arrays, lookup) ?? false };
}

// A template index cannot exclude one named key. At a call site the
// argument's concrete keys can still be checked against a sibling catchall.
function patternCatchall(members: TypeExpr[]): InputDictionary | undefined {
  const objects = members.filter(
    (part): part is ObjectExpr => isContainer(part) && part.kind === "object"
  );

  if (
    objects.length !== members.length ||
    !objects.some((part) => part.patterns)
  ) {
    return undefined;
  }

  return objects.find(
    (part) =>
      !part.patterns && part.additional === "int64" && part.fields.length > 0
  );
}

function patternDictionary(
  members: TypeExpr[],
  lookup: Lookup
): ObjectExpr | undefined {
  if (members.length !== 2) {
    return undefined;
  }

  const parts = members.map((part) => resolveReference(part, lookup));
  const entry = parts.find(closedPattern);
  const sibling = parts.find((part) => part !== entry);

  if (!entry || sibling === undefined) {
    return undefined;
  }

  const known = patternFields(entry);
  const fallback = entry.index;

  function canUsePatternRule(type: TypeExpr, inChoice = false): boolean {
    if (
      isString(type) ||
      type.kind === "array" ||
      (type.kind === "literal" && type.value === null)
    ) {
      return true;
    }

    if ("members" in type) {
      const conditional = inChoice || type.kind !== "intersection";

      return (
        type.kind !== "oneOf" &&
        type.members.every((part) => canUsePatternRule(part, conditional))
      );
    }

    if (type.kind !== "object" && type.kind !== "untyped") {
      return false;
    }

    const object = dictionaryObject(type, entry);

    if (!object || object.patterns) {
      return false;
    }

    const { additional, index } = object;

    const uniform =
      additional !== undefined &&
      additional === index &&
      plainValues.has(additional);

    if (
      !uniform &&
      additional !== undefined &&
      additional !== "unknown" &&
      additional !== fallback
    ) {
      return false;
    }

    return object.fields.every(({ name, type: value }) => {
      if (!inChoice || value !== "integer") {
        return value !== "int64";
      }

      const field = known.get(name);

      return (
        field === "integer" ||
        field === "never" ||
        field === "string" ||
        field === "boolean"
      );
    });
  }

  return canUsePatternRule(sibling) ? entry : undefined;
}

function checkedDictionary(
  entry: ObjectExpr | undefined,
  lookup: Lookup,
  integerPrefix?: string
): InputDictionary | undefined {
  if (!entry?.patterns) {
    return entry;
  }

  const fields = entry.fields.map((field) => {
    const integerType = intersectionMembers([field.type], lookup)
      .map(typeProjection)
      .find(integerValues);

    return integerType === undefined ? field : { ...field, type: integerType };
  });

  return {
    ...entry,
    fields,
    ...(integerPrefix !== undefined && { integerPrefix }),
  };
}

function dictionaryIndex(part: ObjectExpr, evaluated: boolean) {
  const { additional, index, patterns } = part;

  if (additional === undefined) {
    return (
      (evaluated || !patterns) && (index === undefined || index === "unknown")
    );
  }

  return (
    !evaluated &&
    (additional === "unknown" ||
      additional === "integer" ||
      plainValues.has(additional))
  );
}

// One dictionary can check the submitted keys for the whole intersection.
// Its additionalProperties still applies to fields declared only by siblings.
function objectDictionary(
  members: TypeExpr[],
  lookup: Lookup,
  evaluated: boolean
): InputDictionary | undefined {
  let entry: ObjectExpr | undefined;

  for (const part of intersectionMembers(members, lookup)) {
    if (
      !isContainer(part) ||
      part.kind !== "object" ||
      part.conditionalNames !== undefined ||
      !dictionaryIndex(part, evaluated)
    ) {
      return undefined;
    }

    if (
      part.fields.some(({ name, type, required }) => {
        if (required && name in Object.prototype) {
          return true;
        }

        return isString(type) ? type === "int64" : type.kind !== "object";
      })
    ) {
      return undefined;
    }

    if (!part.patterns && part.additional === undefined) {
      continue;
    }

    if (
      entry ||
      part.sharedNumbers ||
      part.patterns?.some(({ type }) => !isString(type) || type === "int64") ===
        true
    ) {
      return undefined;
    }

    entry = part;
  }

  return entry && evaluated ? { ...entry, finite: true } : entry;
}

function checkOnlyDictionary(members: TypeExpr[]): InputDictionary | undefined {
  const closed = members.find(closedPattern);

  if (closed) {
    return { ...closed, checkOnly: true };
  }

  const parent = members.find(isContainer);

  if (
    members.length !== 2 ||
    parent?.kind !== "object" ||
    parent.patterns ||
    parent.sharedNumbers
  ) {
    return undefined;
  }

  const conditional = members.some(
    (part) =>
      !isString(part) &&
      part.kind === "checked" &&
      part.constraint.kind === "if"
  );

  if (
    !conditional ||
    parent.index === "unknown" ||
    !scalarFallback(parent.additional)
  ) {
    return undefined;
  }

  // The conditional selects required fields. Only declarations on the
  // parent exempt keys from its additionalProperties check.
  return { ...parent, patterns: [], checkOnly: true };
}

function implicitChoiceDictionary(type: TypeExpr): ObjectExpr | undefined {
  if (isString(type) || type.kind !== "union") {
    return undefined;
  }

  const { members } = type;

  return members.every(
    (arm): arm is ObjectExpr =>
      isContainer(arm) && arm.kind === "object" && implicitIndex(arm)
  )
    ? members[0]
    : undefined;
}

export function inputDictionary(
  expr: TypeExpr,
  lookup: Lookup,
  evaluated: boolean
): InputDictionary | undefined {
  const root = resolveReference(expr, lookup);

  if (isString(root)) {
    return undefined;
  }

  if (root.kind === "intersection") {
    const projected = projectKeyChoices(root.members, lookup, true);

    if (projected === undefined) {
      const dictionary =
        typedDictionary(root.members, lookup) ??
        mixedDictionary(root.members, lookup);

      const entry =
        dictionary ??
        patternCatchall(root.members) ??
        checkedDictionary(patternDictionary(root.members, lookup), lookup) ??
        objectDictionary(root.members, lookup, evaluated);

      if (entry || evaluated) {
        return entry;
      }

      return checkOnlyDictionary(root.members);
    }

    const entry =
      root.members
        .map(choiceParent)
        .find((part) => part?.index !== undefined) ??
      implicitChoiceDictionary(projected.type);

    return checkedDictionary(entry, lookup, projected.integerPrefix);
  }

  // Non-objects match every bare alternative. For objects, a submitted
  // numeric literal can distinguish an integer from a fractional rival.
  if (root.kind === "oneOf") {
    const choice = propertyRule(root, lookup, true);

    return choice && { kind: "object", fields: [], choice };
  }

  if (root.kind === "union") {
    return mixedDictionary([root], lookup);
  }

  const object =
    root.kind === "untyped" ? resolveReference(root.object, lookup) : root;

  if (!isContainer(object) || object.kind !== "object") {
    return undefined;
  }

  if (root.kind === "untyped") {
    const check = integerItems([root.array], lookup);

    if (check !== undefined) {
      return { ...object, integerItems: check };
    }
  }

  return object;
}

function nestedObjectArms(member: TypeExpr, lookup: Lookup) {
  const source = resolveReference(member, lookup);

  if (isString(source) || source.kind !== "anyOf") {
    return member;
  }

  let changed = false;

  function project(arm: TypeExpr, type: TypeExpr) {
    if (!isString(type) && type.kind === "union") {
      const rows = objectChoices(type);

      if (rows.length !== type.members.length) {
        changed = true;

        return union(rows);
      }
    }

    if (!isString(type) && type.kind === "untyped") {
      return type.object;
    }

    return possibleObject(type) ? arm : "never";
  }

  const objects = source.members.map((arm) => {
    const type = typeProjection(resolveReference(arm, lookup));

    if (isString(type) || type.kind !== "intersection") {
      return project(arm, type);
    }

    const parts = type.members.map((part) =>
      project(part, typeProjection(resolveReference(part, lookup)))
    );

    return parts.some((part, index) => part !== type.members[index])
      ? intersect(parts)
      : arm;
  });

  return changed ? { ...source, members: objects } : member;
}

function objectArms(member: TypeExpr, lookup: Lookup) {
  const source = resolveReference(member, lookup);

  if (
    isString(source) ||
    (source.kind !== "union" && source.kind !== "anyOf")
  ) {
    return member;
  }

  const arms = objectChoices({
    kind: "union",
    members: source.members.map((arm) =>
      typeProjection(resolveReference(arm, lookup))
    ),
  });

  if (arms.length === source.members.length) {
    return member;
  }

  return arms.length > 1 ? { ...source, members: arms } : (arms[0] ?? "never");
}

function onlyObjects(type: TypeExpr): boolean {
  if (isString(type)) {
    return false;
  }

  return (
    type.kind === "object" ||
    ((type.kind === "union" || type.kind === "anyOf") &&
      type.members.every(onlyObjects))
  );
}

function objectRow(type: TypeExpr): ObjectExpr | undefined {
  return isContainer(type) && type.kind === "object" ? type : undefined;
}

function requiredObject(
  object: ObjectExpr | undefined,
  open: boolean
): ObjectExpr | undefined {
  if (
    !object ||
    !implicitIndex(object) ||
    !object.fields.some((field) => field.required && !matchesBuiltIn(field))
  ) {
    return undefined;
  }

  return {
    kind: "object",
    fields: object.fields,
    ...(open && { conditionalNames: "dynamic" }),
  };
}

// A closed object sibling rules out every other JSON kind. Its declared
// keys also restrict fresh literals when an alternative is a named model.
function closedDomain(domain: TypeExpr): TypeExpr {
  if (domain === "unknown") {
    return { kind: "object", fields: [] };
  }

  for (const part of objectChoices(domain)) {
    if (isContainer(part) && part.kind === "object") {
      return { kind: "object", fields: part.fields };
    }
  }

  return "never";
}

// A union's array arm can satisfy an all-optional closed sibling. Keep
// iterable objects assignable while excluding the array prototype.
function guardClosedChoice(members: TypeExpr[], boundary?: ObjectExpr) {
  if (!boundary || guardExcludesIterables(boundary)) {
    return members;
  }

  const guard: ObjectExpr = {
    kind: "object",
    fields: [],
    guard: "excludeArrays",
  };

  return [...members, guard];
}

function projectClosedChoices(members: TypeExpr[], lookup: Lookup) {
  const projectedKeys = projectKeyChoices(members, lookup);

  if (projectedKeys !== undefined) {
    return [projectedKeys.type];
  }

  function objectPart(type: TypeExpr) {
    const part =
      !isString(type) && type.kind === "untyped"
        ? resolveReference(type.object, lookup)
        : type;

    return objectRow(part);
  }

  const objectOnly = intersectionMembers(members, lookup).some(
    (part) => isContainer(part) && part.kind === "object"
  );

  const constrained = objectOnly
    ? members.map((member) => nestedObjectArms(member, lookup))
    : members;

  const candidates = objectOnly
    ? constrained.map((member) => objectArms(member, lookup))
    : members;

  let allowed: Set<string> | undefined;
  let boundary: ObjectExpr | undefined;
  let allObjects = true;

  for (const part of intersectionMembers(candidates, lookup)) {
    allObjects &&= onlyObjects(part);
    const choices = objectChoices(part);

    if (choices.length !== 1 || choices[0] === undefined) {
      continue;
    }

    const object = objectPart(choices[0]);

    if (object?.additional === "never" && !object.patterns) {
      if (object === part && object.index === undefined) {
        boundary = object;
      }

      const keys = new Set(object.fields.map((field) => field.name));
      allowed = allowed?.intersection(keys) ?? keys;
    }
  }

  if (!allowed) {
    return constrained;
  }

  const closed =
    allObjects ||
    boundary?.fields.some(
      (field) => field.required && !matchesBuiltIn(field)
    ) === true
      ? boundary
      : undefined;

  const forbidden = (part: TypeExpr) =>
    isContainer(part) &&
    part.kind === "object" &&
    part.fields.some(({ name, required }) => required && !allowed.has(name));

  // Required keys constrain only objects. Keep other JSON types in each conjunct.
  function narrow(part: TypeExpr): TypeExpr {
    const type = typeProjection(part);

    if (isString(type)) {
      return part;
    }

    if (type.kind === "untyped") {
      return intersectionMembers([type.object], lookup).some(forbidden)
        ? { ...type, object: "never" }
        : part;
    }

    if (type.kind === "union") {
      const choices = objectChoices(type);

      return choices.length === 1 && choices.some(forbidden)
        ? union(type.members.filter((item) => item !== choices[0]))
        : part;
    }

    return forbidden(type) ? "never" : part;
  }

  function project(arm: TypeExpr, transform: (part: TypeExpr) => TypeExpr) {
    const parts = intersectionMembers([typeProjection(arm)], lookup).toArray();
    const projected = parts.map(transform);

    return projected.some((part, index) => part !== parts[index])
      ? intersect(projected)
      : arm;
  }

  function withoutIndex(part: TypeExpr): TypeExpr {
    return requiredObject(objectPart(part), false) ?? part;
  }

  function requiredFields(part: TypeExpr): TypeExpr {
    const type = typeProjection(part);

    if (!isString(type) && type.kind === "untyped") {
      const object = project(type.object, withoutIndex);

      return object === type.object ? part : { ...type, object };
    }

    return withoutIndex(part);
  }

  // A closed sibling restricts even fields introduced by an open reference.
  const projectObject = (member: TypeExpr, object: ObjectExpr): TypeExpr => {
    if (forbidden(object)) {
      return "never";
    }

    if (object.fields.every(({ name }) => allowed.has(name))) {
      return member;
    }

    return {
      ...object,
      fields: object.fields.map((field) =>
        allowed.has(field.name) ? field : { ...field, type: "never" }
      ),
    };
  };

  const guarded = guardClosedChoice(candidates, closed ? undefined : boundary);

  return guarded.flatMap<TypeExpr>((member) => {
    const choice = resolveReference(member, lookup);

    if (
      isContainer(choice) &&
      choice.kind === "object" &&
      !choice.sharedFields
    ) {
      const fields = closed && closedDictionaryFields(choice, closed);

      if (fields === undefined) {
        return projectObject(member, choice);
      }

      const restricted: ObjectExpr = { kind: "object", fields };

      return fields.length ? projectObject(restricted, restricted) : [];
    }

    if (
      isString(choice) ||
      (choice.kind !== "oneOf" && choice.kind !== "anyOf")
    ) {
      return member;
    }

    const arms = choice.members.map((arm) => project(arm, narrow));

    // A bare required keyword contributes field presence. Remove its implicit
    // index for interfaces only when exclusive alternatives cannot overlap.
    const overlap =
      choice.kind === "oneOf" &&
      arms.filter((arm, index) => arm === choice.members[index]).length > 1;

    const narrowed = arms.map((arm, index): TypeExpr => {
      if (arm !== choice.members[index]) {
        return objectOnly ? "never" : arm;
      }

      return overlap ? arm : project(arm, requiredFields);
    });

    if (objectOnly && choice.kind === "oneOf" && choice.domains) {
      const domains = choice.domains.map(closedDomain);

      return { ...choice, members: narrowed, domains };
    }

    return narrowed.some((arm, index) => arm !== choice.members[index])
      ? { ...choice, members: narrowed }
      : member;
  });
}

function checksObjectsOnly(member: TypeExpr) {
  if (
    isString(member) ||
    member.kind !== "checked" ||
    member.type !== "unknown"
  ) {
    return false;
  }

  const { constraint } = member;

  if (constraint.kind === "if") {
    return [constraint.consequent, constraint.alternative].every(
      (branch = "unknown") =>
        branch === "unknown" || untypedObject(branch) !== undefined
    );
  }

  return (
    constraint.kind === "propertyNames" ||
    constraint.kind === "dependentRequired" ||
    constraint.kind === "dependent"
  );
}

function untypedIntersectionObject(
  members: TypeExpr[],
  lookup: Lookup
): TypeExpr | undefined {
  const objects: TypeExpr[] = [];
  const checks: TypeExpr[] = [];

  for (const member of intersectionMembers(members, lookup)) {
    if (checksObjectsOnly(member)) {
      checks.push(typeProjection(member));
      continue;
    }

    const object = untypedObject(member);

    if (object === undefined || object === "never") {
      return undefined;
    }

    objects.push(object);
  }

  return objects.length ? intersect([...objects, ...checks]) : undefined;
}

function untypedObjectChoices(
  choice: Extract<TypeExpr, { kind: "oneOf" }>,
  lookup: Lookup
): TypeExpr | undefined {
  if (choice.members.length < 2) {
    return undefined;
  }

  const objects: TypeExpr[] = [];
  const constraints = (id: string) => lookup(id, "constraints");

  for (const member of choice.members) {
    const source = resolveReference(member, constraints);
    let object = untypedObject(source);

    if (!isString(source) && source.kind === "intersection") {
      object = untypedIntersectionObject(source.members, constraints);
    } else if (object !== undefined && source !== member) {
      object = untypedObject(resolveReference(member, lookup));
    }

    if (object === undefined || object === "never") {
      return undefined;
    }

    objects.push(object);
  }

  const rows = objects.map((row) => objectRow(resolveReference(row, lookup)));

  const guarded = choice.domains?.map(objectRow).find((domain, index) => {
    const row = rows[index];

    return (
      row !== undefined &&
      row.index === undefined &&
      (domain?.fields.length ?? 0) > 0
    );
  });

  const members = guarded
    ? objects.map(
        (arm, index) =>
          requiredObject(rows[index], guarded.conditionalNames === "dynamic") ??
          arm
      )
    : objects;

  const possible = projectedAlternatives({ ...choice, members });

  return projectPresence(choice, lookup)?.type ?? union(possible);
}

type Untyped = Extract<TypeExpr, { kind: "untyped" }>;

function untypedChoice(
  members: TypeExpr[],
  lookup: Lookup
): Untyped | undefined {
  const arms: Untyped[] = [];

  for (const member of members) {
    const parts: TypeExpr[] = [];
    const objects: TypeExpr[] = [];

    for (const part of intersectionMembers([member], lookup)) {
      if (checkedArrayBounds(part)) {
        return undefined;
      }

      if (checksObjectsOnly(part)) {
        objects.push(objectCases(part));
      } else {
        parts.push(typeProjection(part));
      }
    }

    const type = intersect(parts);

    if (isString(type) || type.kind !== "untyped") {
      return undefined;
    }

    arms.push({ ...type, object: intersect([type.object, ...objects]) });
  }

  function alternativesOf(kind: keyof Omit<Untyped, "kind">) {
    return union([...new Set(arms.map((arm) => arm[kind]))]);
  }

  return {
    kind: "untyped",
    text: alternativesOf("text"),
    number: alternativesOf("number"),
    array: alternativesOf("array"),
    object: alternativesOf("object"),
  };
}

function plainLiteralField({ name, type, trigger }: Field) {
  if (trigger || arrayProperty(name) || Object.hasOwn(Object.prototype, name)) {
    return false;
  }

  return (
    !isString(type) &&
    type.kind === "literal" &&
    type.int64 === undefined &&
    isScalarArm(type)
  );
}

function literalFields(objects: TypeExpr[], lookup: Lookup) {
  return intersectionMembers(objects, lookup)
    .filter(isContainer)
    .flatMap((part) =>
      part.kind === "object" ? objectProjection(part).fields : []
    )
    .filter(plainLiteralField);
}

function isUnion(part: TypeExpr) {
  return !isString(part) && part.kind === "union";
}

// With exact optional properties, { x: unknown } & { x?: 1 } reads as
// 1 | undefined. A branch requiring the key also requires the sibling literal.
function requiredLiterals(members: TypeExpr[], lookup: Lookup) {
  if (!members.some(isUnion)) {
    return members;
  }

  const objects = members.flatMap((part) =>
    !isString(part) && part.kind === "untyped" ? [part.object] : []
  );

  const fields = literalFields(objects, lookup);

  const literals = new Map(fields.map(({ name, type }) => [name, type]));

  function requireField(field: Field) {
    const type =
      field.required && field.type === "unknown" && !field.trigger
        ? literals.get(field.name)
        : undefined;

    return type === undefined ? field : { ...field, type };
  }

  function narrow(type: TypeExpr): TypeExpr {
    if (isString(type)) {
      return type;
    }

    if (type.kind === "union" || type.kind === "intersection") {
      return { ...type, members: type.members.map(narrow) };
    }

    if (type.kind === "untyped") {
      return { ...type, object: narrow(type.object) };
    }

    return type.kind === "object"
      ? { ...type, fields: type.fields.map(requireField) }
      : type;
  }

  return literals.size
    ? members.map((part) => (isUnion(part) ? narrow(part) : part))
    : members;
}

function conditionalWinner(
  choice: TypeExpr,
  lookup: Lookup
): TypeExpr | undefined {
  if (isString(choice) || choice.kind !== "oneOf" || !choice.domains) {
    return undefined;
  }

  const [first, second] = choice.domains
    .entries()
    .filter(([, domain]) => domain !== "never");

  if (!first || second) {
    return undefined;
  }

  const [index, domain] = first;
  const member = choice.members[index];

  if (member === undefined || isString(domain) || domain.kind !== "object") {
    return undefined;
  }

  const missing = new Set(
    domain.fields.flatMap((field) =>
      field.type === "never" ? [field.name] : []
    )
  );

  if (!missing.size) {
    return undefined;
  }

  const members = intersectionMembers([member], (id) =>
    lookup(id, "constraints")
  ).toArray();

  const conditional = members.some(
    (part) =>
      !isString(part) &&
      part.kind === "checked" &&
      part.constraint.kind === "if" &&
      checksObjectsOnly(part)
  );

  if (!conditional) {
    return undefined;
  }

  return intersect([objectCases(intersect(members), missing), domain]);
}

function sharedNonObjects(
  members: TypeExpr[],
  lookup: Lookup
): TypeExpr | undefined {
  const groups: Untyped[] = [];
  const objects: TypeExpr[] = [];

  const { parts, limit, requirements } = arrayRequirements(
    intersectionMembers(members, lookup).toArray(),
    lookup
  );

  if (requirements) {
    return undefined;
  }

  // Keep conditional unions outside the object intersection. Moving them
  // inside makes TypeScript reject equivalent recursive tuples.
  const factors = Map.groupBy(
    parts.map(typeProjection).filter((part) => part !== "unknown"),
    isUnion
  );

  const terms = factors.get(false) ?? [];

  if (terms.length < (limit === "unknown" ? 2 : 1)) {
    return undefined;
  }

  for (const part of terms) {
    if (isString(part)) {
      return undefined;
    }

    if (part.kind === "oneOf") {
      const object = untypedObjectChoices(part, lookup);

      if (object === undefined) {
        return undefined;
      }

      objects.push(conditionalWinner(part, lookup) ?? object);
      continue;
    }

    const group =
      part.kind === "anyOf" ? untypedChoice(part.members, lookup) : part;

    if (group?.kind !== "untyped") {
      return undefined;
    }

    groups.push(group);
  }

  const checks = factors.get(true) ?? [];

  if (objects.length) {
    return intersect([
      ...checks,
      ...objects,
      ...groups.map((part) => part.object),
    ]);
  }

  const type = intersect(groups);

  return intersect([
    ...checks,
    limit === "unknown" ? type : applyArrayLimit(type, limit, lookup),
  ]);
}

function exclusiveChoice(
  choice: Extract<TypeExpr, { kind: "oneOf" }>,
  lookup: Lookup
) {
  return (
    conditionalWinner(choice, lookup) ??
    untypedObjectChoices(choice, lookup) ??
    projectPresence(choice, lookup)?.type ??
    union(projectedAlternatives(choice))
  );
}

function isChoice(member: TypeExpr) {
  return (
    !isString(member) && (member.kind === "oneOf" || member.kind === "anyOf")
  );
}

function projectContainers(objects: TypeExpr[], lookup: Lookup): TypeExpr[] {
  const restricted = objects.map(
    (member) => conditionalWinner(member, lookup) ?? member
  );

  const members = projectArrayChoices(restricted, lookup);
  const { parts, limit, rest, groups } = containerConstraints(members, lookup);

  if (!groups.length && limit === "unknown") {
    return members;
  }

  if (limit !== "unknown" && rest.every(isChoice)) {
    if (!parts.length) {
      return [arrayOrOther(limit)];
    }

    return parts.map((part) => {
      const value =
        !isString(part) && part.kind === "oneOf"
          ? exclusiveChoice(part, lookup)
          : part;

      return applyArrayLimit(value, limit, lookup);
    });
  }

  const constraints = {
    array: constrainArray(intersect(groups.map((group) => group.array)), limit),
    object: intersect(groups.map((group) => group.object)),
    scalar: intersect(groups.map((group) => group.scalar ?? "unknown")),
  };

  // Intersect only matching JSON types. TypeScript keeps spurious intersections
  // such as an open dictionary with an array when it distributes both unions.
  for (const member of rest) {
    const type = resolveReference(member, lookup);

    if (type !== member && !isString(type) && type.kind === "array") {
      return [intersect([...rest, constraints.array])];
    }

    const choices =
      !isString(member) && member.kind === "union"
        ? member.members.map(typeProjection)
        : [member];

    const canProjectContainers =
      choices.some(isContainer) &&
      choices.every((choice) => isContainer(choice) || isScalarArm(choice));

    if (!canProjectContainers) {
      continue;
    }

    const projected = choices.map((choice) => {
      if (!isContainer(choice)) {
        return intersect([choice, constraints.scalar]);
      }

      const constraint = constraints[choice.kind];

      if (choice.kind === "object") {
        const object =
          choices.length > 1 ? projectedObject(choice, constraint) : choice;

        return intersect([constraint, object]);
      }

      // Intersecting a typed array with unknown[] adds an unrestricted push overload.
      if (
        constraint !== "unknown" &&
        choice.item === "unknown" &&
        tupleLength(choice) === 0
      ) {
        return constraint;
      }

      return intersect([constraint, choice]);
    });

    const result = [
      ...rest.filter((part) => part !== member),
      union(projected),
    ];

    return !isString(member) && member.kind === "object"
      ? result.map((part) => objectCases(part))
      : [intersect(result)];
  }

  return members;
}

function arrayIntersection(
  members: TypeExpr[],
  emit: (member: TypeExpr) => ts.TypeNode,
  { lookup, expanding }: Projection
): ts.TypeNode | undefined {
  const arrays: ArrayTypeExpr[] = [];
  let min = 0;
  let max = Infinity;
  let slots = 0;

  for (const type of intersectionMembers(members, lookup)) {
    if (isString(type)) {
      return undefined;
    }

    if (type.kind === "array" && !expanding.has(type)) {
      arrays.push(type);
      slots = Math.max(slots, type.prefix.length);
    } else if (type.kind !== "checked" || typeProjection(type) !== "unknown") {
      return undefined;
    }

    const bounds = type.kind === "checked" ? checkedArrayBounds(type) : type;

    if (bounds?.kind === "array") {
      min = Math.max(min, bounds.min);
      max = Math.min(max, bounds.max ?? Infinity);
    }
  }

  if (!arrays.length) {
    return undefined;
  }

  if (min > max) {
    return emit("never");
  }

  const prefix = Array.from({ length: Math.min(slots, max) }, (_, index) =>
    intersect(arrays.map((array) => array.prefix[index] ?? array.item))
  );

  for (const array of arrays) {
    expanding.add(array);
  }

  const result = emit({
    kind: "array",
    min,
    ...(max !== Infinity && { max }),
    prefix,
    item: intersect(arrays.map((array) => array.item)),
  });

  for (const array of arrays) {
    expanding.delete(array);
  }

  return result;
}

function intersectArrayLengths(
  members: TypeExpr[],
  lookup: Lookup
): TypeExpr | undefined {
  const terms: TypeExpr[] = [];
  const groups: ArrayBounds[][] = [];
  const starts = new Set([0, Infinity]);

  for (const member of intersectionMembers(members, lookup)) {
    const part = typeProjection(member);

    if (!isString(part) && part.kind === "union") {
      const ranges = part.members.map(checkedArrayBounds);

      if (ranges.every((range) => range !== undefined)) {
        groups.push(ranges);

        for (const { min, max } of ranges) {
          starts.add(min).add((max ?? Infinity) + 1);
        }

        continue;
      }
    }

    terms.push(member);
  }

  if (!groups.length) {
    return undefined;
  }

  const limits = arrayLengthChoices(starts, (length) =>
    groups.some((ranges) =>
      ranges.every(({ min, max }) => length < min || length > (max ?? Infinity))
    )
  );

  if (!limits) {
    return undefined;
  }

  return limits.length
    ? union(limits.map((limit) => intersect([...terms, limit])))
    : intersect([...terms, arrayOrOther("never")]);
}

function nullableObject(type: TypeExpr): ObjectExpr | undefined {
  if (
    isString(type) ||
    !("members" in type) ||
    type.kind === "intersection" ||
    type.members.length !== 2
  ) {
    return undefined;
  }

  const object = type.members.find(isContainer);

  return object?.kind === "object" &&
    type.members.some(
      (member) =>
        !isString(member) && member.kind === "literal" && member.value === null
    )
    ? object
    : undefined;
}

// Intersect the object choices separately. A null must match every factor,
// including exactly one original arm of each oneOf.
function nullableChoices(
  members: TypeExpr[],
  lookup: Lookup
): TypeExpr | undefined {
  const constraints = (id: string) => lookup(id, "constraints");
  const objects: TypeExpr[] = [];
  let acceptsNull = true;
  let changed = false;

  function objectArm(arm: TypeExpr) {
    const source = resolveReference(arm, constraints);
    const object = nullableObject(source);

    if (object) {
      return { object, nullable: true };
    }

    return isContainer(source) && source.kind === "object"
      ? { object: arm, nullable: false }
      : undefined;
  }

  for (const member of members) {
    const part = resolveReference(member, constraints);

    const choice =
      !isString(part) && (part.kind === "anyOf" || part.kind === "oneOf")
        ? part
        : undefined;

    const arms: TypeExpr[] = [];
    let matches = 0;

    for (const arm of choice?.members ?? [member]) {
      const projected = objectArm(arm);

      if (!projected) {
        return undefined;
      }

      matches += Number(projected.nullable);
      arms.push(projected.object);
    }

    acceptsNull &&= choice?.kind === "oneOf" ? matches === 1 : matches > 0;

    if (!matches) {
      objects.push(member);
    } else if (choice) {
      objects.push({ ...choice, members: arms });
      changed = true;
    } else {
      objects.push(...arms);
    }
  }

  if (!changed) {
    return undefined;
  }

  const object = intersect(objects);

  return acceptsNull ? union([object, literal(null)]) : object;
}

function excludesArrays(object: ObjectExpr) {
  return (
    guardExcludesIterables(object) ||
    object.index !== undefined ||
    object.fields.some(
      ({ required, name, type }) =>
        required && !arrayProperty(name) && isScalarArm(typeProjection(type))
    )
  );
}

// A bare object disables TypeScript's overlap check on optional fields.
// An implicit string index rejects interfaces that declare those fields.
function optionalObjectIntersection(
  members: TypeExpr[],
  lookup: Lookup
): TypeExpr[] | undefined {
  const open: ObjectExpr[] = [];
  let closed: { member: TypeExpr; object: ObjectExpr } | undefined;

  for (const member of members) {
    const part = resolveReference(member, lookup);

    if (unrestrictedObject(part)) {
      continue;
    }

    if (!isContainer(part) || part.kind !== "object") {
      return undefined;
    }

    if (
      part.index !== undefined ||
      part.conditionalNames !== undefined ||
      part.fields.some((field) => field.required)
    ) {
      return undefined;
    }

    if (part.additional === "never") {
      if (closed) {
        return undefined;
      }

      closed = { member, object: part };
    } else if (part.fields.length) {
      open.push({ ...part, guard: "excludeIterables" });
    }
  }

  if (!closed) {
    return undefined;
  }

  if (open.length) {
    const allowed = new Set(closed.object.fields.map(({ name }) => name));

    if (
      open.some(({ fields }) => fields.some(({ name }) => !allowed.has(name)))
    ) {
      return undefined;
    }
  } else if (!guardExcludesIterables(closed.object)) {
    open.push({ kind: "object", fields: [], guard: "excludeIterables" });
  }

  return [closed.member, ...open];
}

function acceptsScalars(part: TypeExpr) {
  return !isString(part) && part.kind === "untyped"
    ? part.number === "number" && part.text === "string"
    : checksObjectsOnly(part);
}

function projectLiteralPatterns(
  members: TypeExpr[],
  lookup: Lookup
): TypeExpr | undefined {
  const objects = members.flatMap((member) => {
    const bounded =
      !isString(member) &&
      member.kind === "untyped" &&
      isArrayLimit(member.array);

    return (
      untypedObject(bounded ? { ...member, array: "unknown" } : member) ?? []
    );
  });

  const keys = new Set(literalFields(objects, lookup).map(({ name }) => name));

  if (!keys.size) {
    return undefined;
  }

  function keep({ name, type, required, trigger, docs = "" }: Field) {
    if (required || trigger || docs !== "" || !keys.has(name)) {
      return true;
    }

    return !intersectionMembers([type], lookup).every(acceptsScalars);
  }

  const local = new Map<TypeExpr, TypeExpr>();

  const parts = members.map((member) => {
    const type = resolveReference(member, lookup);

    if (type === member || isString(type) || type.kind !== "untyped") {
      return member;
    }

    const cached = local.get(type);

    if (cached !== undefined) {
      return cached;
    }

    const object = resolveReference(type.object, lookup);

    if (!isContainer(object) || object.kind !== "object") {
      return member;
    }

    if (!object.patterns || object.index !== "unknown" || object.sharedFields) {
      return member;
    }

    const emittedFields = object.fields.filter(keep);

    if (emittedFields.length === object.fields.length) {
      return member;
    }

    const copy: ObjectExpr = { ...object, emittedFields };

    const result = { ...type, object: copy };
    local.set(type, result);

    return result;
  });

  return local.size ? intersect(parts) : undefined;
}

// Dictionaries project the same sibling keys for indexed reads. Emit each
// constraint once, but keep the full fields for guards and index signatures.
function distinctDictionaryFields(members: TypeExpr[]) {
  const binding = typeKeys("binding");
  const seen = new Set<string>();

  return members.map((member) => {
    if (isString(member) || member.kind !== "object" || member.sharedFields) {
      return member;
    }

    const object = objectProjection(member);

    // patternBranches suppresses nested pattern signatures under complex indexes.
    const unrefined = object.index !== undefined && !isString(object.index);

    const emittedFields = object.fields.filter((field) => {
      if (object.index === undefined && !field.fromIndex) {
        return true;
      }

      const id = JSON.stringify([
        field.name,
        field.required,
        binding(field.type),
        field.docs ?? "",
        field.trigger,
        unrefined,
      ]);

      if (seen.has(id)) {
        return false;
      }

      seen.add(id);

      return true;
    });

    return emittedFields.length === object.fields.length
      ? member
      : { ...object, emittedFields };
  });
}

// Intersecting a union with a redundant string index makes TypeScript
// check inherited methods even on arms that allow any own key.
function indexedPatternChoice(
  members: TypeExpr[],
  lookup: Lookup
): TypeExpr | undefined {
  if (members.length !== 2) {
    return undefined;
  }

  const row = objectRow(members.find(implicitDictionary) ?? "unknown");

  if (
    !row ||
    row.guard ||
    row.projection ||
    row.conditionalNames !== undefined
  ) {
    return undefined;
  }

  const choice = members.find((member) => member !== row) ?? "unknown";
  const type = resolveReference(choice, lookup);

  if (isString(type) || (type.kind !== "anyOf" && type.kind !== "union")) {
    return undefined;
  }

  const indexed = type.members.every((arm) => {
    const object = objectRow(resolveReference(arm, lookup));
    const projected = object && objectProjection(object);

    return (
      projected?.index === "unknown" &&
      projected.patterns !== undefined &&
      projected.guard === undefined &&
      projected.conditionalNames === undefined
    );
  });

  return indexed ? choice : undefined;
}

function ownObjectMethods(value: ts.TypeNode) {
  const keys = f.createTypeOperatorNode(
    ts.SyntaxKind.KeyOfKeyword,
    f.createTypeReferenceNode("Object")
  );

  const methods = f.createTypeReferenceNode("Record", [keys, value]);

  return f.createIntersectionTypeNode([
    objectTypeNode([]),
    f.createTypeReferenceNode("Partial", [methods]),
  ]);
}

// A conditional union makes a fresh literal check Object's inherited
// methods before the string index. Offer the own JSON values separately
// so spreading the parent does not copy method signatures into its index.
function conditionalMethods(
  members: TypeExpr[],
  emit: (member: TypeExpr) => ts.TypeNode
) {
  if (members.length !== 2 || !members.some(isUnion)) {
    return [];
  }

  const parent = members.find(isContainer);

  if (parent?.kind !== "object" || parent.patterns || parent.sharedNumbers) {
    return [];
  }

  const { additional, fields } = parent;

  if (
    additional === undefined ||
    !scalarFallback(additional) ||
    fields.some(({ name }) => objectMethods.has(name))
  ) {
    return [];
  }

  return [
    f.createUnionTypeNode([
      objectTypeNode([]),
      ownObjectMethods(emit(additional)),
    ]),
  ];
}

type Emission = Generator<Emission, ts.TypeNode, ts.TypeNode>;

type Emit = (expr: TypeExpr) => Emission;

function typeNode(root: Emission) {
  let current = root;
  const parents: Emission[] = [];
  let step = current.next();

  for (;;) {
    if (step.done === true) {
      const parent = parents.pop();

      if (!parent) {
        return step.value;
      }

      current = parent;
      step = current.next(step.value);
    } else {
      parents.push(current);
      current = step.value;
      step = current.next();
    }
  }
}

function* intersectionType(
  expr: TypeExpr,
  child: Emit,
  context: Projection
): Emission {
  const type = projectedIntersection(expr);

  if (isString(type) || type.kind !== "intersection") {
    return yield child(type);
  }

  const emit = (member: TypeExpr) => typeNode(child(member));

  const first = type.members.find(
    (part) =>
      !isString(part) &&
      (part.kind === "ref" ||
        (part.kind === "object" && !implicitDictionary(part)))
  );

  if (first !== undefined) {
    const target = resolveReference(first, context.lookup);

    const object =
      !isString(target) && target.kind === "object"
        ? target
        : nullableObject(target);

    const guarded = object !== undefined && excludesArrays(object);
    const closed = object === target && object.additional === "never";

    if (
      !isString(target) &&
      type.members.every(
        (member) =>
          resolveReference(member, context.lookup) === target ||
          (guarded &&
            implicitDictionary(
              nullableObject(member) ?? (closed ? member : "unknown")
            ))
      )
    ) {
      return emit(first);
    }
  }

  if (
    type.members.includes("Blob") &&
    intersectionMembers(type.members, context.lookup).every(
      (member) => member === "Blob" || typeProjection(member) === "unknown"
    )
  ) {
    return emit("Blob");
  }

  const tuple = arrayIntersection(type.members, emit, context);

  if (tuple) {
    return tuple;
  }

  const lengths = intersectArrayLengths(type.members, context.lookup);

  if (lengths !== undefined) {
    return emit(lengths);
  }

  const nullable = nullableChoices(type.members, context.lookup);

  if (nullable !== undefined) {
    return emit(nullable);
  }

  const narrowed = projectClosedChoices(
    type.members.map(literalPropertyChoice),
    context.lookup
  );

  const combined =
    projectLiteralPatterns(narrowed, context.lookup) ??
    sharedNonObjects(narrowed, context.lookup);

  if (combined !== undefined) {
    return emit(combined);
  }

  const members = projectContainers(
    requiredLiterals(narrowed, context.lookup),
    context.lookup
  );

  const choice = indexedPatternChoice(members, context.lookup);

  if (choice !== undefined) {
    return emit(choice);
  }

  const objects = optionalObjectIntersection(members, context.lookup);

  return f.createIntersectionTypeNode([
    ...distinctDictionaryFields(objects ?? members).map(emit),
    ...conditionalMethods(members, emit),
  ]);
}

// An empty type literal also accepts primitives. An index signature excludes interfaces.
const objectTypeNode = (fields: ts.TypeElement[]) =>
  fields.length
    ? f.createTypeLiteralNode(fields)
    : f.createKeywordTypeNode(ts.SyntaxKind.ObjectKeyword);

// Object.prototype has the Object constructor. An explicit JSON value cannot
// supply that function, even when the schema forbids an own __proto__ field.
function prototypeType() {
  return f.createTypeLiteralNode([
    f.createPropertySignature(
      [f.createModifier(ts.SyntaxKind.ReadonlyKeyword)],
      key("constructor"),
      undefined,
      f.createTypeQueryNode(f.createIdentifier("Object"))
    ),
  ]);
}

// A missing property can still read through Object.prototype. TypeScript
// includes its methods when checking assignments from ordinary objects.
function fieldType(
  { name, required, type, trigger }: Field,
  emit: (expr: TypeExpr) => ts.TypeNode
) {
  if (trigger) {
    return f.createTypeReferenceNode("JsonTriggerValue");
  }

  const declared = emit(type);

  // The legacy accessor and getter/setter helpers are absent from keyof Object.
  const proto = name === "__proto__";

  const method = /^__(?:define|lookup)(?:Getter|Setter)__$/u.test(name)
    ? "constructor"
    : name;

  if (required || !(proto || objectMethods.has(method))) {
    return declared;
  }

  const inherited = proto
    ? prototypeType()
    : f.createIndexedAccessTypeNode(
        f.createTypeReferenceNode("Object"),
        literalType(method)
      );

  if (type === "never") {
    return inherited;
  }

  // Inferring a recursive method while checking an unrelated array arm
  // can re-enter the same mapped property before its type is available.
  const value = ts.isTypeReferenceNode(declared)
    ? f.createTypeReferenceNode(
        f.createQualifiedName(
          f.createIdentifier("globalThis"),
          f.createIdentifier("NoInfer")
        ),
        [declared]
      )
    : declared;

  return f.createUnionTypeNode([value, inherited]);
}

function patternIndex(match: NonNullable<ReturnType<typeof patternIndexKey>>) {
  const { name, prefix, suffix } = match;
  const string = f.createKeywordTypeNode(ts.SyntaxKind.StringKeyword);
  const spans = [];

  if (prefix && suffix) {
    const middle = f.createTemplateMiddle(name, "", ts.TokenFlags.None);
    spans.push(f.createTemplateLiteralTypeSpan(string, middle));
  }

  const tail = f.createTemplateTail(prefix ? "" : name, "", ts.TokenFlags.None);
  spans.push(f.createTemplateLiteralTypeSpan(string, tail));

  return f.createTemplateLiteralTypeNode(
    f.createTemplateHead(suffix ? "" : name, "", ts.TokenFlags.None),
    spans
  );
}

export interface PatternEnum {
  members: Enumeration["members"];
  identifier: string;
  native?: Set<string | number>;
  numeric: boolean;
  bigint: boolean;
}

type PatternScalar =
  | Exclude<Extract<TypeExpr, string>, "Blob">
  | PatternEnum
  | {
      literal: string | number | boolean | null;
      int64: LiteralInt64 | undefined;
    };

function patternScalars(
  expr: TypeExpr,
  context: Projection
): { values: PatternScalar[]; exclusive: boolean } | undefined {
  const resolve = (part: TypeExpr) =>
    resolveReference(typeProjection(part), context.lookup);

  const type = resolve(expr);

  const choice =
    !isString(type) && "members" in type && type.kind !== "intersection";

  const values: PatternScalar[] = [];

  for (const part of choice ? type.members : [type]) {
    const value = resolve(part);

    if (isString(value) && value !== "Blob") {
      values.push(value);
    } else if (!isString(value) && value.kind === "ref") {
      const name = context.names.get(value.id);
      const binding = name === undefined ? undefined : context.enums.get(name);

      if (!binding) {
        return undefined;
      }

      values.push(binding);
    } else if (
      !isString(value) &&
      value.kind === "literal" &&
      !Array.isArray(value.value) &&
      !isRecord(value.value)
    ) {
      values.push({ literal: value.value, int64: value.int64 });
    } else {
      return undefined;
    }
  }

  return { values, exclusive: choice && type.kind === "oneOf" };
}

export interface StringOverlap {
  name: string;
  duplicate: string | string[];
}

function stringPrefix(
  type: Extract<TypeExpr, { kind: "checked" }>
): string | undefined {
  if (
    type.constraint.kind !== "string" ||
    (type.type !== "string" && type.type !== "unknown")
  ) {
    return undefined;
  }

  const [rule, other] = type.constraint.rules;

  const match =
    rule?.kind === "regex" && !other ? patternKey(rule.value) : undefined;

  return match?.prefix === true && !match.suffix ? match.name : undefined;
}

function stringArm(
  member: TypeExpr,
  name: string,
  context: Projection
): string | string[] | undefined {
  const arm = presenceBranch(member, context.lookup, "pattern")?.object;

  if (
    !arm ||
    arm.projection ||
    arm.fields.some((field) => field.required || field.trigger === true)
  ) {
    return undefined;
  }

  const field = arm.fields.find((item) => item.name === name);

  const type = resolveReference(field?.type ?? "unknown", (id) =>
    context.lookup(id, "constraints")
  );

  if (isString(type)) {
    return type === "string" || type === "unknown" ? "" : undefined;
  }

  if (type.kind === "checked") {
    return stringPrefix(type);
  }

  if (type.kind === "literal" && isString(type.value)) {
    return [type.value];
  }

  if (type.kind === "ref") {
    const id = context.names.get(type.id);
    const enumeration = id === undefined ? undefined : context.enums.get(id);

    return enumeration?.members.flatMap(({ value }) =>
      isString(value) ? [value] : []
    );
  }

  return undefined;
}

function exclusiveName(bound: ClosedBound): string | undefined {
  if (isString(bound) || !("exclusive" in bound) || isString(bound.exclusive)) {
    return undefined;
  }

  return bound.exclusive.length === 1 ? bound.exclusive[0] : undefined;
}

// Both optional arms accept the empty object. With only one possible name,
// a winner must supply it, and a string accepted by both cannot win.
function inputStringOverlap(
  expr: TypeExpr,
  bound: ClosedBound,
  context: Projection
): StringOverlap | undefined {
  const name = exclusiveName(bound);

  if (name === undefined || Object.hasOwn(Object.prototype, name)) {
    return undefined;
  }

  const parts = intersectionMembers([expr], (id) =>
    context.lookup(id, "constraints")
  ).toArray();

  const parent = parts.find(
    (part): part is ObjectExpr => !isString(part) && part.kind === "object"
  );

  const choice = parts.find(
    (part): part is Extract<TypeExpr, { kind: "oneOf" }> =>
      !isString(part) && part.kind === "oneOf"
  );

  if (
    parts.length !== 2 ||
    parent?.additional !== "never" ||
    !choice?.domains ||
    choice.members.length !== 2
  ) {
    return undefined;
  }

  const field = objectProjection(parent).fields.find(
    (item) => item.name === name
  );

  if (!field || resolveReference(field.type, context.lookup) !== "string") {
    return undefined;
  }

  const arms = choice.members.map((arm) => stringArm(arm, name, context));
  const [left, right] = arms;

  if (isString(left) && isString(right)) {
    const [longer, shorter] =
      left.length > right.length ? [left, right] : [right, left];

    return longer && longer.startsWith(shorter)
      ? { name, duplicate: longer }
      : undefined;
  }

  const prefix = arms.find(isString);

  if (!isString(prefix)) {
    return undefined;
  }

  const values = arms.find((arm): arm is string[] => Array.isArray(arm));
  const duplicate = values?.filter((value) => value.startsWith(prefix)) ?? [];

  return duplicate.length ? { name, duplicate } : undefined;
}

function permitsBigint(value: PatternScalar) {
  if (isString(value)) {
    return value === "unknown" || value === "int64";
  }

  return "literal" in value ? value.int64 !== undefined : value.bigint;
}

function permitsNumber(value: PatternScalar) {
  if (isString(value)) {
    return value === "number" || value === "integer";
  }

  return "literal" in value
    ? isNumber(value.literal) && value.int64 !== true
    : value.numeric;
}

interface NativePattern {
  name: string;
  members: Set<string | number>;
  key: string | RegExp;
  numeric: boolean;
}

function nativePatterns(
  values: PatternScalar[],
  selector: string | RegExp
): NativePattern[] {
  return values.flatMap((value) =>
    !isString(value) && "identifier" in value && value.native
      ? [
          {
            name: value.identifier,
            members: value.native,
            key: selector,
            numeric: value.numeric,
          },
        ]
      : []
  );
}

function fieldEnums(fields: Field[], context: Projection) {
  return fields.flatMap(({ name, type }) => {
    if (isString(type) || type.kind !== "intersection") {
      return [];
    }

    return type.members.flatMap((part) =>
      nativePatterns(patternScalars(part, context)?.values ?? [], name)
    );
  });
}

function enumText(name: string) {
  const span = f.createTemplateLiteralTypeSpan(
    f.createTypeReferenceNode(name),
    f.createTemplateTail("", "", ts.TokenFlags.None)
  );

  return f.createTemplateLiteralTypeNode(
    f.createTemplateHead("", "", ts.TokenFlags.None),
    [span]
  );
}

// Distinct native enums intersect to never. Admit the other enum's matching
// members, or the structural values already exposed by a declared field.
function sharedEnumMembers(
  current: NativePattern,
  other: NativePattern,
  emit: (expr: TypeExpr) => ts.TypeNode,
  seen: Set<string>
) {
  const target = other.key;
  const declared = isString(target);
  const id = `${declared}:${other.name}`;

  if (current.name === other.name || isString(current.key) || seen.has(id)) {
    return [];
  }

  const matches = declared
    ? current.key.test(target)
    : canOverlap(current.key, target);

  if (!matches) {
    return [];
  }

  seen.add(id);

  if (current.members.isDisjointFrom(other.members)) {
    return [];
  }

  const name = f.createTypeReferenceNode(other.name);

  if (!current.numeric && !other.numeric) {
    return [
      f.createTypeReferenceNode("Extract", [
        declared ? enumText(other.name) : name,
        enumText(current.name),
      ]),
    ];
  }

  const common = current.members.intersection(other.members);

  const values = f.createUnionTypeNode(
    [...common].map((value) => emit({ kind: "literal", value }))
  );

  return [
    declared ? values : f.createTypeReferenceNode("Extract", [name, values]),
  ];
}

// A recursive pattern can require fields without constraining scalars or
// arrays. Referencing the entire model would require nested interfaces to
// have a string index and make the checker compare recursive intersections.
function patternRequirements(type: TypeExpr, lookup: Lookup) {
  if (isString(type) || type.kind !== "ref") {
    return [];
  }

  const target = untypedIntersectionObject([type], lookup);

  if (target === undefined) {
    return [];
  }

  const names = new Set<string>();

  for (const part of intersectionMembers([target], lookup)) {
    if (!isContainer(part) || part.kind !== "object") {
      continue;
    }

    for (const field of part.fields) {
      if (field.required && !Object.hasOwn(Object.prototype, field.name)) {
        names.add(field.name);
      }
    }
  }

  return [...names];
}

function patternPrimitives(
  emit: (expr: TypeExpr) => ts.TypeNode,
  part?: Untyped
) {
  // Optional fields may include undefined. A neighbouring schema may
  // represent a number as bigint even if this pattern uses number.
  return [
    f.createKeywordTypeNode(ts.SyntaxKind.UndefinedKeyword),
    emit(literal(null)),
    emit("boolean"),
    ...(part?.text === "never" ? [] : [emit("string")]),
    ...(part?.number === "never" ? [] : [emit("number"), emit("int64")]),
  ];
}

function requiredPatternValue(
  names: string[],
  overlap: boolean,
  emit: (expr: TypeExpr) => ts.TypeNode
): ts.TypeNode {
  const fields = names.map((name) =>
    f.createPropertySignature(undefined, key(name), undefined, emit("unknown"))
  );

  // The structural alternative admits interfaces. A fresh literal checked
  // against overlapping indexes needs explicit keys to shadow Object methods.
  const methods = (overlap ? [...objectMethods] : []).map((name) =>
    f.createPropertySignature(undefined, key(name), optional(), emit("unknown"))
  );

  return f.createUnionTypeNode([
    ...patternPrimitives(emit),
    f.createTypeReferenceNode("ReadonlyArray", [emit("unknown")]),
    objectTypeNode(fields),
    objectTypeNode([...fields, ...methods, indexSignature(emit("unknown"))]),
  ]);
}

function directScalarPattern(expr: ObjectExpr, context: Projection) {
  if (
    expr.patterns?.length !== 1 ||
    expr.fields.length ||
    expr.conditionalNames !== undefined
  ) {
    return false;
  }

  const value = typeProjection(expr.patterns[0]?.type ?? "unknown");

  if (value === expr.index || !scalarFallback(value)) {
    return false;
  }

  if (
    value !== "string" &&
    value !== "boolean" &&
    (expr.sharedNumbers || expr.index !== "unknown")
  ) {
    return false;
  }

  return context.patternBranches().get(expr.patterns) === "direct";
}

// A primitive exclusion still admits arrays and inherited methods. Keep
// the object arm open instead of following the recursive reference.
function primitivePattern(
  type: TypeExpr,
  lookup: Lookup,
  emit: (expr: TypeExpr) => ts.TypeNode
): ts.TypeNode | undefined {
  if (isString(type) || type.kind !== "ref") {
    return undefined;
  }

  for (const part of intersectionMembers([type], lookup).map(typeProjection)) {
    if (
      !isString(part) &&
      part.kind === "untyped" &&
      (part.text === "never" || part.number === "never")
    ) {
      return f.createUnionTypeNode([
        ...patternPrimitives(emit, part),
        objectTypeNode([]),
      ]);
    }
  }

  return undefined;
}

function inlinePatternIndexes(
  expr: ObjectExpr,
  context: Projection,
  emit: (expr: TypeExpr) => ts.TypeNode
) {
  if (!expr.patterns || expr.sharedFields || expr.index === "never") {
    return [];
  }

  // A separate intersection in a union checks inherited methods before
  // the string index. Keep a lone scalar pattern next to that index.
  const direct = directScalarPattern(expr, context);

  if (expr.index !== "unknown" && !direct) {
    return [];
  }

  const indexes = new Map<boolean, { names: string[]; keyType: ts.TypeNode }>();

  for (const { source, type } of expr.patterns) {
    const match = isString(source) ? patternIndexKey(source) : null;

    if (!match || match.prefix === match.suffix || indexes.has(match.prefix)) {
      continue;
    }

    if (direct) {
      return [indexSignature(emit(type), patternIndex(match))];
    }

    const names = patternRequirements(type, context.lookup);

    if (names.length) {
      indexes.set(match.prefix, { names, keyType: patternIndex(match) });
    }
  }

  const signatures = new Map(
    [...indexes].map(([prefix, { names, keyType }]) => [
      prefix,
      indexSignature(
        context.patternValue(names, indexes.size > 1, emit),
        keyType
      ),
    ])
  );

  for (const { source, type } of expr.patterns) {
    const match = isString(source) ? patternKey(source) : undefined;

    if (
      !match ||
      !match.name ||
      match.prefix === match.suffix ||
      signatures.has(match.prefix)
    ) {
      continue;
    }

    const value = primitivePattern(type, context.lookup, emit);

    if (value) {
      signatures.set(match.prefix, indexSignature(value, patternIndex(match)));
    }
  }

  return [...signatures.values()];
}

// A typed string index also checks extra values on named variables.
// An unknown index has no such constraint, so it can use the exact key set.
function objectIndex(
  expr: ObjectExpr,
  context: Projection,
  value: ts.TypeNode
) {
  const { patterns = [] } = expr;

  if (
    expr.additional !== "never" ||
    expr.index !== "unknown" ||
    patterns.length === 0 ||
    context.patternBranches().has(patterns)
  ) {
    return indexSignature(value);
  }

  const keys = [];

  for (const { source, type } of patterns) {
    const match =
      type === "unknown" && isString(source) ? patternIndexKey(source) : null;

    if (!match) {
      return indexSignature(value);
    }

    keys.push(patternIndex(match));
  }

  return indexSignature(
    value,
    keys.length === 1 ? keys[0] : f.createUnionTypeNode(keys)
  );
}

function patternIndexes(
  expr: ObjectExpr,
  context: Projection,
  emit: (expr: TypeExpr) => ts.TypeNode
) {
  const indexes: ts.TypeNode[] = [];
  const { patterns } = expr;

  if (
    !patterns ||
    expr.index === "never" ||
    context.patternBranches().has(patterns)
  ) {
    return indexes;
  }

  const entries = patterns.map(({ source, type, plainNumber }) => {
    const scalars = patternScalars(type, context);
    const pattern = isString(source) ? new RegExp(source, "u") : undefined;

    const native =
      scalars && pattern ? nativePatterns(scalars.values, pattern) : [];

    return { source, type, scalars, native, pattern, plainNumber };
  });

  const peers = entries.flatMap((entry) => entry.native);

  if (peers.length) {
    peers.push(...fieldEnums(expr.fields, context));
  }

  const bigintPatterns = entries.filter(
    ({ scalars }) => !scalars || scalars.values.some(permitsBigint)
  );

  const bounded =
    entries.length * (expr.fields.length + bigintPatterns.length) <=
    typeProductLimit;

  const fields = bounded
    ? expr.fields.filter(({ type }) => {
        const parts =
          !isString(type) && type.kind === "intersection"
            ? type.members
            : [type];

        return parts.every((part) => {
          const value = resolveReference(typeProjection(part), context.lookup);

          return !isString(value) || value === "unknown" || value === "int64";
        });
      })
    : [];

  for (const current of entries) {
    const { source, type, scalars, native, pattern } = current;

    if (!scalars || scalars.values.includes("unknown") || type === expr.index) {
      continue;
    }

    const keyType = isString(source) ? patternIndexKey(source) : null;

    if (keyType && pattern) {
      const external =
        expr.sharedNumbers === true && current.plainNumber !== true;

      const shared =
        external ||
        !bounded ||
        fields.some(({ name }) => pattern.test(name)) ||
        bigintPatterns.some((other) => canOverlap(pattern, other.pattern));

      const value =
        shared && scalars.values.some(permitsNumber)
          ? union([type, "int64"])
          : type;

      const others = native.flatMap((entry) => {
        const seen = new Set<string>();

        return peers.flatMap((other) =>
          sharedEnumMembers(entry, other, emit, seen)
        );
      });

      const item = others.length
        ? f.createUnionTypeNode([emit(value), ...others])
        : emit(value);

      indexes.push(
        f.createTypeLiteralNode([indexSignature(item, patternIndex(keyType))])
      );
    }
  }

  return indexes;
}

function integerVariants(part: PatternScalar): TypeExpr[] {
  if (!permitsNumber(part)) {
    return [];
  }

  if (isString(part)) {
    return ["int64"];
  }

  const values =
    "literal" in part ? [part.literal] : part.members.map(({ value }) => value);

  return values.flatMap((value): TypeExpr[] =>
    isNumber(value) && Number.isSafeInteger(value)
      ? [{ kind: "literal", value, int64: true }]
      : []
  );
}

// A projected choice keeps its string index separate. TypeScript then
// consults inherited methods first, even for a matching own JSON key.
function objectDeclarations(expr: ObjectExpr, context: Projection) {
  const fields = expr.emittedFields ?? expr.fields;
  const { patterns, additional } = expr;

  if (!patterns) {
    return fields;
  }

  const branch = context.patternBranches().has(patterns);

  const fallback =
    branch && scalarFallback(additional) ? additional : undefined;

  const scalarsOnly = expr.index !== "unknown" && fallback === undefined;

  if (scalarsOnly && (!expr.sharedFields || branch)) {
    return fields;
  }

  const rules = [];

  for (const { source, type, plainNumber } of patterns) {
    if (!isString(source)) {
      return fields;
    }

    rules.push({
      pattern: new RegExp(source, "u"),
      type,
      plainNumber,
      values: patternScalars(type, context)?.values,
    });
  }

  const declared = new Set(fields.map(({ name }) => name));
  const result = [...fields];

  for (const name of objectMethods.difference(declared)) {
    const matching = rules.filter(({ pattern }) => pattern.test(name));

    if (scalarsOnly && matching.some(({ type }) => !isString(type))) {
      continue;
    }

    const overlap =
      matching.length > 1 &&
      matching.some(({ values }) => !values || values.some(permitsBigint));

    const types = matching.map(({ type, plainNumber, values }) => {
      const shared = overlap || (expr.sharedNumbers === true && !plainNumber);

      return shared && values
        ? union([type, ...values.flatMap(integerVariants)])
        : type;
    });

    const type = types.length ? intersect(types) : fallback;

    if (type !== undefined) {
      result.push({ name, required: false, type });
    }
  }

  return result;
}

function separateIndex(expr: ObjectExpr, declarations: Field[]) {
  if (expr.sharedFields && expr.patterns) {
    return true;
  }

  // Optional properties implicitly include undefined for some consumers.
  // Keep that detail out of the index signature for other keys.
  return (
    expr.index !== "unknown" && declarations.some((field) => !field.required)
  );
}

function* objectType(
  expr: ObjectExpr,
  ordinary: Emit,
  repeated: Emit,
  context: Projection
): Emission {
  // A bare never index also rejects named interfaces with no fields.
  if (expr.guard === "empty") {
    return f.createTypeReferenceNode("Partial", [literalType({})]);
  }

  const indexValue = expr.fields.find((field) => field.fromIndex)?.type;

  const child = (type: TypeExpr) =>
    expr.sharedFields || type === indexValue ? repeated(type) : ordinary(type);

  const emit = (member: TypeExpr) => typeNode(child(member));

  const declarations = objectDeclarations(expr, context);

  const fields: ts.TypeElement[] = declarations.map((field) =>
    documented(
      f.createPropertySignature(
        undefined,
        key(field.name),
        field.required ? undefined : optional(),
        fieldType(field, emit)
      ),
      field.docs
    )
  );

  const guard = objectGuard(expr);

  const methods =
    guard === "methods" &&
    expr.fields.every(
      ({ required, name, type }) =>
        !required || arrayProperty(name) || context.acceptsMethod(type)
    );

  if (methods || guard === "excludeArrays") {
    // Arrays have unscopables. An iterable can still have its own JSON fields.
    fields.push(forbidSymbol("unscopables"));
  } else if (guard === "open" || guard === "excludeIterables") {
    fields.push(forbidSymbol("iterator"));
  }

  // A conditional pattern can introduce arbitrary keys in an object literal.
  // Keep the structural alternative for interfaces without an index signature.
  if (expr.conditionalNames === "dynamic") {
    return f.createIntersectionTypeNode([
      objectTypeNode(fields),
      f.createUnionTypeNode([
        objectTypeNode([]),
        ...(expr.additional === undefined
          ? []
          : [ownObjectMethods(emit(expr.additional))]),
        emit(anyObject),
      ]),
    ]);
  }

  const conditionalNames = expr.conditionalNames
    ? new Set(expr.conditionalNames).difference(
        new Set(declarations.map(({ name }) => name))
      )
    : [];

  for (const name of conditionalNames) {
    fields.push(
      f.createPropertySignature(
        undefined,
        key(name),
        optional(),
        emit("unknown")
      )
    );
  }

  if (expr.index !== undefined) {
    const signatures = [
      ...inlinePatternIndexes(expr, context, emit),
      objectIndex(expr, context, yield child(expr.index)),
    ];

    const indexes = patternIndexes(expr, context, emit);

    if (separateIndex(expr, declarations)) {
      indexes.unshift(f.createTypeLiteralNode(signatures));
    } else {
      fields.push(...signatures);
    }

    // Separate signatures let overlapping patterns impose unrelated constraints.
    if (indexes.length) {
      return f.createIntersectionTypeNode([
        f.createTypeLiteralNode(fields),
        ...indexes,
      ]);
    }
  }

  if (guard === "closed") {
    return f.createIntersectionTypeNode([
      objectTypeNode(fields),
      context.closedObject(),
    ]);
  }

  if (guard === "open" || methods) {
    return f.createIntersectionTypeNode([
      objectTypeNode([]),
      objectTypeNode(fields),
    ]);
  }

  return objectTypeNode(fields);
}

const prototypes = {
  function: Function.prototype,
  number: Number.prototype,
  string: String.prototype,
};

type InheritedValue = keyof typeof prototypes;

function inheritedProperty(value: InheritedValue, name: string) {
  if (value === "function") {
    if (name === "prototype" || name === "arguments") {
      return "any";
    }

    if (name === "name") {
      return "string";
    }
  }

  if (!(name in prototypes[value])) {
    return null;
  }

  return name === "length" ? "number" : "function";
}

function acceptsMethodLiteral(value: JsonValue): boolean {
  if (!isRecord(value)) {
    return false;
  }

  const entries = Object.entries(value);

  return (
    entries.length > 0 &&
    entries.every(([name, item]) => {
      const member = inheritedProperty("function", name);

      return (
        member === "any" ||
        (member === "function" && acceptsMethodLiteral(item))
      );
    })
  );
}

function matchesInherited(
  expr: TypeExpr,
  value: InheritedValue,
  lookup: Lookup,
  acceptsMethod: (type: TypeExpr) => boolean
): boolean {
  const type = typeProjection(expr);

  if (isString(type)) {
    return (
      type === "unknown" || (type === "integer" ? "number" : type) === value
    );
  }

  const matches = (arm: TypeExpr) =>
    matchesInherited(arm, value, lookup, acceptsMethod);

  if (type.kind === "ref") {
    const target = resolveReference(type, lookup);

    return (isString(target) || target.kind !== "ref") && matches(target);
  }

  if (type.kind === "mapped") {
    return type.projection === "object"
      ? value === "function"
      : matches(type.projection ?? "unknown");
  }

  if ("members" in type) {
    return type.kind === "intersection"
      ? type.members.every(matches)
      : type.members.some(matches);
  }

  if (type.kind === "untyped") {
    return alternatives(type).some(matches);
  }

  if (type.kind === "literal") {
    return value === "function" && acceptsMethodLiteral(type.value);
  }

  if (type.kind !== "object" || type.index !== undefined) {
    return false;
  }

  if (value !== "function" && (!type.fields.length || objectGuard(type))) {
    return false;
  }

  return type.fields.every(({ required, name, type: field }) => {
    const member = inheritedProperty(value, name);

    if (member === "any" || (!required && objectMethods.has(name))) {
      return true;
    }

    if (!member) {
      return !required;
    }

    return member === "function"
      ? acceptsMethod(field)
      : matchesInherited(field, member, lookup, acceptsMethod);
  });
}

function methodMatcher(lookup: Lookup) {
  const parents = new Map<TypeExpr, Set<TypeExpr>>();
  const excluded = new Set<TypeExpr>();
  const pending = new Set<TypeExpr>();

  function registerType(type: TypeExpr) {
    let set = parents.get(type);

    if (!set) {
      set = new Set();
      parents.set(type, set);
      pending.add(type);
    }

    return set;
  }

  return (root: TypeExpr) => {
    registerType(root);

    for (const type of pending) {
      pending.delete(type);

      const matches = matchesInherited(type, "function", lookup, (field) => {
        registerType(field).add(type);

        return !excluded.has(field);
      });

      if (!matches) {
        excluded.add(type);

        for (const parent of parents.get(type) ?? []) {
          if (!excluded.has(parent)) {
            pending.add(parent);
          }
        }
      }
    }

    return !excluded.has(root);
  };
}

function requireDeclaredKeys(
  object: ts.TypeNode,
  expr: ObjectExpr,
  { acceptsMethod, declaredKeys }: Projection
) {
  const keys = expr.fields
    .filter(
      ({ required, name, type }) =>
        required && objectMethods.has(name) && acceptsMethod(type)
    )
    .map(({ name }) => name);

  if (!keys.length) {
    return object;
  }

  return f.createIntersectionTypeNode([
    object,
    declaredKeys(keys, guardExcludesIterables(expr)),
  ]);
}

function itemRequirements(type: Exclude<TypeExpr, string>, lookup: Lookup) {
  if (type.kind === "ref") {
    const target = lookup(type.id);

    return target === undefined ? [] : [target];
  }

  if (type.kind === "array") {
    const required = type.prefix.slice(0, type.min);

    if (type.min > type.prefix.length) {
      required.push(type.item);
    }

    return required;
  }

  return "members" in type ? type.members : [];
}

interface SharedType {
  reference: ts.TypeReferenceNode;
  bind: (type: ts.TypeNode) => void;
}

type BindAlias = (target: TypeExpr, alias: SharedType) => void;

function sharedTypes() {
  return new Map<TypeExpr | number, SharedType | undefined>();
}

function standaloneBounds(
  type: TypeExpr,
  lookup: Lookup
): ArrayBounds[] | undefined {
  if (isString(type)) {
    return undefined;
  }

  if (type.kind === "checked" && type.constraint.kind === "array") {
    return [type.constraint];
  }

  if (type.kind !== "oneOf" || type.domains || type.members.length !== 2) {
    return undefined;
  }

  // An object-only check accepts every array. Only lengths outside the
  // other branch's range survive when it accepts every item.
  const constraints = (id: string) => lookup(id, "constraints");

  const arms = type.members
    .map((part) => resolveReference(part, constraints))
    .filter(
      (part) => !checksObjectsOnly(part) || typeProjection(part) !== "unknown"
    );

  if (arms.length !== 1) {
    return undefined;
  }

  const parts = intersectionMembers(arms, constraints).toArray();
  const array = parts.find(isContainer);

  if (
    array?.kind !== "array" ||
    array.prefix.length ||
    (array.max !== 0 && resolveReference(array.item, constraints) !== "unknown")
  ) {
    return undefined;
  }

  if (array.max !== undefined && array.max >= tupleLimit) {
    return undefined;
  }

  const lengthOnly = parts.every((part) => {
    if (isString(part) || part.kind !== "checked") {
      return part === array;
    }

    return (
      part.type === "unknown" &&
      part.constraint.kind === "uniqueItems" &&
      (array.max ?? Infinity) <= 1
    );
  });

  if (!lengthOnly) {
    return undefined;
  }

  const ranges: ArrayBounds[] = [];

  if (array.min > 0) {
    ranges.push({ kind: "array", min: 0, max: array.min - 1 });
  }

  if (array.max !== undefined) {
    ranges.push({ kind: "array", min: array.max + 1 });
  }

  return ranges.length ? ranges : undefined;
}

function boundContainers(roots: Iterable<TypeExpr>, lookup: Lookup) {
  const guarded = new Set<TypeExpr>();

  const parents = typeParents(roots, lookup, (type) => {
    if (standaloneBounds(type, lookup)) {
      guarded.add(type);
    }

    return type.kind === "ref" || isContainer(type);
  });

  for (const type of guarded) {
    for (const parent of parents.get(type) ?? []) {
      guarded.add(parent);
    }
  }

  return guarded;
}

function reusableChild(expr: TypeExpr) {
  const type = typeProjection(expr);

  return (
    !isString(type) &&
    (isContainer(type) || "members" in type || type.kind === "untyped")
  );
}

function projection(env: TypeEnvironment, direction: Direction) {
  const names = env.identifiers[direction];

  const lookup: Lookup = (id, mode) => {
    const name = names.get(id);
    const source = mode === "constraints" ? env.constraints : env.types;

    return name === undefined ? undefined : source.get(name);
  };

  let guarded: Set<TypeExpr> | undefined;

  function hasBound(expr: TypeExpr) {
    guarded ??= boundContainers(env.types.values(), lookup);

    return guarded.has(expr);
  }

  function sameReferences(expr: TypeExpr) {
    return references(expr, "binding").every(
      (id) => env.identifiers.input.get(id) === env.identifiers.output.get(id)
    );
  }

  function sharedTarget(
    expr: TypeExpr,
    composed: boolean,
    parent?: TypeExpr
  ): TypeExpr | undefined {
    if (
      parent !== undefined &&
      reusableChild(expr) &&
      isContainer(parent) &&
      hasBound(parent)
    ) {
      const needsStandaloneBound = !composed && hasBound(expr);

      return needsStandaloneBound ? undefined : expr;
    }

    if (!composed || isString(expr) || expr.kind !== "ref") {
      return undefined;
    }

    const target = lookup(expr.id);

    return target !== undefined && hasBound(target)
      ? resolveReference(target, lookup)
      : undefined;
  }

  const impossible = new Map<TypeExpr, boolean>([["never", true]]);

  const excluded = (item: TypeExpr) =>
    impossible.get(typeProjection(item)) === true;

  function impossibleItem(root: TypeExpr) {
    const pending: { item: TypeExpr; children?: TypeExpr[] }[] = [
      { item: root },
    ];

    for (let step = pending.pop(); step; step = pending.pop()) {
      const type = typeProjection(step.item);

      if (isString(type)) {
        continue;
      }

      if (step.children) {
        const required =
          type.kind === "array" ||
          type.kind === "ref" ||
          type.kind === "intersection";

        impossible.set(
          type,
          required
            ? step.children.some(excluded)
            : step.children.every(excluded)
        );
      } else if (!impossible.has(type)) {
        impossible.set(type, false);
        const children = itemRequirements(type, lookup);

        if (children.length) {
          pending.push({ item: type, children });

          for (const item of children) {
            pending.push({ item });
          }
        }
      }
    }

    return excluded(root);
  }

  return {
    names,
    lookup,
    sharedTarget,
    sameReferences,
    impossibleItem,
    acceptsMethod: methodMatcher(lookup),
    expanding: new Set<ArrayTypeExpr>(),
    referenceProducts: sharedTypes(),
    directionalAliases: sharedTypes(),
    owners: new Map<TypeExpr, BindAlias>(),
  };
}

type Projection = ReturnType<typeof projection> & {
  enums: Map<string, PatternEnum>;
  binding: ReturnType<typeof typeKeys>;
  sharedAliases: ReturnType<typeof sharedTypes>;
  closedObject: () => ts.TypeNode;
  nonEmptyArray: (item: ts.TypeNode) => ts.TypeNode;
  patternBranches: () => ReturnType<typeof patternBranches>;
  patternValue: typeof requiredPatternValue;
  budgets: ReturnType<typeof typeProducts>["budgets"];
  origins: ReturnType<typeof typeProducts>["origins"];
  declaredKeys: (keys: string[], guarded: boolean) => ts.TypeNode;
};

function* arrayTypeNode(
  expr: ArrayTypeExpr,
  { impossibleItem, nonEmptyArray }: Projection,
  emit: Emit,
  repeated: Emit
): Emission {
  const end = expr.prefix.findIndex(impossibleItem);
  let length = tupleLength(expr);
  let rest = length !== expr.max;

  if (end !== -1 || impossibleItem(expr.item)) {
    length = end === -1 ? expr.prefix.length : end;
    rest = false;

    if (expr.min > length) {
      return yield emit("never");
    }
  }

  if (length === 0 && rest) {
    return f.createArrayTypeNode(yield emit(expr.item));
  }

  const item = length - expr.prefix.length > 1 ? repeated : emit;

  const items = [];

  for (let index = 0; index < length; index += 1) {
    const prefix = expr.prefix[index];
    const type = yield prefix === undefined ? item(expr.item) : emit(prefix);

    items.push(index < expr.min ? type : f.createOptionalTypeNode(type));
  }

  if (rest) {
    const first =
      items.length === 1 && !expr.prefix.length ? items[0] : undefined;

    if (
      first &&
      ts.isTypeLiteralNode(first) &&
      !compilerApi.walk(first).some(ts.isTypeReferenceNode)
    ) {
      return nonEmptyArray(first);
    }

    items.push(
      f.createRestTypeNode(f.createArrayTypeNode(yield item(expr.item)))
    );
  }

  return f.createTupleTypeNode(items);
}

function* unionType(members: TypeExpr[], emit: Emit): Emission {
  const nodes = [];

  for (const member of members) {
    nodes.push(yield emit(member));
  }

  return f.createUnionTypeNode(nodes);
}

function* expressionType(
  source: TypeExpr,
  context: Projection,
  emit: Emit,
  repeated: Emit
): Emission {
  const { names, lookup } = context;
  const expr = literalPropertyChoice(source);

  if (isString(expr)) {
    return expr === "Blob"
      ? f.createTypeReferenceNode("Blob")
      : f.createKeywordTypeNode(keywords[expr]);
  }

  switch (expr.kind) {
    case "ref": {
      return referenceType(expr.id, names);
    }

    case "mapped": {
      if (expr.projection === "object") {
        return f.createKeywordTypeNode(ts.SyntaxKind.ObjectKeyword);
      }

      return expr.projection === undefined
        ? referenceType(expr.id, names)
        : yield emit(expr.projection);
    }

    case "literal": {
      return documented(literalType(expr.value, expr.int64), expr.docs);
    }

    case "checked": {
      return yield emit(expr.projection ?? expr.type);
    }

    case "untyped": {
      const object =
        expr.array === "unknown" || expr.object === "unknown"
          ? expr.object
          : objectAlternative(
              expr.object,
              resolveReference(expr.array, lookup),
              lookup
            );

      const members = alternatives({ ...expr, object }).filter(
        (part) => part !== "never"
      );

      return yield* unionType(members, emit);
    }

    case "anyOf": {
      return yield emit(anyOfType(expr.members));
    }

    case "oneOf": {
      return yield emit(exclusiveChoice(expr, lookup));
    }

    case "union": {
      return yield* unionType(expr.members, emit);
    }

    case "intersection": {
      return yield* intersectionType(expr, emit, context);
    }

    case "array": {
      return yield* arrayTypeNode(expr, context, emit, repeated);
    }

    case "object": {
      const object = objectProjection(expr);

      return requireDeclaredKeys(
        yield* objectType(object, emit, repeated, context),
        object,
        context
      );
    }

    default: {
      expr satisfies never;
      throw new Error("Unknown schema expression");
    }
  }
}

function runtimeCheck(type: TypeExpr) {
  return type === "integer" || (!isString(type) && type.kind === "checked");
}

function repeatedMember(expr: TypeExpr) {
  const type = typeProjection(expr);

  return !isString(type) &&
    ["object", "oneOf", "anyOf", "union", "intersection"].includes(type.kind)
    ? type
    : undefined;
}

function typeEmitter(
  context: Projection,
  node: NodeRef,
  reserveType: (source: NodeRef) => SharedType,
  enqueue: BindAlias
) {
  let remaining = 65_536;
  const local = sharedTypes();

  function sharedAlias(
    target: TypeExpr,
    products: ReturnType<typeof sharedTypes>
  ) {
    const id = context.binding(target);
    let alias = products.get(id);

    if (!alias) {
      alias = reserveType(node);
      products.set(id, alias);
      enqueue(target, alias);
    }

    return alias.reference;
  }

  function count(amount = 1) {
    remaining -= amount;

    if (remaining < 0) {
      throw new GenerationError(
        "SCHEMA_EXPANSION",
        "A schema projection exceeds 65536 type expressions, including any generated aliases.",
        node.location
      );
    }
  }

  function boundType(bounds: ArrayBounds | ArrayBounds[], composed: boolean) {
    // A sibling can constrain a key such as constructor on a non-array.
    const other = arrayOrOther("never", composed ? undefined : "unknown");

    const parts = [sharedAlias(other, context.sharedAliases)];

    for (const { min, max } of Array.isArray(bounds) ? bounds : [bounds]) {
      parts.push(sharedAlias(arrayLimit(min, max), context.sharedAliases));
    }

    count(parts.length);

    const type = f.createUnionTypeNode(parts);

    if (composed) {
      context.origins.set(type, "checked");
    }

    return type;
  }

  function* render(
    expr: TypeExpr,
    repeat: boolean,
    composed = false,
    parent?: TypeExpr
  ): Emission {
    count();

    const target = context.sharedTarget(expr, composed, parent);

    if (target !== undefined) {
      const products = context.sameReferences(target)
        ? context.sharedAliases
        : context.directionalAliases;

      return sharedAlias(target, products);
    }

    const bounds = composed
      ? checkedArrayBounds(expr)
      : standaloneBounds(expr, context.lookup);

    if (bounds) {
      return boundType(bounds, composed);
    }

    const shared = repeat ? repeatedMember(expr) : undefined;
    const member = shared ?? expr;
    const nested = composed || !isContainer(member);

    function emit(item: TypeExpr) {
      return render(item, repeat && !shared, nested, expr);
    }

    function repeated(item: TypeExpr) {
      return render(item, true, nested, expr);
    }

    function* emitWithOrigin(): Emission {
      const result = yield* expressionType(member, context, emit, repeated);

      if (
        runtimeCheck(expr) ||
        (!isString(expr) &&
          expr.kind === "intersection" &&
          expr.members.some(runtimeCheck))
      ) {
        context.origins.set(result, "checked");
      } else if (!isString(expr) && expr.kind === "anyOf") {
        context.origins.set(result, "anyOf");
      }

      return result;
    }

    if (!shared && (isString(member) || member.kind !== "intersection")) {
      return yield* emitWithOrigin();
    }

    const product =
      !isString(member) &&
      member.kind === "intersection" &&
      member.members.every((part) => !isString(part) && part.kind === "ref");

    const items = product ? context.referenceProducts : local;
    const id = product ? context.binding(member) : member;

    function sharedType() {
      const item = items.get(id) ?? reserveType(node);
      items.set(id, item);

      return item;
    }

    if (items.has(id)) {
      return sharedType().reference;
    }

    items.set(id, undefined);
    const body = yield* emitWithOrigin();

    if (ts.isIntersectionTypeNode(body)) {
      context.budgets.set(body, count);
    }

    const item = shared ? sharedType() : items.get(id);

    if (!item) {
      items.delete(id);

      return body;
    }

    count();
    item.bind(body);

    return item.reference;
  }

  function bind(target: TypeExpr, alias: SharedType) {
    count();
    alias.bind(typeNode(render(target, false, true)));
  }

  return { emit: (member: TypeExpr) => typeNode(render(member, false)), bind };
}

const nativeEnum = (style: TypeBinding["enumStyle"]) =>
  style === "enum" || style === "const-enum";

const enumDeclarations = (
  binding: TypeBinding,
  expr: Enumeration,
  options: Options
) => {
  const { identifier, declaration } = binding;
  const { location } = declaration.node;
  const docs = annotation(declaration.node.value);

  const alias = (type: ts.TypeNode) =>
    f.createTypeAliasDeclaration(
      [exported()],
      f.createIdentifier(identifier),
      undefined,
      expr.nullable ? f.createUnionTypeNode([type, literalType(null)]) : type
    );

  const values = () =>
    alias(
      f.createUnionTypeNode(
        expr.members.map((member) =>
          documented(
            literalType(member.value, member.int64),
            member.description
          )
        )
      )
    );

  if (binding.enumStyle === "union") {
    const type = documented(values(), docs);

    return { nodes: [type], type };
  }

  const unique = allocate(["__proto__", "prototype", "constructor"]);

  const members = expr.members.map((member) => {
    const name = unique(
      proposeName(options.plugins, {
        role: "enum-key",
        suggested: enumKey(member),
        source: {
          uri: location.uri,
          pointer: `${location.pointer}/enum/${member.index}`,
        },
      })
    );

    return {
      name: f.createIdentifier(name),
      value: scalarLiteral(member.value, member.int64),
      description: member.description,
    };
  });

  if (nativeEnum(binding.enumStyle)) {
    const modifiers: ts.Modifier[] = [exported()];

    if (binding.enumStyle === "const-enum") {
      modifiers.push(f.createModifier(ts.SyntaxKind.ConstKeyword));
    }

    const node = f.createEnumDeclaration(
      modifiers,
      f.createIdentifier(identifier),
      members.map(({ name, value, description }) =>
        documented(f.createEnumMember(name, value), description)
      )
    );

    return { nodes: [documented(node, docs)], type: values(), native: true };
  }

  const properties = members.map(({ name, value, description }) =>
    documented(f.createPropertyAssignment(name, value), description)
  );

  const initializer = f.createAsExpression(
    f.createObjectLiteralExpression(properties, true),
    f.createTypeReferenceNode("const")
  );

  const variable = f.createVariableDeclaration(
    f.createIdentifier(identifier),
    undefined,
    undefined,
    initializer
  );

  const query = () => f.createTypeQueryNode(f.createIdentifier(identifier));

  const type = alias(
    f.createIndexedAccessTypeNode(
      query(),
      f.createTypeOperatorNode(ts.SyntaxKind.KeyOfKeyword, query())
    )
  );

  const node = f.createVariableStatement(
    [exported()],
    f.createVariableDeclarationList([variable], ts.NodeFlags.Const)
  );

  return { nodes: [documented(node, docs), type], type: values() };
};

export function emitDeclarations(
  env: TypeEnvironment,
  options: Options,
  unique: (name: string) => string,
  inlineTypes: ReadonlySet<TypeExpr>
) {
  const products = typeProducts(unique);
  const helpers: ts.Statement[] = [];
  let closedName: string | undefined;
  let nonEmptyName: string | undefined;

  function nonEmptyArray(item: ts.TypeNode) {
    if (nonEmptyName === undefined) {
      nonEmptyName = unique("NonEmptyArray");
      const element = f.createTypeReferenceNode("T");

      helpers.push(
        f.createTypeAliasDeclaration(
          undefined,
          f.createIdentifier(nonEmptyName),
          [
            f.createTypeParameterDeclaration(
              undefined,
              f.createIdentifier("T")
            ),
          ],
          f.createTupleTypeNode([
            element,
            f.createRestTypeNode(f.createArrayTypeNode(element)),
          ])
        )
      );
    }

    return f.createTypeReferenceNode(nonEmptyName, [item]);
  }

  // Intersecting with object directly disables TypeScript's weak type check.
  // A non-generic interface keeps it while excluding primitives and iterables.
  function closedObject() {
    if (closedName === undefined) {
      closedName = unique("ClosedObject");

      const base = f.createTypeReferenceNode("NonNullable", [
        f.createTypeQueryNode(
          f.createQualifiedName(
            f.createIdentifier(closedName),
            f.createIdentifier("nonIterable")
          )
        ),
      ]);

      helpers.push(
        closedObjectNamespace(closedName),
        f.createInterfaceDeclaration(
          undefined,
          f.createIdentifier(closedName),
          undefined,
          [f.createHeritageClause(ts.SyntaxKind.ExtendsKeyword, [base])],
          []
        )
      );
    }

    return f.createTypeReferenceNode(closedName);
  }

  const requiredPatterns = new Map<string, ts.TypeNode>();

  const patternValue: typeof requiredPatternValue = (names, overlap, emit) => {
    const id = JSON.stringify([names.toSorted(), overlap]);
    const cached = requiredPatterns.get(id);

    if (cached) {
      return cached;
    }

    const name = unique("PatternObjectValue");
    const reference = f.createTypeReferenceNode(name);
    helpers.push(
      f.createTypeAliasDeclaration(
        undefined,
        f.createIdentifier(name),
        undefined,
        requiredPatternValue(names, overlap, emit)
      )
    );
    requiredPatterns.set(id, reference);

    return reference;
  };

  const guards = new Map<string, ts.TypeNode>();

  function declaredKeys(keys: string[], guarded: boolean) {
    const id = JSON.stringify([keys, guarded]);
    const cached = guards.get(id);

    if (cached) {
      return cached;
    }

    const declared = f.createTypeReferenceNode("DeclaredKeys", [
      f.createTupleTypeNode(keys.map((name) => literalType(name))),
      ...(guarded
        ? [f.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword)]
        : []),
    ]);

    products.widths.set(declared, 2);
    guards.set(id, declared);

    return declared;
  }

  const enums = new Map<string, PatternEnum>();

  for (const { identifier, declaration, direction, enumStyle } of env.models) {
    const type = declaration[direction];

    if (isEnumeration(type)) {
      enums.set(identifier, {
        members: type.members,
        identifier,
        numeric: type.members.some((m) => isNumber(m.value) && !m.int64),
        bigint: type.members.some((m) => m.int64),
        ...(nativeEnum(enumStyle) && {
          native: new Set(type.members.map(({ value }) => value)),
        }),
      });
    }
  }

  const input = projection(env, "input");
  const output = projection(env, "output");
  let branches: ReturnType<typeof patternBranches> | undefined;

  const shared = {
    binding: typeKeys("binding"),
    sharedAliases: sharedTypes(),
    enums,
    closedObject,
    nonEmptyArray,
    declaredKeys,
    patternValue,
    budgets: products.budgets,
    origins: products.origins,
    patternBranches: () =>
      (branches ??= patternBranches(
        [...env.types.values(), ...inlineTypes],
        (id) => [input.lookup(id) ?? "unknown", output.lookup(id) ?? "unknown"],
        (members) =>
          indexedPatternChoice(members, input.lookup) !== undefined &&
          indexedPatternChoice(members, output.lookup) !== undefined
      )),
  };

  const projections = {
    input: { ...input, ...shared },
    output: { ...output, ...shared },
  };

  function reserveType(source: NodeRef): SharedType {
    const name = unique("SharedType");

    function bind(type: ts.TypeNode) {
      const alias = f.createTypeAliasDeclaration(
        undefined,
        f.createIdentifier(name),
        undefined,
        type
      );

      products.register(alias, source);
      helpers.push(alias);
    }

    return { reference: f.createTypeReferenceNode(name), bind };
  }

  const pending: (() => void)[] = [];

  function emitter(direction: Direction, node: NodeRef) {
    const context = projections[direction];

    const model = typeEmitter(context, node, reserveType, (target, alias) => {
      pending.push(() => {
        const owner = context.owners.get(target) ?? model.bind;
        owner(target, alias);
      });
    });

    return model;
  }

  function bindAliases() {
    for (const bind of pending) {
      bind();
    }

    pending.length = 0;
  }

  const statements = env.models.flatMap<ts.Statement>((binding) => {
    const { identifier, declaration, direction, containers } = binding;
    const expr = declaration[direction];

    if (isEnumeration(expr)) {
      const { nodes, type, native } = enumDeclarations(binding, expr, options);
      products.register(type, declaration.node, expr, native);

      return nodes;
    }

    const { emit, bind } = emitter(direction, declaration.node);

    function modelType(name: string, type: TypeExpr) {
      const target = env.types.get(name);

      if (target !== undefined && isContainer(target)) {
        for (const context of [input, output]) {
          if (context.names.get(declaration.id) === identifier) {
            context.owners.set(target, bind);
          }
        }
      }

      return emit(type);
    }

    const aliases = containers.map(({ name, type }) =>
      f.createTypeAliasDeclaration(
        undefined,
        f.createIdentifier(name),
        undefined,
        modelType(name, type)
      )
    );

    const alias = f.createTypeAliasDeclaration(
      [exported()],
      f.createIdentifier(identifier),
      undefined,
      modelType(identifier, env.types.get(identifier) ?? expr)
    );

    const declarations = [
      ...aliases,
      documented(alias, annotation(declaration.node.value)),
    ];

    for (const item of declarations) {
      products.register(item, declaration.node);
    }

    return declarations;
  });

  bindAliases();

  function inline({ expr, direction, node }: TypeUse) {
    const type = emitter(direction, node).emit(expr);
    bindAliases();
    products.check(type, node);

    return type;
  }

  function simplify(declarations: ts.Statement[]) {
    products.checkDeclarations();

    return products.simplify([...helpers, ...declarations]);
  }

  return {
    statements,
    inline,
    simplify,
    inputType: projections.input.lookup,
    inputStringOverlap: (expr: TypeExpr, bound: ClosedBound) =>
      inputStringOverlap(expr, bound, projections.input),
    inputPattern: (expr: TypeExpr) => patternScalars(expr, projections.input),
    dictionaryKeys: unique("DictionaryKeys"),
  };
}

export function emitImports(
  env: TypeEnvironment,
  referenced: ReadonlySet<string>
): ts.ImportDeclaration[] {
  const imports = env.imports.filter(({ local }) => referenced.has(local));

  return imports.map(({ name, local, from }) => {
    const specifier = f.createImportSpecifier(
      false,
      name === local ? undefined : f.createIdentifier(name),
      f.createIdentifier(local)
    );

    const clause = f.createImportClause(
      ts.SyntaxKind.TypeKeyword,
      undefined,
      f.createNamedImports([specifier])
    );

    return f.createImportDeclaration(
      undefined,
      clause,
      f.createStringLiteral(from)
    );
  });
}
