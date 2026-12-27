import { createHash } from "node:crypto";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { generate } from "../../src/index.ts";
import { withCompiler } from "../../src/typescript.ts";
import { regressionDocuments } from "../corpus.ts";
import { current } from "./generate.ts";
import type { Result } from "./surface.ts";

// The readable snapshots cover representative clients. Fingerprint the full
// corpus as well, so a change confined to one regression fixture is visible.
function fingerprint(result: Result) {
  if ("code" in result) {
    return result.code;
  }

  const types = [...result.types];
  const operations = [...result.operations];

  const hash = createHash("sha256")
    .update(JSON.stringify([types, operations]))
    .digest("hex");

  return `${operations.length} ops ${types.length} declarations ${hash}`;
}

describe("public API of the regression corpus", () => {
  it(
    "tracks each original specification in both Fetch modes",
    { timeout: 180_000 },
    async () => {
      const standard = current(generate);
      const checked = current(generate, "zod");
      const lines = ["# Specification | default | zod (when different)"];
      await withCompiler(async () => {
        for (const path of regressionDocuments) {
          const input = resolve("tests", path);
          const plain = fingerprint(await standard(input));
          const zod = fingerprint(await checked(input));

          lines.push(
            (plain === zod ? [path, plain] : [path, plain, zod]).join(" | ")
          );
        }
      });

      await expect(`${lines.join("\n")}\n`).toMatchFileSnapshot(
        "./__snapshots__/corpus.snap"
      );
    }
  );
});
