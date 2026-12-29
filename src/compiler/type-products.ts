import * as ts from "typescript/ast";

import { GenerationError } from "../ir.ts";
import type { NodeRef } from "../ir.ts";
import { active, factory, walk } from "../typescript.ts";
import type { Enumeration } from "./types.ts";

export const typeProductLimit = 65_536;

interface Position {
  type: ts.TypeNode;
  scope: Projection | undefined;
  target?: Projection;
}

interface Projection {
  type: ts.TypeNode;
  uses: Set<Position>;
  positions: Map<ts.TypeNode, Position>;
  updates: Map<ts.Node, ts.Node>;
}

interface EnumUse {
  scope: Projection | undefined;
  name: string;
  ref: ts.TypeReferenceNode;
  literals: ts.TypeNode;
}

const indexSignature = null;

type Key = string | number | typeof indexSignature;

function matchFactors<T>(match: (left: T, right: T) => void) {
  const groups = new Map<Key, Map<Position, Set<T>>>();

  return (key: Key, factor: Position, value: T) => {
    const group = groups.get(key) ?? new Map<Position, Set<T>>();

    const matches =
      key === indexSignature
        ? groups.values()
        : [group, groups.get(indexSignature)];

    for (const candidates of matches) {
      for (const [other, entries] of candidates ?? []) {
        if (other !== factor) {
          for (const entry of entries) {
            match(entry, value);
          }
        }
      }
    }

    const entries = group.get(factor) ?? new Set<T>();
    group.set(factor, entries.add(value));
    groups.set(key, group);
  };
}

function elements(
  node: ts.ArrayTypeNode | ts.TupleTypeNode,
  scope: Projection | undefined
) {
  const prefix: ts.TypeNode[] = [];

  if (ts.isArrayTypeNode(node)) {
    return { prefix, rest: node.elementType, scope };
  }

  for (const item of node.elements) {
    if (ts.isRestTypeNode(item) && ts.isArrayTypeNode(item.type)) {
      return { prefix, rest: item.type.elementType, scope };
    }

    prefix.push(ts.isOptionalTypeNode(item) ? item.type : item);
  }

  return { prefix, rest: null, scope };
}

function* properties(node: ts.TypeLiteralNode) {
  for (const field of node.members) {
    if (
      ts.isPropertySignatureDeclaration(field) &&
      field.type &&
      (ts.isIdentifier(field.name) || ts.isStringLiteral(field.name))
    ) {
      yield { name: field.name.text, type: field.type };
    } else if (ts.isIndexSignatureDeclaration(field) && field.type) {
      yield { name: indexSignature, type: field.type };
    }
  }
}

