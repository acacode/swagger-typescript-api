import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { assert, vi } from "vitest";
import type * as z from "zod/mini";

import { writeFiles } from "../../src/index.ts";
import type { JsonValue, Raw } from "../../src/ir.ts";
import { execute } from "../e2e/process.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";

export async function leanExamples<T>(
  name: "Composition" | "Aliases",
  replay: z.ZodMiniType<T>
): Promise<T> {
  const { stdout } = await execute("lean", [
    "-DwarningAsError=true",
    "--run",
    `verification/schema/${name}.lean`,
  ]);

  return replay.parse(JSON.parse(stdout));
}

export async function validators(schemas: Raw) {
  const source = doc({ openapi: "3.1.1", components: { schemas } });
  const directory = await temporaryClientDirectory();
  await writeFiles(await pets({ source }), { directory });

  const client = await vi.importActual<Record<string, z.ZodMiniType>>(
    pathToFileURL(join(directory, "index.ts")).href
  );

  return (name: string, value: JsonValue) => {
    const schema = client[`${name}Schema`];
    assert.isDefined(schema);

    return schema.safeParse(value).success;
  };
}
