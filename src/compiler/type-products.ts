import * as ts from "typescript/ast";

import { GenerationError } from "../ir.ts";
import type { NodeRef } from "../ir.ts";
import { walk } from "../typescript.ts";
import type { Enumeration } from "./types.ts";

const limit = 65_536;

// Measure the emitted projection, after container narrowing. Named unions
// distribute too, so register every declaration before following references.
export function typeProducts() {
  const aliases = new Map<string, { type: ts.TypeNode; source: NodeRef }>();
  const widths = new Map<ts.TypeNode, number>();

  function register(
    alias: ts.TypeAliasDeclaration,
    source: NodeRef,
    enumeration?: Enumeration
  ) {
    aliases.set(alias.name.text, { type: alias.type, source });

    if (enumeration) {
      widths.set(
        alias.type,
        enumeration.members.length + Number(enumeration.nullable)
      );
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
        count = limit + 1;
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

  return { register, checkDeclarations, check };
}
