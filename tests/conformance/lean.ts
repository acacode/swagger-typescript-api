import type * as z from "zod/mini";

import { execute } from "../e2e/process.ts";

export async function leanExamples<T>(
  name:
    | "Aliases"
    | "Composition"
    | "Integers"
    | "Progress"
    | "Scopes"
    | "Values"
    | "Verdicts",
  replay: z.ZodMiniType<T>
): Promise<T> {
  const { stdout } = await execute("lean", [
    "-DwarningAsError=true",
    "--run",
    `verification/schema/${name}.lean`,
  ]);

  return replay.parse(JSON.parse(stdout));
}
