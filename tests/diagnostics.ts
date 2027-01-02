import { rm, writeFile } from "node:fs/promises";
import { dirname, join, normalize } from "node:path";

import { DiagnosticCategory, flattenDiagnosticMessage } from "typescript/async";
import type { CompilerOptions, Diagnostic } from "typescript/async";

import { active, withCompiler } from "../src/typescript.ts";

export type Rejection = readonly [code: number, span: string];

export function mark(code: number, span: string) {
  return `/*TS${code}*/${span}/*end*/`;
}

// A target must identify one exact range. Mark repeated tokens directly
// while constructing the argument, before joining the surrounding text.
export function annotate(input: string, [code, span]: Rejection) {
  const start = input.indexOf(span);

  if (!span || start === -1 || start !== input.lastIndexOf(span)) {
    throw new Error(`Expected one ${span} in ${input}`);
  }

  return input.replace(span, () => mark(code, span));
}

interface Site {
  code: number;
  end: number;
}

// Positions returned by typescript/async are UTF-16 offsets in the unmarked file.
function prepare(example: string) {
  const expected = new Map<number, Site>();
  const ranges = /\/\*TS(?<code>[1-9]\d*)\*\/(?<span>.+?)\/\*end\*\//gsu;
  let source = "";
  let previous = 0;

  for (const match of example.matchAll(ranges)) {
    const { code, span } = match.groups ?? {};

    if (span === undefined || code === undefined) {
      throw new Error("Empty diagnostic range");
    }

    source += example.slice(previous, match.index);
    expected.set(source.length, {
      code: Number(code),
      end: source.length + span.length,
    });
    source += span;
    previous = match.index + match[0].length;
  }

  source += example.slice(previous);

  if (source.includes("/*TS") || source.includes("/*end*/")) {
    throw new Error("Malformed diagnostic range");
  }

  if (
    /^[ \t]*(?:\/\/\/?|\/\*\*?|\*)[ \t]*@ts-(?:ignore|expect-error|nocheck)\b/mu.test(
      source
    )
  ) {
    throw new Error("Consumer examples must not suppress diagnostics");
  }

  return { source, expected };
}

function describe(issue: Diagnostic) {
  const line = issue.sourceLines?.[0]?.text.trim() ?? issue.fileName;
  const start = issue.startPosition;
  const location = start ? `:${start.line + 1}:${start.character + 1}` : "";
  const place = `${issue.fileName ?? "program"}${location} [${issue.pos}, ${issue.end})`;

  return `TS${issue.code} in ${line ?? "program"}\n${place}\n${flattenDiagnosticMessage(issue, "\n")}`;
}

export function assertClean(issues: readonly Diagnostic[]) {
  if (issues.length) {
    throw new Error(issues.map(describe).join("\n\n"));
  }
}

function errorIn(file: string, issue: Diagnostic) {
  const error: number = DiagnosticCategory.Error;

  return (
    issue.category === error &&
    issue.fileName !== undefined &&
    normalize(issue.fileName) === normalize(file)
  );
}

function compare(
  file: string,
  { source, expected }: ReturnType<typeof prepare>,
  semantic: readonly Diagnostic[],
  other: readonly Diagnostic[]
) {
  // Unmarked consumers may inspect raw diagnostics. A marked example
  // specifies the complete set of errors that the compiler must produce.
  if (expected.size === 0) {
    return [...other, ...semantic];
  }

  const unexpected = [...other];

  for (const issue of semantic) {
    const site = expected.get(issue.pos);

    if (
      site?.code === issue.code &&
      site.end === issue.end &&
      errorIn(file, issue)
    ) {
      expected.delete(issue.pos);
    } else {
      unexpected.push(issue);
    }
  }

  if (expected.size || unexpected.length) {
    const messages = [];

    for (const [pos, { code, end }] of expected) {
      const start = source.lastIndexOf("\n", pos - 1) + 1;
      const stop = source.indexOf("\n", end);
      const line = source.slice(start, stop === -1 ? undefined : stop).trim();
      const location = `${source.slice(0, pos).split("\n").length}:${pos - start + 1}`;
      messages.push(
        `Missing TS${code} in ${line}\n${file}:${location} [${pos}, ${end}) ${source.slice(pos, end)}`
      );
    }

    throw new Error([...messages, ...unexpected.map(describe)].join("\n\n"));
  }

  return unexpected;
}

async function project(directory: string) {
  const { fileNames, options, errors } = await active().api.parseConfigFile(
    join(directory, "tsconfig.json")
  );

  assertClean(errors);

  return { rootFiles: fileNames, compilerOptions: options };
}

export async function checkSource(
  file: string,
  example: string,
  compilerOptions?: CompilerOptions,
  extra: string[] = []
) {
  const fixture = prepare(example);
  await writeFile(file, fixture.source);

  return await withCompiler(async () => {
    const config = compilerOptions
      ? { rootFiles: [], compilerOptions }
      : await project(dirname(file));

    const rootFiles = [...new Set([...config.rootFiles, file, ...extra])];

    const snapshot = await active().api.createSnapshot({
      createPrograms: [{ ...config, rootFiles }],
    });

    try {
      const [program] = snapshot.operation.createdPrograms;

      const [options, global, syntax, semantic] = await Promise.all([
        program.getProgramDiagnostics(),
        program.getGlobalDiagnostics(),
        program.getSyntacticDiagnostics(),
        program.getSemanticDiagnostics(),
      ]);

      return compare(file, fixture, semantic, [
        ...options,
        ...global,
        ...syntax,
      ]);
    } finally {
      await snapshot.dispose();
    }
  });
}

// Reuse the same tsconfig as the preceding tsc run without leaving an invalid
// program behind for subsequent CLI checks in this temporary project.
export async function checkProject(directory: string, example: string) {
  const file = join(directory, "negative.ts");

  try {
    assertClean(await checkSource(file, example));
  } finally {
    await rm(file, { force: true });
  }
}
