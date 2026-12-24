import { resolve } from "node:path";

import * as ts from "typescript/ast";
import { createFileSystem } from "typescript/fs";

import { fetchSource } from "../assets.ts" with { type: "macro" };
import type { RuntimeCodecs } from "../runtime/fetch.ts";
import { acceptsMedia } from "../runtime/media.ts";
import type { OperationDescriptor } from "../runtime/types.ts";
import * as compilerApi from "../typescript.ts";

const source = fetchSource();

const caseTypes = [
  "HttpCase",
  "Decoded",
  "ParsedEvent",
  "ServerEvent",
  "SequenceItems",
];

export const contractTypes = [
  ...caseTypes,
  "TextValue",
  "FormQuery",
  "FormFields",
  "MultipartItems",
  "StyledParameter",
  "RequestContent",
];

type Operation = OperationDescriptor<unknown, unknown>;

function selectCodecs(operations: Operation[]) {
  const requests = operations.flatMap(({ body }) => body?.media ?? []);

  const responses = operations.flatMap(({ responses: cases }) =>
    cases.flatMap(({ media }) => media)
  );

  const required = {
    parseYaml: responses.some((media) => media.yaml),
    wholeQuery: operations.some(({ parameters }) =>
      parameters.some((parameter) => parameter.in === "querystring")
    ),
    sequenceRequest: requests.some((media) => media.sequence),
    orderedRequest: requests.some((media) => media.ordered),
    multipartRequest: requests.some((media) => media.form),
    urlFormRequest: requests.some(({ type }) =>
      acceptsMedia(type, "application/x-www-form-urlencoded")
    ),
    readMultipart: responses.some(
      (media) =>
        !media.ordered && acceptsMedia(media.type, "multipart/form-data")
    ),
    decodeUrlForm: responses.some((media) => media.urlEncoded),
    readOrdered: responses.some((media) => media.ordered),
    readRecords: responses.some((media) => media.sequence ?? media.events),
  } satisfies Record<keyof RuntimeCodecs, boolean>;

  return Object.entries(required).flatMap(([name, enabled]) =>
    enabled ? [name] : []
  );
}

