import * as ts from "typescript/ast";

import type { EnumStyle } from "../api/contracts.ts";
import { proposeName, selectEnumStyle } from "../api/plugins.ts";
import { isString } from "../input/values.ts";
import type { Direction, Options, Raw } from "../ir.ts";
import { GenerationError } from "../ir.ts";
import { scalarText } from "../runtime/validation.ts";
import { checkSchemaDepth, schemaAliasCycle } from "./limits.ts";
import type {
  TypeDeclaration,
  EnumMember,
  Enumeration,
  TypeImport,
  TypeExpr,
} from "./types.ts";
import {
  checkedArrayBounds,
  isEnumeration,
  objectProjection,
  references,
  typeKeys,
} from "./types.ts";

const words = /[\p{ID_Continue}--_]+/gv;
const startsWithNumber = /^\d/u;
const uppercaseEnumKey = /^[A-Z_][A-Z0-9_]*$/u;
const numeric = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;

const capitalize = (value: string): string =>
  value.charAt(0).toUpperCase() + value.slice(1);

export const modelName = (value: string, prefix = "Type"): string => {
  const name = value.match(words)?.map(capitalize).join("") ?? "";

  const candidate = ts.isIdentifierStart(name.codePointAt(0) ?? 0)
    ? name
    : prefix + name;

  return candidate.replaceAll(/\P{ASCII}/gu, (char) =>
    ts.isIdentifierPart(char.codePointAt(0) ?? 0) ? char : ""
  );
};

export const enumKey = (member: EnumMember): string => {
  const raw = member.label || scalarText(member.value).trim();

  if (uppercaseEnumKey.test(raw)) {
    return raw;
  }

  if (member.label) {
    return modelName(raw, "Value");
  }

  if (numeric.test(raw)) {
    return `Value${raw
      .replace(/[eE]\+?/u, "E")
      .replaceAll("-", "Negative")
      .replace(".", "Point")}`;
  }

  const key = modelName(raw, "Value");

  return raw.startsWith("-") && !startsWithNumber.test(raw)
    ? `Value${key}`
    : key;
};

export const allocate = (reserved: Iterable<string>) => {
  const nextSuffix = new Map<string, number>(
    Iterator.from(reserved).map((name) => [name, 1] as const)
  );

  return (suggested: string): string => {
    let name = suggested;
    let suffix = nextSuffix.get(suggested);

    if (suffix !== undefined) {
      do {
        name = suggested + suffix;
        suffix += 1;
      } while (nextSuffix.has(name));

      nextSuffix.set(suggested, suffix);
    }

    nextSuffix.set(name, 1);

    return name;
  };
};

const builtins = [
  "Array",
  "ReadonlyArray",
  "Object",
  "Date",
  "Promise",
  "PromiseLike",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "Error",
  "TypeError",
  "RangeError",
  "JSON",
  "Math",
  "String",
  "Number",
  "BigInt",
  "Boolean",
  "RegExp",
  "Symbol",
  "Blob",
  "File",
  "FileList",
  "URL",
  "URLSearchParams",
  "FormData",
  "AbortSignal",
  "AbortController",
  "Request",
  "RequestInit",
  "Response",
  "BodyInit",
  "Headers",
  "HeadersInit",
  "ArrayBuffer",
  "Uint8Array",
  "ReadableStream",
  "TextEncoder",
  "TextDecoder",
  "Record",
  "Readonly",
  "Partial",
  "Required",
  "Awaited",
  "Extract",
  "Exclude",
  "Pick",
  "Omit",
  "NonNullable",
  "ReturnType",
  "Parameters",
  "Function",
  "ConstructorParameters",
  "globalThis",
  "fetch",
  "eval",
  "arguments",
  "undefined",
  "Infinity",
  "NaN",
  "global",
  "default",
];

const compare = (left: string, right: string): number => {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
};

export const sortedEntries = (object: Raw) =>
  Object.entries(object).toSorted(([a], [b]) => compare(a, b));

