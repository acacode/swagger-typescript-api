import * as ts from "typescript/ast";

import type { Success } from "../../src/index.ts";
import { active, walk } from "../../src/typescript.ts";

export interface Route {
  key: string;
  group: string;
  name: string;
  parameters: unknown;
}

export interface Surface {
  types: Map<string, string>;
  operations: Map<string, { signature: string; serialization: string }>;
}

interface Failure {
  code: string;
  detail: string;
}

export type Result = Surface | Failure;

function declarations(source: ts.SourceFile, types: Surface["types"]) {
  for (const node of source.statements) {
    if (
      ts.isTypeAliasDeclaration(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isEnumDeclaration(node)
    ) {
      types.set(node.name.text, node.getText());
    } else if (ts.isVariableStatement(node)) {
      // Const enums in the current generator have both a type and a value.
      for (const value of node.declarationList.declarations) {
        types.set(`const ${value.name.getText()}`, node.getText());
      }
    } else if (ts.isExportDeclaration(node)) {
      types.set(
        `exports ${node.moduleSpecifier?.getText()} ${node.isTypeOnly ? "types" : "values"}`,
        node.getText()
      );
    }
  }
}

function operationKey(descriptor: ts.ObjectLiteralExpression) {
  const fields = new Map<string, string>();

  for (const prop of descriptor.properties) {
    if (ts.isPropertyAssignment(prop) && ts.isStringLiteral(prop.initializer)) {
      fields.set(prop.name.getText(), prop.initializer.text);
    }
  }

  return `${fields.get("method")} ${fields.get("path")}`;
}

function requestMethod(source: ts.SourceFile, field: ts.Node) {
  if (!ts.isPropertyAssignment(field) && !ts.isPropertyDeclaration(field)) {
    return null;
  }

  const method = field.initializer;

  if (
    !method ||
    !ts.isArrowFunction(method) ||
    !ts.isCallExpression(method.body)
  ) {
    return null;
  }

  const call = method.body;
  const target = call.expression.getText();

  if (target !== "this.request" && target !== "runtime.request") {
    return null;
  }

  const descriptor = call.arguments[target === "runtime.request" ? 1 : 0];

  if (!descriptor || !ts.isObjectLiteralExpression(descriptor)) {
    throw new Error("Expected a generated request descriptor");
  }

  const args = source.text.slice(method.getStart(), call.getStart()).trim();
  const types = call.typeArguments?.map((type) => type.getText()).join(", ");

  const name = ts.isStringLiteral(field.name)
    ? field.name.text
    : field.name.getText();

  const wire = descriptor
    .getText()
    .replaceAll(/runtime\.(?<kind>v|decode)\d+\b/gu, "runtime.$<kind>");

  return {
    name,
    args,
    types,
    wire,
    key: operationKey(descriptor),
    position: field.pos,
  };
}

function calls(source: ts.SourceFile) {
  const methods = [];

  for (const field of walk(source)) {
    const method = requestMethod(source, field);

    if (method) {
      methods.push(method);
    }
  }

  return methods.toSorted((a, b) => a.position - b.position);
}

// Legacy templates print the ungrouped routes, then each group in order.
// A modern group has its own file. Match it by its actual method and path.
export async function surface(
  files: Success["files"],
  routes: Route[],
  legacy: boolean
): Promise<Surface> {
  const types: Surface["types"] = new Map();
  const operations: Surface["operations"] = new Map();
  const byKey = new Map(routes.map((route) => [route.key, route]));
  let index = 0;

  for (const { path, content } of files) {
    if (path === "runtime.ts") {
      continue;
    }

    await using lease = await active().api.createSourceFile(path, content);
    const { sourceFile } = lease;

    if (legacy || path === "contracts.ts" || path === "index.ts") {
      declarations(sourceFile, types);
    }

    for (const method of calls(sourceFile)) {
      const route = legacy ? routes[index] : byKey.get(method.key);

      if (!route || route.name !== method.name) {
        throw new Error(
          `Cannot match generated method ${method.name} with route ${route?.key}`
        );
      }

      const signature = `${route.group}.${method.name} ${method.args} request<${method.types}>`;
      const serialization = `${JSON.stringify(route.parameters)}\n${method.wire}`;
      operations.set(route.key, { signature, serialization });
      index += 1;
    }
  }

  if (index !== routes.length || operations.size !== index) {
    throw new Error(
      `Expected ${routes.length} unique operations, inspected ${operations.size}`
    );
  }

  return { types, operations };
}
