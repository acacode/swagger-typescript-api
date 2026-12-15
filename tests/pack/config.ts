import { defineConfig } from "swagger-typescript-api";
import type { Plugin } from "swagger-typescript-api";

// The inferred hook signatures must also work in a published declaration file.
export const routes = {
  name: "routes",
  transformOperation: (op) => (op.deprecated ? null : {}),
  mapScalar: (scalar) => (scalar.format === "uuid" ? "string" : undefined),
  proposeName: (symbol) => symbol.suggested,
  emitExtra({ operations }) {
    const paths = operations.map((op) => op.path);

    return [{ path: "routes.json", content: JSON.stringify(paths) }];
  },
} satisfies Plugin;

export default defineConfig({
  source: { kind: "file", path: "schema.json" },
  output: { directory: "../sdk" },
  plugins: [routes],
});
