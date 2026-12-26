import * as ts from "typescript/ast";

import { GenerationError } from "../ir.ts";
import type { NodeRef } from "../ir.ts";
import { active, factory, walk } from "../typescript.ts";
import type { Enumeration } from "./types.ts";

const limit = 65_536;

// Measure the emitted projection, after container narrowing. Named unions
// distribute too, so register every declaration before following references.
export function typeProducts() {
  const aliases = new Map<string, { type: ts.TypeNode; source: NodeRef }>();
  const widths = new Map<ts.TypeNode, number>();
  const nativeEnums = new Map<string, Enumeration>();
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
        nativeEnums.set(alias.name.text, enumeration);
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

          if (count > limit) {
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

      if (count > limit) {
        return limit + 1;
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

      if (count > limit) {
        count = product ? reduceProduct(type, width) : limit + 1;
        break;
      }
    }

    widths.set(type, count);

    return count;
  }

  function check(type: ts.Node, source: NodeRef) {
    // Array elements and object properties each have their own product.
    for (const node of walk(type)) {
      if (ts.isIntersectionTypeNode(node) && width(node) > limit) {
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

  function overlappingEnums(names: Iterable<string>) {
    const previous = new Map<string | number, string>();
    const overlapping = new Set<string>();

    for (const name of names) {
      for (const { value } of nativeEnums.get(name)?.members ?? []) {
        const first = previous.get(value);

        if (first !== undefined && first !== name) {
          overlapping.add(first);
          overlapping.add(name);
        }

        previous.set(value, name);
      }
    }

    return overlapping;
  }

  // Walk each alias once. Join connected intersections by moving only the
  // smaller group, so recursive and shared models do not restart the walk.
  function intersectionGroups() {
    const owners = new Map<ts.Node, Set<ts.Node>>();

    function merge(a: Set<ts.Node>, b: Set<ts.Node>) {
      if (a === b) {
        return a;
      }

      const [small, large] = a.size < b.size ? [a, b] : [b, a];

      for (const node of small) {
        large.add(node);
        owners.set(node, large);
      }

      return large;
    }

    for (const type of widths.keys()) {
      if (
        !ts.isIntersectionTypeNode(type) ||
        owners.has(type) ||
        type.types.filter((part) => part.kind !== ts.SyntaxKind.ObjectKeyword)
          .length < 2
      ) {
        continue;
      }

      const pending = new Set<ts.Node>([type]);
      let group = new Set<ts.Node>();

      for (const node of pending) {
        const previous = owners.get(node);

        if (previous) {
          group = merge(previous, group);
          continue;
        }

        owners.set(node, group);
        group.add(node);

        if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
          const alias = aliases.get(node.typeName.text);

          if (alias && !nativeEnums.has(node.typeName.text)) {
            pending.add(alias.type);
          }
        }

        node.forEachChild((child) => {
          pending.add(child);
        });
      }
    }

    return new Set(owners.values());
  }

  // Distinct TS enums can intersect to never, even when their values overlap.
  // Restrict structural aliases to references in the same connected group.
  function structuralEnums(
    names: Map<ts.Node, string>,
    updates: Map<ts.Node, ts.Node>,
    unique: (name: string) => string
  ) {
    if (nativeEnums.size < 2) {
      return;
    }

    for (const group of intersectionGroups()) {
      const refs = new Map<string, ts.TypeReferenceNode[]>();

      for (const node of group) {
        if (
          ts.isTypeReferenceNode(node) &&
          ts.isIdentifier(node.typeName) &&
          nativeEnums.has(node.typeName.text)
        ) {
          const name = node.typeName.text;
          const uses = refs.get(name) ?? [];
          uses.push(node);
          refs.set(name, uses);
        }
      }

      for (const name of overlappingEnums(refs.keys())) {
        const alias = aliases.get(name);

        if (alias) {
          const id = names.get(alias.type) ?? unique(`${name}Value`);
          names.set(alias.type, id);

          for (const ref of refs.get(name) ?? []) {
            updates.set(ref, factory.createTypeReferenceNode(id));
          }
        }
      }
    }
  }

  // TypeScript distributes before it can remove duplicates. Emit the same
  // factors we measured, naming extracted terms so recursive fields stay finite.
  function simplify(
    statements: ts.Statement[],
    unique: (name: string) => string
  ) {
    const names = new Map<ts.Node, string>();
    const updates = new Map<ts.Node, ts.Node>();
    structuralEnums(names, updates, unique);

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

    function substitute(node: ts.Node) {
      const name = names.get(node);

      return name === undefined
        ? updated(node)
        : factory.createTypeReferenceNode(name);
    }

    // Rewrite children before their parents, including references inside
    // an extracted term. Synthetic documentation belongs to the original node.
    for (const statement of statements) {
      const nodes = [...walk(statement)];

      if (!nodes.some((node) => updates.has(node) || names.has(node))) {
        continue;
      }

      for (const node of nodes.toReversed()) {
        const next = ts.visitEachChild(updated(node), substitute);

        if (node !== next) {
          const docs = emitContext.getSyntheticLeadingComments(node);

          if (docs) {
            emitContext.setSyntheticLeadingComments(next, [...docs]);
          }

          updates.set(node, next);
        }
      }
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
