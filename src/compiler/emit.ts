import * as ts from "typescript/ast";

import { proposeName, validIdentifier } from "../api/plugins.ts";
import { arrayIndex, isBoolean, isRecord, isString } from "../input/values.ts";
import type { Direction, JsonValue, NodeRef, Options } from "../ir.ts";
import { GenerationError } from "../ir.ts";
import * as compilerApi from "../typescript.ts";
import type { TypeBinding, TypeEnvironment } from "./names.ts";
import { allocate, enumKey, sortedEntries, typeProjection } from "./names.ts";
import { typeProducts } from "./type-products.ts";
import type { Enumeration, LiteralInt64, TypeExpr, TypeUse } from "./types.ts";
import {
  alternatives,
  annotation,
  anyObject,
  childInt64,
  intersect,
  isEnumeration,
  tupleLength,
  union,
} from "./types.ts";

const f = compilerApi.factory;
const exported = () => f.createModifier(ts.SyntaxKind.ExportKeyword);
const optional = () => f.createToken(ts.SyntaxKind.QuestionToken);

const key = (name: string): ts.PropertyName =>
  validIdentifier.test(name)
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

function indexSignature(type: ts.TypeNode) {
  const index = f.createParameterDeclaration(
    undefined,
    undefined,
    f.createIdentifier("key"),
    undefined,
    f.createKeywordTypeNode(ts.SyntaxKind.StringKeyword)
  );

  return f.createIndexSignature(undefined, [index], type);
}

const arrayProperty = (name: string) =>
  name === "length" || arrayIndex.test(name);