// Measure the emitted projection, after container narrowing. Named unions
// distribute too, so register every declaration before following references.
export function typeProducts() {
  const aliases = new Map<string, { type: ts.TypeNode; source: NodeRef }>();
  const widths = new Map<ts.TypeNode, number>();

  const nativeEnums = new Map<
    ts.TypeNode,
    { name: string; enumeration: Enumeration }
  >();

  const reduced = new Map<ts.IntersectionTypeNode, ts.TypeNode[]>();

  function register(
    alias: ts.TypeAliasDeclaration,
    source: NodeRef,
    enumeration?: Enumeration,
    native = false
  ) {
    aliases.set(alias.name.text, { type: alias.type, source });

    if (enumeration) {
      widths.set(
        alias.type,
        enumeration.members.length + Number(enumeration.nullable)
      );

      if (native) {
        nativeEnums.set(alias.type, { name: alias.name.text, enumeration });
      }
    }
  }

  // bindTypes has already compressed transparent chains and rejected cycles.
  function resolve(type: ts.TypeNode): ts.TypeNode {
    if (ts.isParenthesizedTypeNode(type)) {
      return resolve(type.type);
    }

    if (ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName)) {
      const target = aliases.get(type.typeName.text);

      return target ? resolve(target.type) : type;
    }

    return type;
  }

  // A & (A & B) is A & B. Only descend through intersections. A union
  // or a property starts a separate set of choices.
  function reduceProduct(
    type: ts.IntersectionTypeNode,
    measure: (type: ts.TypeNode) => number
  ) {
    const seen = new Set<ts.TypeNode>();
    const parts: ts.TypeNode[] = [];
    let count = 1;

    function collect(member: ts.TypeNode): boolean {
      const target = resolve(member);

      if (seen.has(target)) {
        return false;
      }

      seen.add(target);

      if (ts.isIntersectionTypeNode(target)) {
        const start = parts.length;
        let complete = true;

        for (const part of target.types) {
          if (!collect(part)) {
            complete = false;
          }

          if (count > typeProductLimit) {
            return false;
          }
        }

        if (!complete) {
          return false;
        }

        // All factors were new. Keep the alias instead of its expansion.
        parts.length = start;
      } else {
        count *= measure(target);
      }

      parts.push(member);

      return true;
    }

    for (const member of type.types) {
      collect(member);

      if (count > typeProductLimit) {
        return typeProductLimit + 1;
      }
    }

    reduced.set(type, parts);

    return count;
  }

  function width(type: ts.TypeNode): number {
    const known = widths.get(type);

    if (known !== undefined) {
      return known;
    }

    const product = ts.isIntersectionTypeNode(type);

    if (!product && !ts.isUnionTypeNode(type)) {
      return type.kind === ts.SyntaxKind.BooleanKeyword ? 2 : 1;
    }

    let count = product ? 1 : 0;

    for (const part of new Set(type.types.map(resolve))) {
      const size = width(part);
      count = product ? count * size : count + size;

      if (count > typeProductLimit) {
        count = product ? reduceProduct(type, width) : typeProductLimit + 1;
        break;
      }
    }

    widths.set(type, count);

    return count;
  }

  function check(type: ts.Node, source: NodeRef) {
    // Array elements and object properties each have their own product.
    for (const node of walk(type)) {
      if (ts.isIntersectionTypeNode(node) && width(node) > typeProductLimit) {
        throw new GenerationError(
          "SCHEMA_EXPANSION",
          "A TypeScript intersection exceeds 65536 combinations of alternatives.",
          source.location
        );
      }
    }
  }

  function checkDeclarations() {
    for (const { type, source } of aliases.values()) {
      check(type, source);
    }
  }

  // Distinct TS enums can intersect to never even when their values overlap.
  function structuralEnums(
    names: Map<ts.Node, string>,
    updates: Map<ts.Node, ts.Node>,
    unique: (name: string) => string
  ) {
    const projected = new Map<Projection, string>();

    if (nativeEnums.size < 2) {
      return projected;
    }

    const pending: Position[][] = [];
    const seen = new Map<Position, Set<Position>>();
    const roots = new Map<ts.TypeNode, Position>();
    const projections = new Map<ts.TypeNode, Map<ts.TypeNode, Projection>>();

    function position(type: ts.TypeNode, scope?: Projection): Position {
      const positions = scope?.positions ?? roots;
      const site = positions.get(type) ?? { type, scope };
      positions.set(type, site);

      return site;
    }

    function project(site: Position, type: ts.TypeNode, other: ts.TypeNode) {
      const references =
        projections.get(site.type) ?? new Map<ts.TypeNode, Projection>();

      const projection: Projection = site.target ??
        references.get(other) ?? {
          type,
          uses: new Set(),
          positions: new Map(),
          updates: new Map(),
        };

      projection.uses.add(site);
      site.target = projection;
      references.set(other, projection);
      projections.set(site.type, references);

      return projection;
    }

    for (const type of widths.keys()) {
      if (ts.isIntersectionTypeNode(type)) {
        pending.push(type.types.map((part) => position(part)));
      }
    }

    function compare(left: Position, right: Position) {
      const previous = seen.get(left) ?? new Set<Position>();

      if (left.type !== right.type && !previous.has(right)) {
        seen.set(left, previous.add(right));
        pending.push([left, right]);
      }
    }

    function redirect(
      ref: ts.TypeNode,
      scope: Projection | undefined,
      name: string
    ) {
      if (scope && !projected.has(scope)) {
        projected.set(scope, unique("IntersectionPart"));
      }

      (scope?.updates ?? updates).set(
        ref,
        factory.createTypeReferenceNode(name)
      );
    }

    function replace({ name, ref, scope, literals }: EnumUse) {
      if (!(scope?.updates ?? updates).has(ref)) {
        const id = names.get(literals) ?? unique(`${name}Value`);
        names.set(literals, id);
        redirect(ref, scope, id);
      }
    }

    function* alternatives(factor: Position, other: ts.TypeNode) {
      const choices = new Set([factor]);

      for (const site of choices) {
        const { type, scope } = site;

        if (ts.isParenthesizedTypeNode(type)) {
          choices.add(position(type.type, scope));
        } else if (
          ts.isIntersectionTypeNode(type) ||
          ts.isUnionTypeNode(type)
        ) {
          for (const part of type.types) {
            choices.add(position(part, scope));
          }
        } else if (ts.isTypeReferenceNode(type)) {
          const target = resolve(type);
          const native = nativeEnums.get(target);

          if (native) {
            yield { ...native, ref: type, scope, literals: target };
          } else if (target !== type) {
            choices.add(position(target, project(site, target, other)));
          }
        } else if (ts.isTypeLiteralNode(type)) {
          for (const field of properties(type)) {
            yield { name: field.name, field: position(field.type, scope) };
          }
        } else if (ts.isArrayTypeNode(type) || ts.isTupleTypeNode(type)) {
          yield elements(type, scope);
        }
      }
    }

    function compareItems(
      left: ReturnType<typeof elements>,
      right: ReturnType<typeof elements>
    ) {
      const length = Math.max(left.prefix.length, right.prefix.length);

      for (let index = 0; index <= length; index += 1) {
        const a = left.prefix[index] ?? left.rest;
        const b = right.prefix[index] ?? right.rest;

        if (a && b) {
          compare(position(a, left.scope), position(b, right.scope));
        }
      }
    }

    function match(parts: Position[]) {
      const field = matchFactors<Position>(compare);
      const array = matchFactors(compareItems);

      const member = matchFactors<EnumUse>((left, right) => {
        if (left.name !== right.name) {
          replace(left);
          replace(right);
        }
      });

      for (const [index, part] of parts.entries()) {
        const other = parts.length === 2 ? parts[1 - index] : undefined;

        for (const entry of alternatives(part, other?.type ?? part.type)) {
          if ("field" in entry) {
            field(entry.name, part, entry.field);
          } else if ("prefix" in entry) {
            array(0, part, entry);
          } else {
            for (const { value } of entry.enumeration.members) {
              member(value, part, entry);
            }
          }
        }
      }
    }

    for (const parts of pending) {
      match(parts);
    }

    for (const [projection, name] of projected) {
      for (const { type, scope } of projection.uses) {
        redirect(type, scope, name);
      }
    }

    return projected;
  }

  // TypeScript distributes before it can remove duplicates. Emit the same
  // factors we measured, naming extracted terms so recursive fields stay finite.
  function simplify(
    statements: ts.Statement[],
    unique: (name: string) => string
  ) {
    const names = new Map<ts.Node, string>();
    const updates = new Map<ts.Node, ts.Node>();
    const projected = structuralEnums(names, updates, unique);

    if (reduced.size + updates.size === 0) {
      return statements;
    }

    const { emitContext } = active();

    for (const [type, parts] of reduced) {
      const direct = new Set(type.types);

      for (const part of parts) {
        if (
          !direct.has(part) &&
          !ts.isTypeReferenceNode(part) &&
          !names.has(part)
        ) {
          names.set(part, unique("IntersectionPart"));
        }
      }

      updates.set(type, factory.createIntersectionTypeNode(parts));
    }

    const updated = (node: ts.Node) => updates.get(node) ?? node;

    function rewrite(root: ts.Node, changes: Map<ts.Node, ts.Node>) {
      const nodes = [...walk(root)];

      if (!nodes.some((node) => changes.has(node) || names.has(node))) {
        return;
      }

      function substitute(node: ts.Node) {
        const name = names.get(node);

        return name === undefined
          ? (changes.get(node) ?? updated(node))
          : factory.createTypeReferenceNode(name);
      }

      for (const node of nodes.toReversed()) {
        const next = ts.visitEachChild(
          changes.get(node) ?? updated(node),
          substitute
        );

        if (node !== next) {
          const docs = emitContext.getSyntheticLeadingComments(node);

          if (docs) {
            emitContext.setSyntheticLeadingComments(next, [...docs]);
          }

          changes.set(node, next);
        }
      }
    }

    for (const [{ type, updates: local }, name] of projected) {
      rewrite(type, local);
      names.set(local.get(type) ?? type, name);
    }

    for (const statement of statements) {
      rewrite(statement, updates);
    }

    return [
      ...Array.from(names, ([type, name]) =>
        factory.createTypeAliasDeclaration(
          undefined,
          factory.createIdentifier(name),
          undefined,
          ts.visitNode(type, updated, ts.isTypeNode)
        )
      ),
      ...statements.map((statement) =>
        ts.visitNode(statement, updated, ts.isStatement)
      ),
    ];
  }

  return { register, checkDeclarations, check, simplify };
}
