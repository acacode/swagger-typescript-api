import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  ModuleKind,
  ModuleResolutionKind,
  ScriptTarget,
} from "typescript/async";

import * as Sta from "../src/index.ts";
import { assertClean, checkSource } from "./diagnostics.ts";
import { temporaryClientDirectory } from "./temporary.ts";

export async function writeClient(result: Sta.Success) {
  const directory = await temporaryClientDirectory();
  await Sta.write(result, { directory });

  return directory;
}

async function checkConsumer(directory: string, example: string, ambient = "") {
  const compilerOptions = {
    exactOptionalPropertyTypes: true,
    noUncheckedIndexedAccess: true,
    noEmit: true,
    verbatimModuleSyntax: true,
    rewriteRelativeImportExtensions: true,
    target: ScriptTarget.ESNext,
    module: ModuleKind.ESNext,
    moduleResolution: ModuleResolutionKind.Bundler,
  };

  const consumer = join(directory, "consumer.ts");
  const external = join(directory, "external.d.ts");
  await writeFile(external, ambient);

  const issues = await checkSource(
    consumer,
    `import * as api from "./index.ts";
        type Assert<T extends true> = T;
        type Equal<A, B> = 0 extends (1 & A) | (1 & B)
          ? false : [A, B] extends [B, A] ? true : false;
        ${example}`,
    compilerOptions,
    [external]
  );

  return { consumer, issues };
}

export async function compileExample(directory: string, code: string) {
  const { consumer, issues } = await checkConsumer(directory, code);

  assertClean(issues);

  return consumer;
}

export async function compileConsumer(result: Sta.Success, code: string) {
  return await compileExample(await writeClient(result), code);
}

export async function consumerDiagnostics(
  result: Sta.Success,
  example: string,
  ambient = ""
) {
  const { issues } = await checkConsumer(
    await writeClient(result),
    example,
    ambient
  );

  return issues;
}