function binding(statement: ts.Statement) {
  if (ts.isVariableStatement(statement)) {
    const [declaration] = statement.declarationList.declarations;

    if (
      declaration &&
      ts.isIdentifier(declaration.name) &&
      statement.declarationList.declarations.length === 1
    ) {
      return declaration.name;
    }
  }

  if (
    ts.isTypeAliasDeclaration(statement) ||
    ts.isInterfaceDeclaration(statement)
  ) {
    return statement.name;
  }

  if (
    (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
    statement.name
  ) {
    return statement.name;
  }

  throw new TypeError("Expected one named declaration per runtime statement");
}

function collectUses(
  statements: readonly ts.Statement[],
  declarations: ts.Identifier[],
  external: readonly string[]
) {
  const names = new Set([...external, ...declarations.map((id) => id.text)]);
  const edges = new Map<string, Set<string>>();
  const roots = new Set<string>();
  const uses = new Map<ts.Identifier, Set<string>>();

  for (const [index, statement] of statements.entries()) {
    const owner = declarations[index]?.text;

    const targets =
      owner === undefined ? roots : (edges.get(owner) ?? new Set<string>());

    if (owner !== undefined) {
      edges.set(owner, targets);
    }

    for (const node of compilerApi.walk(statement)) {
      if (
        ts.isIdentifier(node) &&
        names.has(node.text) &&
        node.text !== owner
      ) {
        uses.set(node, targets);
      }
    }
  }

  return { edges, roots, uses };
}

// Bind the combined runtime once. For validators the same pass resolves only
// imports from that runtime, so locals never pull in an unrelated declaration.
async function references(text: string, imports?: readonly string[]) {
  const path = resolve("runtime.ts");
  const external = imports ?? ["z"];
  const code = `import { ${external.join(",")} } from "runtime";\n${text}`;

  const snapshot = await compilerApi.active().api.createSnapshot({
    fileSystem: createFileSystem([[path, code]]),
    createPrograms: [
      {
        rootFiles: [path],
        compilerOptions: { noLib: true, noResolve: true, types: [] },
      },
    ],
  });

  try {
    const [program] = snapshot.operation.createdPrograms;
    const checker = snapshot.getProject(program.id)?.checker;
    const file = await program.getSourceFile(path);

    if (!file || !checker) {
      throw new Error("Missing runtime bindings");
    }

    const statements = file.statements.slice(1);
    const declarations = imports ? [] : statements.map(binding);

    const { edges, roots, uses } = collectUses(
      statements,
      declarations,
      external
    );

    const identifiers = [...uses.keys()];

    const symbols = await checker.getSymbolAtLocation([
      ...declarations,
      ...identifiers,
    ]);

    const top = new Set(symbols.slice(0, declarations.length));

    for (const [index, node] of identifiers.entries()) {
      const symbol = ts.isShorthandPropertyAssignment(node.parent)
        ? await checker.getShorthandAssignmentValueSymbol(node.parent)
        : symbols[declarations.length + index];

      if (
        symbol &&
        (top.has(symbol) ||
          (symbol.declarations.length === 1 &&
            symbol.declarations[0]?.kind === ts.SyntaxKind.ImportSpecifier))
      ) {
        uses.get(node)?.add(node.text);
      }
    }

    return { edges, roots };
  } finally {
    await snapshot.dispose();
  }
}

async function extract(file: ts.SourceFile) {
  const publicTypes = [
    "SecurityRequirement",
    "SecurityScheme",
    "SecurityContext",
    "Credentials",
    "ClientOptions",
    "CallOptions",
    ...caseTypes,
  ];

  // Local imports disappear when the runtime modules share one output file.
  const statements = file.statements
    .filter((statement) => !ts.isImportDeclaration(statement))
    .map((statement) => {
      const name = binding(statement).text;

      const text = statement.getFullText(file);
      const offset = statement.getStart(file) - statement.pos;

      const internal =
        name !== "request" &&
        !publicTypes.includes(name) &&
        !contractTypes.includes(name);

      return {
        name,
        declaration: text.slice(offset),
        text:
          internal && text.startsWith("export ", offset)
            ? text.slice(0, offset) + text.slice(offset + "export ".length)
            : text,
      };
    });

  const { edges: dependencies } = await references(
    statements.map(({ text }) => text).join("\n")
  );

  dependencies.set("codecs", new Set(["RuntimeCodecs"]));
  const bindings = [...dependencies.keys()];

  function includeDependencies(used: Set<string>) {
    for (const name of used) {
      for (const dep of dependencies.get(name) ?? []) {
        used.add(dep);
      }
    }
  }

  function standalone(contracts: string[]) {
    const used = new Set([...caseTypes, ...contracts]);
    includeDependencies(used);

    return statements
      .filter(({ name }) => used.has(name))
      .map(({ name, declaration }) =>
        caseTypes.includes(name)
          ? declaration
          : declaration.replace(/^export /u, "")
      )
      .join("\n");
  }

  async function select(
    operations: Operation[],
    validators: string,
    contracts: string[] = []
  ) {
    const codecs = selectCodecs(operations);

    const { roots: used } = validators
      ? await references(validators, ["z", ...bindings])
      : { roots: new Set<string>() };

    if (operations.length) {
      used.add("request");
    }

    for (const name of [...codecs, ...publicTypes, ...contracts]) {
      used.add(name);
    }

    includeDependencies(used);

    const declarations = statements
      .flatMap(({ name, text }) => {
        if (!used.has(name)) {
          return [];
        }

        return name === "codecs"
          ? [
              `\nconst codecs: Partial<RuntimeCodecs> = { ${codecs.join(", ")} };\n`,
            ]
          : [text];
      })
      .join("")
      .trim();

    return used.has("z")
      ? `import * as z from "zod/mini";\n\n${declarations}`
      : declarations;
  }

  return {
    select,
    bindings,
    standalone,
    publicTypes,
  };
}

async function readRuntime() {
  const lease = await compilerApi
    .active()
    .api.createSourceFile("runtime.ts", source);

  try {
    return await extract(lease.sourceFile);
  } finally {
    await lease.dispose();
  }
}

let cached: ReturnType<typeof readRuntime> | null = null;

export async function loadRuntime() {
  if (cached) {
    return await cached;
  }

  cached = readRuntime();

  try {
    return await cached;
  } catch (error) {
    cached = null;
    throw error;
  }
}
