import { AsyncLocalStorage } from "node:async_hooks";

import * as ts from "typescript/ast";
import * as nodes from "typescript/ast/factory";
import { API } from "typescript/async";
import type { EmitContext } from "typescript/async";

import { isString, scalarText } from "./runtime/validation.ts";

// Each generation owns the compiler process and its synthetic comments until emission finishes.
const scope = new AsyncLocalStorage<{ api: API; emitContext: EmitContext }>();

export function active() {
  const ctx = scope.getStore();

  if (!ctx) {
    throw new Error("Missing compiler scope");
  }

  return ctx;
}

export async function withCompiler<T>(execute: () => Promise<T>) {
  const api = new API();

  try {
    return await scope.run(
      { api, emitContext: api.printer.createEmitContext() },
      execute
    );
  } finally {
    await api.close();
  }
}

export async function print(node: ts.Node) {
  const { api, emitContext } = active();

  return await api.printer.printNode(node, { emitContext });
}

// One schema level can produce several nested TypeScript nodes. Keep the
// traversal off the call stack even at the source document's depth limit.
export function* walk(root: ts.Node) {
  const pending: ts.Node[] = [];

  for (let node: ts.Node | undefined = root; node; node = pending.pop()) {
    yield node;

    node.forEachChild((child) => {
      pending.push(child);
    });
  }
}

export function addSyntheticLeadingComment<T extends ts.Node>(
  node: T,
  kind: ts.CommentKind,
  text: string,
  newLine: boolean
) {
  active().emitContext.addSyntheticLeadingComment(
    node,
    kind,
    text,
    newLine,
    false
  );

  return node;
}

const id = nodes.createIdentifier;

export const factory = {
  ...nodes,
  createPropertySignature: nodes.createPropertySignatureDeclaration,
  createIndexSignature: nodes.createIndexSignatureDeclaration,
  createModifier: nodes.createToken,
  createTrue: () => nodes.createKeywordExpression(ts.SyntaxKind.TrueKeyword),
  createFalse: () => nodes.createKeywordExpression(ts.SyntaxKind.FalseKeyword),
  createNull: () => nodes.createKeywordExpression(ts.SyntaxKind.NullKeyword),
  createStringLiteral: (value: string) =>
    nodes.createStringLiteral(value, ts.TokenFlags.None),
  createNumericLiteral: (value: number) =>
    nodes.createNumericLiteral(scalarText(value), ts.TokenFlags.None),
  createTypeReferenceNode: (
    name: string | ts.QualifiedName,
    params?: ts.TypeNode[]
  ) => nodes.createTypeReferenceNode(isString(name) ? id(name) : name, params),
  createPropertyAssignment: (name: ts.PropertyName, value: ts.Expression) =>
    nodes.createPropertyAssignment(
      undefined,
      name,
      undefined,
      undefined,
      value
    ),
};
