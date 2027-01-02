import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { assert, vi } from "vitest";
import type * as z from "zod/mini";

import type * as Sta from "../src/index.ts";
import type { JsonValue, Raw } from "../src/ir.ts";
import { writeClient } from "./consumer.ts";
import { pets } from "./support.ts";

export function schemaDocument(openapi: string, schemas: Raw) {
  return {
    kind: "document",
    value: {
      openapi,
      info: { title: "Schema conformance", version: "1" },
      components: { schemas },
      paths: {},
    },
  } satisfies Sta.Source;
}

export async function importSchemas(directory: string) {
  return await vi.importActual<Record<string, z.ZodMiniType>>(
    pathToFileURL(join(directory, "index.ts")).href
  );
}

export async function modelSchemas(
  openapi: string,
  schemas: Raw,
  signal?: AbortSignal
) {
  const source = schemaDocument(openapi, schemas);
  const generated = await pets({ source });
  signal?.throwIfAborted();
  const directory = await writeClient(generated);

  return await importSchemas(directory);
}

export async function validators(
  openapi: string,
  schemas: Raw,
  signal?: AbortSignal
) {
  const client = await modelSchemas(openapi, schemas, signal);

  return (name: string, value: JsonValue) => {
    const schema = client[`${name}Schema`];
    assert.isDefined(schema);

    const result = schema.safeParse(value);

    if (
      !result.success &&
      result.error.issues.some((issue) =>
        issue.message.startsWith("Validation exceeds the maximum")
      )
    ) {
      throw result.error;
    }

    return result.success;
  };
}
