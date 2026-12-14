import { generateApi } from "swagger-typescript-api";
import "swagger-typescript-api/cli";

const source = { kind: "file", path: "schema.json" } as const;
const result = await generateApi({ source });

if (result.ok) {
  for (const file of result.files) {
    file.content.toUpperCase();
  }
}

// @ts-expect-error The legacy transport selector is no longer accepted.
await generateApi({ source, httpClientType: "axios" });

// @ts-expect-error The generator always emits TypeScript.
await generateApi({ source, target: "js" });
