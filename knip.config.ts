import type { KnipConfig } from "knip";

const modules = "**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}";

export default {
  entry: [
    "docusite.config.mjs",
    "tests/pack/consumer.ts",
    "tests/compatibility/compare.ts",
    "tests/conformance/*.tear.ts",
  ],
  vitest: { entry: ["tests/**/*.test.ts"] },
  // Bun evaluates the asset macros while bundling the two entry points.
  project: [
    `${modules}!`,
    `tests/${modules}`,
    "src/assets.ts",
    "!vendor/json-schema-test-suite/**",
    "!vendor/spock/**",
  ],
  includeEntryExports: true,
  includeSubpathExports: true,
  ignoreGlobalBinaries: false,
  // mise.toml supplies Bun and Node.js outside node_modules.
  ignoreBinaries: ["bun", "node"],
  include: [
    "files",
    "subpaths",
    "dependencies",
    "devDependencies",
    "optionalPeerDependencies",
    "unlisted",
    "binaries",
    "unresolved",
    "exports",
    "nsExports",
    "types",
    "nsTypes",
    "enumMembers",
    "namespaceMembers",
    "duplicates",
    "catalog",
    "catalogReferences",
    "cycles",
  ],
  cycles: { dynamicImports: true },
  rules: { cycles: "error" },
  treatConfigHintsAsErrors: true,
  treatTagHintsAsErrors: true,
} satisfies KnipConfig;