// A changed leaf also changes every input that can reach it, including through recursive schemas.
const separateInputs = (declarations: TypeDeclaration[]): Set<string> => {
  const separate = new Set<string>();
  const dependants = new Map<string, Set<string>>();

  for (const declaration of declarations) {
    const { id, input, output } = declaration;

    const key = typeKeys("binding");

    if (input !== output && key(input) !== key(output)) {
      separate.add(id);
    }

    for (const ref of references(input)) {
      const parents = dependants.get(ref) ?? new Set<string>();
      parents.add(id);
      dependants.set(ref, parents);
    }
  }

  for (const id of separate) {
    for (const parent of dependants.get(id) ?? []) {
      separate.add(parent);
    }
  }

  return separate;
};

interface AliasFrame {
  declaration: TypeDeclaration;
  dependencies: string[];
}

function* aliasOrder(byId: Map<string, TypeDeclaration>, direction: Direction) {
  const active = new Set<string>();
  const done = new Set<string>();
  const pending: (string | AliasFrame)[] = [...byId.keys()].toReversed();

  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    if (!isString(entry)) {
      active.delete(entry.declaration.id);
      done.add(entry.declaration.id);
      yield entry;
      continue;
    }

    const declaration = byId.get(entry);

    if (declaration && active.has(entry)) {
      throw schemaAliasCycle(declaration.node);
    }

    if (declaration && !done.has(entry)) {
      active.add(entry);

      const dependencies = references(
        declaration[direction],
        "sameValueOccurrences"
      );

      pending.push({ declaration, dependencies });

      for (const id of dependencies) {
        pending.push(id);
      }
    }
  }
}

function resolveAliases(declarations: TypeDeclaration[], direction: Direction) {
  const byId = new Map(declarations.map((item) => [item.id, item]));

  const costs = new Map<string, { depth: number; visits: number }>();

  for (const { declaration, dependencies } of aliasOrder(byId, direction)) {
    const type = declaration[direction];

    if (!isString(type) && type.kind === "ref") {
      const target = byId.get(type.id)?.[direction];

      if (target !== undefined && !isString(target) && target.kind === "ref") {
        declaration[direction] = target;
      }

      costs.set(declaration.id, costs.get(type.id) ?? { depth: 0, visits: 1 });
      continue;
    }

    let depth = 0;
    let visits = 1;

    for (const dependency of dependencies) {
      const child = costs.get(dependency);

      if (child) {
        depth = Math.max(depth, child.depth + 1);
        visits += child.visits;
      }
    }

    checkSchemaDepth(declaration.node, depth);

    if (visits > 65_536) {
      throw new GenerationError(
        "SCHEMA_EXPANSION",
        "A schema expands to more than 65536 checks of one value.",
        declaration.node.location
      );
    }

    costs.set(declaration.id, { depth, visits });
  }
}

export interface TypeBinding {
  enumStyle: EnumStyle | undefined;
  identifier: string;
  direction: Direction;
  declaration: TypeDeclaration;
  containers: { name: string; type: TypeExpr }[];
}

export interface TypeEnvironment {
  types: Map<string, TypeExpr>;
  constraints: Map<string, TypeExpr>;
  models: TypeBinding[];
  identifiers: Record<Direction, Map<string, string>>;
  imports: (TypeImport & { local: string })[];
}

export function typeProjection(expr: TypeExpr): TypeExpr {
  let current = expr;

  while (!isString(current) && current.kind === "checked") {
    current = current.projection ?? current.type;
  }

  if (
    !isString(current) &&
    current.kind === "oneOf" &&
    current.domains?.every((domain) => domain === "never") === true
  ) {
    return "never";
  }

  return !isString(current) && current.kind === "object"
    ? objectProjection(current)
    : current;
}

