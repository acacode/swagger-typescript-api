import { format } from "oxfmt";

import type { GeneratedFile } from "../api/contracts.ts";
import { GenerationError } from "../ir.ts";

export async function formatFiles(files: GeneratedFile[]) {
  files.sort((a, b) => (a.path < b.path ? -1 : Number(a.path > b.path)));

  return await Promise.all(
    files.map(async ({ path, content }) => {
      const { code, errors } = await format(path, content);

      if (errors.length) {
        throw new GenerationError(
          "FORMAT_ERROR",
          `Cannot format ${path}. ${errors.map((e) => e.message).join("\n")}`
        );
      }

      return { path, content: code };
    })
  );
}
