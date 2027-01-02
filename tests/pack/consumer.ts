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

const result = await generate({ source });

if (result.ok) {
  await write(result, { directory: "out" });

  for (const file of result.files) {
    file.content.toUpperCase();
  }
}
