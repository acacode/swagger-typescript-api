import * as ts from "typescript/ast";

import { GenerationError } from "../ir.ts";
import type { NodeRef } from "../ir.ts";
import { active, factory, walk } from "../typescript.ts";
import type { Enumeration } from "./types.ts";

const limit = 65_536;

interface EnumUse {
  name: string;
  ref: ts.TypeReferenceNode;
}

// Index equal property names or enum values by their intersection factor.
// Choices within one union belong to the same factor and never meet.
function matchFactors<T>(match: (left: T, right: T) => void) {
  const groups = new Map<string | number, Map<ts.TypeNode, Set<T>>>();

  return (key: string | number, factor: ts.TypeNode, value: T) => {
    const group = groups.get(key) ?? new Map<ts.TypeNode, Set<T>>();

    for (const [other, entries] of group) {
      if (other !== factor) {
        for (const entry of entries) {
          match(entry, value);
        }
      }
    }

    const entries = group.get(factor) ?? new Set<T>();
    group.set(factor, entries.add(value));
    groups.set(key, group);
  };
}

function* properties(node: ts.TypeLiteralNode) {
  for (const field of node.members) {
    if (
      ts.isPropertySignatureDeclaration(field) &&
      field.type &&
      (ts.isIdentifier(field.name) || ts.isStringLiteral(field.name))
    ) {
      yield { name: field.name.text, type: field.type };
    }
  }
}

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

  // Follow aliases at this level. A property starts a new intersection
  // only if it also occurs in another factor.
  function* alternatives(factor: ts.TypeNode) {
    const pending = new Set([factor]);

    for (const node of pending) {
      if (ts.isParenthesizedTypeNode(node)) {
        pending.add(node.type);
      } else if (ts.isIntersectionTypeNode(node) || ts.isUnionTypeNode(node)) {
        for (const part of node.types) {
          pending.add(part);
        }
      } else if (
        ts.isTypeReferenceNode(node) &&
        ts.isIdentifier(node.typeName)
      ) {
        const name = node.typeName.text;
        const alias = aliases.get(name);

        if (nativeEnums.has(name)) {
          yield { name, ref: node };
        } else if (alias) {
          pending.add(alias.type);
        }
      } else if (ts.isTypeLiteralNode(node)) {
        yield* properties(node);
      }
    }
  }

  // Distinct TS enums can intersect to never, even when their values overlap.
  // Only compare references at the same position in different factors.
  function structuralEnums(
    names: Map<ts.Node, string>,
    updates: Map<ts.Node, ts.Node>,
    unique: (name: string) => string
  ) {
    if (nativeEnums.size < 2) {
      return;
    }

    const pending: (readonly ts.TypeNode[])[] = [];
    const seen = new Map<ts.TypeNode, Set<ts.TypeNode>>();

    for (const type of widths.keys()) {
      if (ts.isIntersectionTypeNode(type)) {
        pending.push(type.types);
      }
    }

    function compare(left: ts.TypeNode, right: ts.TypeNode) {
      const previous = seen.get(left) ?? new Set<ts.TypeNode>();

      if (left !== right && !previous.has(right)) {
        seen.set(left, previous.add(right));
        pending.push([left, right]);
      }
    }

    function replace({ name, ref }: EnumUse) {
      const alias = aliases.get(name);

      if (alias && !updates.has(ref)) {
        const id = names.get(alias.type) ?? unique(`${name}Value`);
        names.set(alias.type, id);
        updates.set(ref, factory.createTypeReferenceNode(id));
      }
    }

    for (const parts of pending) {
      const field = matchFactors<ts.TypeNode>(compare);

      const member = matchFactors<EnumUse>((left, right) => {
        if (left.name !== right.name) {
          replace(left);
          replace(right);
        }
      });

      for (const part of parts) {
        for (const entry of alternatives(part)) {
          if ("type" in entry) {
            field(entry.name, part, entry.type);
          } else {
            for (const { value } of nativeEnums.get(entry.name)?.members ??
              []) {
              member(value, part, entry);
            }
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