function bindContainerTypes(
  env: TypeEnvironment,
  unique: (name: string) => string
) {
  for (const { identifier, declaration, direction, containers } of env.models) {
    const original = declaration[direction];

    if (isEnumeration(original)) {
      continue;
    }

    // Reuse a named alternative without expanding its children. Conditional
    // types such as Extract<T, ...> can make a recursive schema circular.
    const bind = (member: TypeExpr, suffix: string): TypeExpr => {
      if (isString(member)) {
        return member;
      }

      const name = unique(identifier + suffix);
      const id = `\0container\0${name}`;
      env.identifiers.input.set(id, name);
      env.identifiers.output.set(id, name);
      env.types.set(name, typeProjection(member));
      env.constraints.set(name, member);
      containers.push({ name, type: member });

      return { kind: "ref", id };
    };

    const type = checkedArrayBounds(original)
      ? original
      : typeProjection(original);

    env.constraints.set(identifier, original);
    env.types.set(
      identifier,
      !isString(type) && type.kind === "untyped"
        ? {
            ...type,
            object: bind(type.object, "Object"),
            array: bind(type.array, "Array"),
          }
        : type
    );
  }
}

function bindEnumStyle(
  options: Options,
  name: string,
  declaration: TypeDeclaration,
  direction: Direction | "both",
  expr: Enumeration
) {
  const style = selectEnumStyle(options.plugins, {
    name,
    source: declaration.node.location,
    direction,
    inline: declaration.role === "enum",
    suggested: options.enumStyle,
  });

  // Native enums cannot represent null or bigint members.
  if (
    (style === "enum" || style === "const-enum") &&
    (expr.nullable || expr.members.some((member) => member.int64 === true))
  ) {
    return "const";
  }

  return style;
}

export const bindTypes = (
  declarations: TypeDeclaration[],
  external: Map<string, TypeImport>,
  reserved: readonly string[],
  options: Options
) => {
  const separate = separateInputs(declarations);
  resolveAliases(declarations, "input");
  resolveAliases(declarations, "output");
  const occupied = new Set([...builtins, ...reserved]);

  const env: TypeEnvironment = {
    types: new Map(),
    constraints: new Map(),
    models: [],
    identifiers: { input: new Map(), output: new Map() },
    imports: [],
  };

  const models = declarations.flatMap((declaration) => {
    const directions: Direction[] = separate.has(declaration.id)
      ? ["output", "input"]
      : ["output"];

    return directions.map((direction) => ({
      direction,
      declaration,
      exact: declaration.exact && direction === "output",
    }));
  });

  models.sort(
    (a, b) =>
      Number(b.exact) - Number(a.exact) ||
      compare(a.declaration.id, b.declaration.id) ||
      compare(a.direction, b.direction)
  );

  const proposals = models.map(({ declaration, direction, exact }) => {
    const { suggested, node } = declaration;

    const proposal = proposeName(options.plugins, {
      suggested: direction === "input" ? `${suggested}Input` : suggested,
      role: "model",
      source: node.location,
    });

    const keep = exact && proposal === suggested && !occupied.has(proposal);

    if (keep) {
      occupied.add(proposal);
    }

    return { declaration, direction, proposal, keep };
  });

  const unique = allocate(occupied);

  for (const { declaration, direction, proposal, keep } of proposals) {
    const { id } = declaration;
    const identifier = keep ? proposal : unique(proposal);

    const expr = declaration[direction];

    const enumStyle = isEnumeration(expr)
      ? bindEnumStyle(
          options,
          identifier,
          declaration,
          separate.has(id) ? direction : "both",
          expr
        )
      : undefined;

    env.models.push({
      identifier,
      direction,
      declaration,
      enumStyle,
      containers: [],
    });
    env.identifiers[direction].set(id, identifier);

    if (!separate.has(id)) {
      env.identifiers.input.set(id, identifier);
    }
  }

  for (const [id, imported] of [...external].toSorted(([a], [b]) =>
    compare(a, b)
  )) {
    const local = unique(
      ts.stringToToken(imported.name) === undefined
        ? imported.name
        : `Imported${modelName(imported.name)}`
    );

    env.identifiers.input.set(id, local);
    env.identifiers.output.set(id, local);
    env.imports.push({ ...imported, local });
  }

  bindContainerTypes(env, unique);

  return { env, unique };
};
