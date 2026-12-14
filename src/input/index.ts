import type { SourceAccess } from "../api/contracts.ts";
import { normalise } from "../dialects/index.ts";
import type { ApiModel, Options, Report } from "../ir.ts";
import { load } from "./graph.ts";

export const readApi = async (
  options: Options,
  access: SourceAccess,
  report: Report
): Promise<ApiModel> => normalise(await load(options, access, report), report);
