import type {
  Diagnostic,
  GenerateOptions,
  SourceAccess,
} from "../../../src/api/contracts.ts";
import { options } from "../../../src/api/options.ts";
import { readApi } from "../../../src/input/index.ts";
import type { JsonValue } from "../../../src/ir.ts";

export const read = async (
  input: GenerateOptions,
  sourceAccess: SourceAccess = {}
) => {
  const diagnostics: Diagnostic[] = [];

  const { config, access } = options(input, sourceAccess);

  const model = await readApi(config, access, (issue) => {
    diagnostics.push(issue);
  });

  return { ...model, diagnostics };
};

export const document = (value: JsonValue): GenerateOptions => ({
  source: { kind: "document", value },
});

export const withReference = (ref: string) => ({
  openapi: "3.1.0",
  components: { schemas: { Record: { $ref: ref } } },
});
