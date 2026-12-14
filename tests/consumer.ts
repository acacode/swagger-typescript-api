import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  ModuleKind,
  ModuleResolutionKind,
  ScriptTarget,
} from "typescript/async";

import type { Success } from "../src/index.ts";
import { writeFiles } from "../src/index.ts";
import { active, withCompiler } from "../src/typescript.ts";
import { temporaryClientDirectory } from "./temporary.ts";

export async function consumerDiagnostics(
  result: Success,
  example: string,
  ambient = ""
) {
  return await withCompiler(async () => {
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

    const directory = await temporaryClientDirectory();
    const consumer = join(directory, "consumer.ts");
    const external = join(directory, "external.d.ts");
    await writeFiles(result, { directory });
    await writeFile(external, ambient);
    await writeFile(
      consumer,
      `import * as api from "./index.ts";
        type Assert<T extends true> = T;
        type Equal<A, B> = [A, B] extends [B, A] ? true : false;
        ${example}`
    );

    const snapshot = await active().api.createSnapshot({
      createPrograms: [{ rootFiles: [consumer, external], compilerOptions }],
    });

    try {
      const [program] = snapshot.operation.createdPrograms;

      const issues = await Promise.all([
        program.getProgramDiagnostics(),
        program.getGlobalDiagnostics(),
        program.getSyntacticDiagnostics(),
        program.getSemanticDiagnostics(),
      ]);

      return issues.flat();
    } finally {
      await snapshot.dispose();
    }
  });
}
