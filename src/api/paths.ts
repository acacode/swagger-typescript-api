import * as z from "zod";

import { GenerationError } from "../ir.ts";
import type { GeneratedFile } from "./contracts.ts";

export const manifest = ".sta-manifest.json";

// Fold both ways to catch aliases such as ẞ/ß and the two lowercase sigmas σ/ς.
export const pathKey = (path: string) =>
  path.normalize("NFD").toLowerCase().toUpperCase().normalize("NFC");

export const generatedFiles = z.array(
  z.object({ path: z.string(), content: z.string() })
);

const invalid =
  /[<>:"\\|?*\p{Cc}]|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;

export const invalidSegment = (part: string) => !part || invalid.test(part);

export function checkPaths(files: readonly GeneratedFile[]) {
  const seen = new Set([manifest, ".sta-lock"].map(pathKey));

  const dirs = new Map<string, string>();

  for (const { path } of files) {
    if (path.split("/").some(invalidSegment)) {
      throw new GenerationError(
        "INVALID_FILE",
        "Expected a safe relative file path and text content"
      );
    }

    const key = pathKey(path);

    if (seen.has(key) || dirs.has(key)) {
      throw new GenerationError(
        "FILE_COLLISION",
        `Conflicting output path ${path}`
      );
    }

    seen.add(key);

    for (
      let end = path.indexOf("/");
      end !== -1;
      end = path.indexOf("/", end + 1)
    ) {
      const dir = path.slice(0, end);
      const directoryKey = pathKey(dir);

      if (
        seen.has(directoryKey) ||
        (dirs.has(directoryKey) && dirs.get(directoryKey) !== dir)
      ) {
        throw new GenerationError(
          "FILE_COLLISION",
          `Conflicting directory ${dir}`
        );
      }

      dirs.set(directoryKey, dir);
    }
  }
}
