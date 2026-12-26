import type {
  CliConfig,
  Plugin,
  GenerateOptions,
  SourceAccess,
  Generation,
  Diagnostic,
} from "./api/contracts.ts";
import { captureAccess, isAborted, options } from "./api/options.ts";
import { checkFiles } from "./api/paths.ts";
import { extendFiles, transformOperations } from "./api/plugins.ts";
import { fetchOperation } from "./dialects/methods.ts";
import { formatFiles } from "./emit/format.ts";
import { emit } from "./emit/index.ts";
import { readApi } from "./input/index.ts";
import { errorMessage, GenerationError } from "./ir.ts";
import { withCompiler } from "./typescript.ts";

/** @public */
export type {
  CliConfig,
  EnumStyle,
  EnumView,
  ExtensionValue,
  GenerateOptions,
  Generation,
  ModelView,
  OperationContract,
  OperationPatch,
  OperationView,
  Plugin,
  ProgramView,
  ScalarMapping,
  ScalarView,
  SchemaProjection,
  SchemaView,
  Source,
  SourceAccess,
  Success,
  WriteOptions,
  WriteReport,
} from "./api/contracts.ts";

/** @public */
export { write, WriteError } from "./api/writer.ts";

/** Generate Zod Mini schemas and validate Fetch requests and responses. @public */
export function zodValidation(): Plugin {
  return { name: "zod", selectValidation: () => "zod" };
}

/** Type-check a CLI configuration without applying defaults or running the generator. @public */
export function defineConfig(config: CliConfig): CliConfig {
  return config;
}

export async function generate(
  input: GenerateOptions,
  access: SourceAccess = {}
): Promise<Generation> {
  const diagnostics: Diagnostic[] = [];
  let signal: AbortSignal | undefined;

  const report = (diagnostic: Diagnostic) => {
    diagnostics.push(diagnostic);
  };

  try {
    const caller = captureAccess(access);
    ({ signal } = caller);
    signal?.throwIfAborted();
    const { config, access: checked } = options(input, caller.access);
    signal?.throwIfAborted();
    const model = await readApi(config, checked, report);
    signal?.throwIfAborted();

    if (diagnostics.some((d) => d.severity === "error")) {
      return { ok: false, diagnostics };
    }

    model.operations = transformOperations(model, config.plugins);
    signal?.throwIfAborted();

    if (config.client) {
      model.operations = model.operations.map((operation) =>
        fetchOperation(operation, report)
      );
    }

    model.operations.sort((a, b) => {
      if (a.path === b.path) {
        return a.method.localeCompare(b.method);
      }

      return a.path < b.path ? -1 : 1;
    });

    const result = await withCompiler<Generation>(async () => {
      const built = await emit(model, config, report);
      signal?.throwIfAborted();

      if (diagnostics.some((d) => d.severity === "error")) {
        return { ok: false, diagnostics };
      }

      checkFiles(built.files);
      const output = await formatFiles(built.files);
      signal?.throwIfAborted();

      return {
        ok: true,
        files: extendFiles(output, built, config.plugins),
        diagnostics,
      };
    });

    signal?.throwIfAborted();

    return result;
  } catch (error) {
    if (isAborted(signal)) {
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
        message: errorMessage(error, "Generation failed"),
      });
    }

    return { ok: false, diagnostics };
  }
}
