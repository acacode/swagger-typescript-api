import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { assert, vi } from "vitest";
import type * as z from "zod/mini";

import * as Sta from "../src/index.ts";
import type { JsonValue, Raw } from "../src/ir.ts";
import { pets } from "./support.ts";
import { temporaryClientDirectory } from "./temporary.ts";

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

export async function modelSchemas(openapi: string, schemas: Raw) {
  const source = schemaDocument(openapi, schemas);
  const directory = await temporaryClientDirectory();
  await Sta.write(await pets({ source }), { directory });

  return await vi.importActual<Record<string, z.ZodMiniType>>(
    pathToFileURL(join(directory, "index.ts")).href
  );
}

export async function validators(openapi: string, schemas: Raw) {
  const client = await modelSchemas(openapi, schemas);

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
