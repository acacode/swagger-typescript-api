import * as ts from "typescript/ast";

import { proposeName } from "../api/plugins.ts";
import type { Direction, Options, Raw } from "../ir.ts";
import { GenerationError } from "../ir.ts";
import type { TypeDeclaration, EnumMember, TypeImport } from "./types.ts";
import { references } from "./types.ts";

const words = /[^\p{ID_Continue}]+|_+/u;
const startsWithNumber = /^\d/u;
const uppercaseEnumKey = /^[A-Z_][A-Z0-9_]*$/u;
const validStart = /^[$_\p{ID_Start}]/u;
const numeric = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;

const capitalize = (value: string): string =>
  value.charAt(0).toUpperCase() + value.slice(1);

export const modelName = (value: string, prefix = "Type"): string => {
  const name = value.split(words).map(capitalize).join("");

  return validStart.test(name) ? name : prefix + name;
};

export const enumKey = (member: EnumMember): string => {
  const raw = member.label || String(member.value).trim();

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
  const taken = new Set(reserved);
  const next = new Map<string, number>();

  return (suggested: string): string => {
    let name = suggested;
    let suffix = next.get(suggested) ?? 1;

    while (taken.has(name)) {
      name = suggested + suffix;
      suffix += 1;
    }

    next.set(suggested, suffix);
    taken.add(name);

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

    if (JSON.stringify(input) !== JSON.stringify(output)) {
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

const checkAliases = (
  declarations: TypeDeclaration[],
  direction: Direction
): void => {
  const done = new Set<string>();
  const active = new Set<string>();
  const byId = new Map(declarations.map((item) => [item.id, item]));

  const visit = (id: string): void => {
    const declaration = byId.get(id);

    if (!declaration || done.has(id)) {
      return;
    }

    if (active.has(id)) {
      throw new GenerationError(
        "SCHEMA_ALIAS_CYCLE",
        "Schema aliases form a cycle with no enclosing object or array.",
        declaration.node.location
      );
    }

    active.add(id);

    for (const dependency of references(declaration[direction], "aliases")) {
      visit(dependency);
    }

    active.delete(id);
    done.add(id);
  };

  for (const declaration of declarations) {
    visit(declaration.id);
  }
};

export interface TypeBinding {
  identifier: string;
  direction: Direction;
  declaration: TypeDeclaration;
}

export interface TypeEnvironment {
  models: TypeBinding[];
  identifiers: Record<Direction, Map<string, string>>;
  imports: (TypeImport & { local: string })[];
}

export const bindTypes = (
  declarations: TypeDeclaration[],
  external: Map<string, TypeImport>,
  reserved: readonly string[],
  options: Options
): TypeEnvironment => {
  checkAliases(declarations, "input");
  checkAliases(declarations, "output");
  const separate = separateInputs(declarations);
  const occupied = new Set([...builtins, ...reserved]);

  const env: TypeEnvironment = {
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

    env.models.push({ identifier, direction, declaration });
    env.identifiers[direction].set(id, identifier);

    if (!separate.has(id)) {
      env.identifiers.input.set(id, identifier);
    }
  }

  for (const [id, imported] of [...external].toSorted(([a], [b]) =>
    compare(a, b)
  )) {
    const scanner = ts.createScanner(
      false,
      ts.LanguageVariant.Standard,
      imported.name
    );

    const local = unique(
      scanner.scan() === ts.SyntaxKind.Identifier
        ? imported.name
        : `Imported${modelName(imported.name)}`
    );

    env.identifiers.input.set(id, local);
    env.identifiers.output.set(id, local);
    env.imports.push({ ...imported, local });
  }

  return env;
};