// Strings, arrays and tuples can satisfy object shapes consisting of length
// and indices. Exclude them without reserving a JSON property name.
function excludeIterables() {
  const iterator = f.createPropertyAccessExpression(
    f.createIdentifier("Symbol"),
    undefined,
    f.createIdentifier("iterator"),
    ts.NodeFlags.None
  );

  return f.createPropertySignature(
    undefined,
    f.createComputedPropertyName(iterator),
    optional(),
    f.createKeywordTypeNode(ts.SyntaxKind.NeverKeyword)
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
      fields.push(excludeIterables());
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

type Lookup = (id: string) => TypeExpr | undefined;

type ObjectExpr = Extract<TypeExpr, { kind: "object" }>;

function objectGuard(expr: ObjectExpr) {
  if (expr.index !== undefined) {
    return null;
  }

  const required = expr.fields.filter((field) => field.required);

  if (required.length) {
    return required.every((field) => arrayProperty(field.name))
      ? "excludeIterables"
      : null;
  }

  if (expr.additional !== "never") {
    return expr.fields.length || expr.conditionalNames !== undefined
      ? "open"
      : null;
  }

  return expr.fields.some((field) => arrayProperty(field.name))
    ? "excludeIterables"
    : null;
}

// Keep interfaces assignable when the object already excludes iterables.
// Adding a string index signature here would rule out those interfaces.
function objectAlternative(member: TypeExpr, lookup: Lookup) {
  const arm = typeProjection(member);
  const type = !isString(arm) && arm.kind === "ref" ? lookup(arm.id) : arm;

  if (
    type !== undefined &&
    !isString(type) &&
    type.kind === "object" &&
    objectGuard(type)
  ) {
    return member;
  }

  return intersect([member, anyObject]);
}

type Constraints = Pick<
  Extract<TypeExpr, { kind: "untyped" }>,
  "array" | "object"
>;

function isScalarArm(type: TypeExpr) {
  if (isString(type)) {
    return type !== "unknown" && type !== "Blob";
  }

  return (
    type.kind === "literal" &&
    !Array.isArray(type.value) &&
    !isRecord(type.value)
  );
}

function constraintArms(
  member: TypeExpr,
  lookup: Lookup
): Constraints | undefined {
  if (isString(member)) {
    return undefined;
  }

  if (member.kind === "untyped") {
    return member;
  }

  if (member.kind !== "anyOf" && member.kind !== "oneOf") {
    return undefined;
  }

  const array: TypeExpr[] = [];
  const object: TypeExpr[] = [];
  const arms = { array, object };
  let implicit = false;

  for (const branch of member.members) {
    const arm = typeProjection(branch);
    const type = !isString(arm) && arm.kind === "ref" ? lookup(arm.id) : arm;

    if (type !== undefined && isScalarArm(type)) {
      continue;
    }

    if (type === undefined || isString(type)) {
      return undefined;
    }

    if (type.kind === "untyped") {
      array.push(type.array);
      object.push(type.object);
      implicit = true;
    } else if (isContainer(type)) {
      arms[type.kind].push(arm);
    } else {
      return undefined;
    }
  }

  return implicit ? { array: union(array), object: union(object) } : undefined;
}

function projectContainers(members: TypeExpr[], lookup: Lookup): TypeExpr[] {
  const rest: TypeExpr[] = [];
  const groups: Constraints[] = [];

  for (const member of members) {
    const group = constraintArms(member, lookup);

    if (group) {
      groups.push(group);
    } else {
      rest.push(member);
    }
  }

  if (!groups.length) {
    return members;
  }

  const constraints = {
    array: intersect(groups.map((group) => group.array)),
    object: intersect(groups.map((group) => group.object)),
  };

  // Intersect only matching JSON types. TypeScript keeps spurious intersections
  // such as an open dictionary with an array when it distributes both unions.
  for (const member of rest) {
    const choices =
      !isString(member) && member.kind === "union" ? member.members : [member];

    if (!choices.some(isContainer)) {
      continue;
    }

    const constrainedArray =
      constraints.array !== "unknown" &&
      choices.some((choice) => !isString(choice) && choice.kind === "array");

    const projected = choices.map((choice) => {
      if (!isContainer(choice)) {
        return choice;
      }

      const constraint = constraints[choice.kind];

      if (
        choice.kind === "object" &&
        choice.index === undefined &&
        constrainedArray
      ) {
        return intersect([constraint, objectAlternative(choice, lookup)]);
      }

      // Intersecting a typed array with unknown[] adds an unrestricted push overload.
      if (
        choice.kind === "array" &&
        constraint !== "unknown" &&
        choice.item === "unknown" &&
        tupleLength(choice) === 0
      ) {
        return constraint;
      }

      return intersect([constraint, choice]);
    });

    return [...rest.filter((part) => part !== member), union(projected)];
  }

  return members;
}

function intersectionType(
  expr: TypeExpr,
  emit: (member: TypeExpr) => ts.TypeNode,
  lookup: Lookup
) {
  const parts: TypeExpr[] = [];

  function collectTypeConstraints(part: TypeExpr) {
    if (!isString(part) && part.kind === "checked") {
      collectTypeConstraints(part.type);
    } else if (!isString(part) && part.kind === "intersection") {
      for (const member of part.members) {
        collectTypeConstraints(member);
      }
    } else {
      parts.push(part);
    }
  }

  collectTypeConstraints(expr);
  const type = intersect(parts);

  return !isString(type) && type.kind === "intersection"
    ? f.createIntersectionTypeNode(
        projectContainers(type.members, lookup).map(emit)
      )
    : emit(type);
}

// An empty type literal also accepts primitives. An index signature excludes interfaces.
const objectTypeNode = (fields: ts.TypeElement[]) =>
  fields.length
    ? f.createTypeLiteralNode(fields)
    : f.createKeywordTypeNode(ts.SyntaxKind.ObjectKeyword);

function objectType(expr: ObjectExpr, emit: (expr: TypeExpr) => ts.TypeNode) {
  const fields: ts.TypeElement[] = expr.fields.map((field) =>
    documented(
      f.createPropertySignature(
        undefined,
        key(field.name),
        field.required ? undefined : optional(),
        emit(field.type)
      ),
      field.docs
    )
  );

  const guard = objectGuard(expr);

  if (guard) {
    fields.push(excludeIterables());
  }

  // A conditional pattern can introduce arbitrary keys in an object literal.
  // Keep the structural alternative for interfaces without an index signature.
  if (expr.conditionalNames === "dynamic") {
    return f.createIntersectionTypeNode([
      objectTypeNode(fields),
      f.createUnionTypeNode([objectTypeNode([]), emit(anyObject)]),
    ]);
  }

  for (const name of expr.conditionalNames ?? []) {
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
    const signature = indexSignature(emit(expr.index));

    // Optional properties implicitly include undefined for some consumers.
    // Keep that detail out of the index signature for other keys.
    if (
      expr.index !== "unknown" &&
      expr.fields.some((field) => !field.required)
    ) {
      return f.createIntersectionTypeNode([
        f.createTypeLiteralNode(fields),
        f.createTypeLiteralNode([signature]),
      ]);
    }

    fields.push(signature);
  }

  // Only open models can accept variables with disjoint keys.
  if (guard === "open") {
    return f.createIntersectionTypeNode([
      objectTypeNode([]),
      objectTypeNode(fields),
    ]);
  }

  return objectTypeNode(fields);
}

function expressionType(
  expr: TypeExpr,
  names: Map<string, string>,
  emit: (expr: TypeExpr) => ts.TypeNode,
  lookup: Lookup
): ts.TypeNode {
  if (isString(expr)) {
    return expr === "Blob"
      ? f.createTypeReferenceNode("Blob")
      : f.createKeywordTypeNode(keywords[expr]);
  }

  switch (expr.kind) {
    case "ref":
    case "mapped": {
      return referenceType(expr.id, names);
    }

    case "literal": {
      return documented(literalType(expr.value, expr.int64), expr.docs);
    }

    case "checked": {
      return emit(expr.type);
    }

    case "untyped": {
      const object =
        expr.array === "unknown" || expr.object === "unknown"
          ? expr.object
          : objectAlternative(expr.object, lookup);

      return f.createUnionTypeNode(alternatives({ ...expr, object }).map(emit));
    }

    case "anyOf": {
      return emit(union(expr.members));
    }

    case "oneOf":
    case "union": {
      return f.createUnionTypeNode(expr.members.map(emit));
    }

    case "intersection": {
      return intersectionType(expr, emit, lookup);
    }

    case "array": {
      const length = tupleLength(expr);

      if (length === 0 && expr.max !== 0) {
        return f.createArrayTypeNode(emit(expr.item));
      }

      const items = Array.from({ length }, (_, index) => {
        const type = emit(expr.prefix[index] ?? expr.item);

        return index < expr.min ? type : f.createOptionalTypeNode(type);
      });

      if (length !== expr.max) {
        items.push(
          f.createRestTypeNode(f.createArrayTypeNode(emit(expr.item)))
        );
      }

      return f.createTupleTypeNode(items);
    }

    case "object": {
      return objectType(expr, emit);
    }

    default: {
      expr satisfies never;
      throw new Error("Unknown schema expression");
    }
  }
}

function typeEmitter(
  direction: Direction,
  env: TypeEnvironment,
  node: NodeRef
) {
  let remaining = 65_536;
  const names = env.identifiers[direction];

  const lookup = (id: string) => {
    const name = names.get(id);

    return name === undefined ? undefined : env.types.get(name);
  };

  function emit(member: TypeExpr): ts.TypeNode {
    remaining -= 1;

    if (remaining < 0) {
      throw new GenerationError(
        "SCHEMA_EXPANSION",
        "A schema projection exceeds 65536 type expressions, including any generated aliases.",
        node.location
      );
    }

    return expressionType(member, names, emit, lookup);
  }

  return emit;
}

const enumDeclarations = (
  binding: TypeBinding,
  expr: Enumeration,
  options: Options
): [ts.VariableStatement, ts.TypeAliasDeclaration] => {
  const { identifier, declaration } = binding;
  const { location } = declaration.node;
  const unique = allocate(["__proto__", "prototype", "constructor"]);

  const properties = expr.members.map((member) => {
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

    return documented(
      f.createPropertyAssignment(
        f.createIdentifier(name),
        scalarLiteral(member.value, member.int64)
      ),
      member.description
    );
  });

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

  const type = f.createIndexedAccessTypeNode(
    query(),
    f.createTypeOperatorNode(ts.SyntaxKind.KeyOfKeyword, query())
  );

  return [
    documented(
      f.createVariableStatement(
        [exported()],
        f.createVariableDeclarationList([variable], ts.NodeFlags.Const)
      ),
      annotation(declaration.node.value)
    ),
    f.createTypeAliasDeclaration(
      [exported()],
      f.createIdentifier(identifier),
      undefined,
      expr.nullable ? f.createUnionTypeNode([type, literalType(null)]) : type
    ),
  ];
};

export function emitDeclarations(env: TypeEnvironment, options: Options) {
  const products = typeProducts();

  const statements = env.models.flatMap((binding) => {
    const { identifier, declaration, direction, containers } = binding;
    const expr = declaration[direction];

    if (isEnumeration(expr)) {
      const pair = enumDeclarations(binding, expr, options);
      products.register(pair[1], declaration.node, expr);

      return pair;
    }

    const emit = typeEmitter(direction, env, declaration.node);

    const aliases = containers.map(({ name, type }) =>
      f.createTypeAliasDeclaration(
        undefined,
        f.createIdentifier(name),
        undefined,
        emit(type)
      )
    );

    const alias = f.createTypeAliasDeclaration(
      [exported()],
      f.createIdentifier(identifier),
      undefined,
      emit(env.types.get(identifier) ?? expr)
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

  products.checkDeclarations();

  function inline({ expr, direction, node }: TypeUse) {
    const type = typeEmitter(direction, env, node)(expr);
    products.check(type, node);

    return type;
  }

  return { statements, inline, simplify: products.simplify };
}

export const emitImports = (env: TypeEnvironment): ts.ImportDeclaration[] =>
  env.imports.map(({ name, local, from }) => {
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
