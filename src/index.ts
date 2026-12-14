import type {
  GenerateOptions,
  SourceAccess,
  Generation,
  Diagnostic,
} from "./api/contracts.ts";
import { options } from "./api/options.ts";
import { checkPaths } from "./api/paths.ts";
import { extendFiles, transformOperations } from "./api/plugins.ts";
import { formatFiles } from "./emit/format.ts";
import { emit } from "./emit/index.ts";
import { readApi } from "./input/index.ts";
import { GenerationError } from "./ir.ts";
import { withCompiler } from "./typescript.ts";

export type * from "./api/contracts.ts";

/** @public */
export { writeFiles, WriteError } from "./api/writer.ts";

export async function generateApi(
  input: GenerateOptions,
  access: SourceAccess = {}
): Promise<Generation> {
  const diagnostics: Diagnostic[] = [];

  const report = (diagnostic: Diagnostic) => {
    diagnostics.push(diagnostic);
  };

  try {
    const config = options(input, access);
    access.signal?.throwIfAborted();
    const model = await readApi(config, access, report);

    if (diagnostics.some((d) => d.severity === "error")) {
      return { ok: false, diagnostics };
    }

    model.operations = transformOperations(model.operations, config.plugins);

    if (config.client) {
      const trace = model.operations.find((op) => op.method === "trace");

      if (trace) {
        throw new GenerationError(
          "INPUT_OPERATION",
          "Fetch forbids TRACE requests. Filter this operation or use --no-client to generate contracts only.",
          trace.source
        );
      }
    }

    model.operations.sort((a, b) => {
      if (a.path === b.path) {
        return a.method.localeCompare(b.method);
      }

      return a.path < b.path ? -1 : 1;
    });

    return await withCompiler<Generation>(async () => {
      const built = await emit(model, config, report);

      if (diagnostics.some((d) => d.severity === "error")) {
        return { ok: false, diagnostics };
      }

      checkPaths(built.files);
      const output = await formatFiles(built.files);
      access.signal?.throwIfAborted();

      return {
        ok: true,
        files: extendFiles(
          output,
          built.names,
          model.operations,
          config.plugins
        ),
        diagnostics,
      };
    });
  } catch (error) {
    if (access?.signal?.aborted === true) {
      report({
        code: "ABORTED",
        severity: "error",
        message: "Generation cancelled",
      });
    } else if (error instanceof GenerationError) {
      const issue = {
        code: error.code,
        severity: "error",
        message: error.message,
      } as const;

      report(error.source ? { ...issue, source: error.source } : issue);
    } else {
      report({
        code: "GENERATION_ERROR",
        severity: "error",
        message: error instanceof Error ? error.message : "Generation failed",
      });
    }

    return { ok: false, diagnostics };
  }
}
