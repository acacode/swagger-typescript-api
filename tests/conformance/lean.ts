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

export const schemaVersions = ["3.1.2", "3.2.1"] as const;

export function schemaDocument(openapi: string, schemas: Raw) {
  return doc({
    openapi,
    info: { title: "Schema conformance", version: "1" },
    components: { schemas },
    paths: {},
  });
}

export async function validators(openapi: string, schemas: Raw) {
  const source = schemaDocument(openapi, schemas);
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
