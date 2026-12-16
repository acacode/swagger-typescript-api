import * as ts from "typescript/ast";

import { fetchSource } from "../assets.ts" with { type: "macro" };
import type { RuntimeCodecs } from "../runtime/fetch.ts";
import { mediaType } from "../runtime/media.ts";
import type { OperationDescriptor } from "../runtime/types.ts";
import * as compilerApi from "../typescript.ts";

const source = fetchSource();

export const caseTypes = [
  "HttpCase",
  "Decoded",
  "ParsedEvent",
  "ServerEvent",
  "SequenceItems",
];

type Operation = OperationDescriptor<unknown, unknown>;

function accepts(pattern: string, concrete: string) {
  const type = mediaType(pattern);

  return (
    type === concrete ||
    type === `${concrete.split("/", 1)[0]}/*` ||
    type === "*/*"
  );
}

function selectCodecs(operations: Operation[]) {
  const requests = operations.flatMap(({ body }) => body?.media ?? []);

  const responses = operations.flatMap(({ responses: cases }) =>
    cases.flatMap(({ media }) => media)
  );

  const required = {
    wholeQuery: operations.some(({ parameters }) =>
      parameters.some((parameter) => parameter.in === "querystring")
    ),
    sequenceRequest: requests.some((media) => media.sequence),
    orderedRequest: requests.some((media) => media.ordered),
    multipartRequest: requests.some((media) => media.form),
    urlFormRequest: requests.some(({ type }) =>
      accepts(type, "application/x-www-form-urlencoded")
    ),
    readMultipart: responses.some(
      (media) => !media.ordered && accepts(media.type, "multipart/form-data")
    ),
    decodeUrlForm: responses.some((media) => media.urlEncoded),
    readOrdered: responses.some((media) => media.ordered),
    readRecords: responses.some((media) => media.sequence ?? media.events),
  } satisfies Record<keyof RuntimeCodecs, boolean>;

  return Object.entries(required).flatMap(([name, enabled]) =>
    enabled ? [name] : []
  );
}

// A member name such as codecs.readMultipart does not bind the implementation.
function references(root: ts.Node) {
  const names = new Set<string>();
  const pending: ts.Node[] = [];

  for (let node: ts.Node | undefined = root; node; node = pending.pop()) {
    if (ts.isIdentifier(node)) {
      const { parent } = node;

      if (
        (ts.isPropertyAccessExpression(parent) ||
          ts.isPropertySignatureDeclaration(parent) ||
          ts.isPropertyAssignment(parent)) &&
        parent.name === node
      ) {
        continue;
      }

      names.add(node.text);
    } else {
      node.forEachChild((child) => {
        pending.push(child);
      });
    }
  }

  return names;
}

async function validatorReferences(validators: string) {
  if (!validators) {
    return new Set<string>();
  }

  const lease = await compilerApi
    .active()
    .api.createSourceFile("validators.ts", validators);

  try {
    return references(lease.sourceFile);
  } finally {
    await lease.dispose();
  }
}

function binding(statement: ts.Statement) {
  if (ts.isVariableStatement(statement)) {
    const [declaration] = statement.declarationList.declarations;

    if (
      declaration &&
      ts.isIdentifier(declaration.name) &&
      statement.declarationList.declarations.length === 1
    ) {
      return declaration.name.text;
    }
  }

  if (
    ts.isTypeAliasDeclaration(statement) ||
    ts.isInterfaceDeclaration(statement)
  ) {
    return statement.name.text;
  }

  if (
    (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
    statement.name
  ) {
    return statement.name.text;
  }

  throw new TypeError("Expected one named declaration per runtime statement");
}

function extract(file: ts.SourceFile) {
  const cases: string[] = [];

  const publicTypes = [
    "SecurityRequirement",
    "SecurityScheme",
    "SecurityContext",
    "Credentials",
    "ClientOptions",
    "CallOptions",
    ...caseTypes,
  ];

  const dependencies = new Map<string, Set<string>>();

  // Local imports disappear when the runtime modules share one output file.
  const statements = file.statements
    .filter((statement) => !ts.isImportDeclaration(statement))
    .map((statement) => {
      const name = binding(statement);
      const edges = dependencies.get(name) ?? new Set<string>();
      dependencies.set(name, edges);

      if (name === "codecs") {
        edges.add("RuntimeCodecs");
      } else {
        for (const target of references(statement)) {
          edges.add(target);
        }
      }

      if (caseTypes.includes(name)) {
        cases.push(statement.getText(file));
      }

      const text = statement.getFullText(file);
      const offset = statement.getStart(file) - statement.pos;
      const internal = name !== "request" && !publicTypes.includes(name);

      return {
        name,
        text:
          internal && text.startsWith("export ", offset)
            ? text.slice(0, offset) + text.slice(offset + "export ".length)
            : text,
      };
    });

  async function select(operations: Operation[], validators: string) {
    const codecs = selectCodecs(operations);
    const used = await validatorReferences(validators);

    if (operations.length) {
      used.add("request");
    }

    for (const name of [...codecs, ...publicTypes]) {
      used.add(name);
    }

    for (const name of used) {
      for (const dep of dependencies.get(name) ?? []) {
        used.add(dep);
      }
    }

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
    bindings: [...dependencies.keys()],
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
