import { defineConfig, generate, write } from "swagger-typescript-api";
import "swagger-typescript-api/cli";

import config, { routes } from "./config.ts";

const { source } = config;

if (!source) {
  throw new Error("Expected a configured source");
}

// The CLI can supply the input and destination while the file configures plugins.
defineConfig({
  access: { roots: ["./schemas"] },
  output: { clean: true },
  plugins: [
    routes,
    {
      name: "public",
      transformOperation: (op) => (op.tags.includes("internal") ? null : {}),
    },
  ],
});

// @ts-expect-error The output directory belongs under output.
defineConfig({ source, directory: "out" });

// @ts-expect-error The clean option must be a boolean.
defineConfig({ output: { clean: "yes" } });

const result = await generate({ source });

if (result.ok) {
  await write(result, { directory: "out" });

  for (const file of result.files) {
    file.content.toUpperCase();
  }
}

// @ts-expect-error The legacy transport selector is no longer accepted.
await generate({ source, httpClientType: "axios" });

// @ts-expect-error The generator always emits TypeScript.
await generate({ source, target: "js" });
