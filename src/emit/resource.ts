import * as ts from "typescript/ast";

import { fetchSource } from "../assets.ts" with { type: "macro" };
import * as compilerApi from "../typescript.ts";

const source = fetchSource();

export const caseTypes = [
  "HttpCase",
  "Decoded",
  "ServerEvent",
  "SequenceItems",
];

function extract(file: ts.SourceFile) {
  const bindings: string[] = [];
  const cases: string[] = [];
  const publicTypes: string[] = [];

  for (const statement of file.statements) {
    if (
      ts.isTypeAliasDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement)
    ) {
      const name = statement.name.text;
      bindings.push(name);

      if (caseTypes.includes(name)) {
        cases.push(statement.getText(file));
      }

      const exported =
        statement.modifiers?.some(
          (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword
        ) === true &&
        ![
          "ParameterDescriptor",
          "OperationDescriptor",
          "MultipartDescriptor",
          "MultipartSequence",
          "FormEncodings",
        ].includes(name);

      if (exported) {
        publicTypes.push(name);
      }
    }

    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        bindings.push(declaration.name.getText(file));
      }
    }

    if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement)) &&
      statement.name
    ) {
      bindings.push(statement.name.text);
    }
  }

  return {
    source,
    bindings,
    cases: cases.join("\n"),
    publicTypes,
  };
}

let cached: ReturnType<typeof extract> | undefined;

export async function loadRuntime() {
  if (cached) {
    return cached;
  }

  const lease = await compilerApi
    .active()
    .api.createSourceFile("runtime.ts", source);

  try {
    cached = extract(lease.sourceFile);

    return cached;
  } finally {
    await lease.dispose();
  }
}
