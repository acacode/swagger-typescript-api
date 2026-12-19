import { defineConfig } from "oxlint";
import antiSlop from "ultracite/oxlint/anti-slop";
import core from "ultracite/oxlint/core";
import { selectJsPlugins } from "ultracite/oxlint/js-plugins";
import vitest from "ultracite/oxlint/vitest";

const jsPlugins = selectJsPlugins(["github", "sonarjs"]);

export default defineConfig({
  env: core.env,
  extends: [core, jsPlugins, antiSlop, vitest],
  ignorePatterns: [
    ...(core.ignorePatterns ?? []),
    "vendor/json-schema-test-suite/**",
    "vendor/spock/**",
  ],
  jsPlugins: [...(jsPlugins.jsPlugins ?? []), ...(antiSlop.jsPlugins ?? [])],
  options: { typeAware: true },
  rules: {
    "sonarjs/max-union-size": "off",
    "sonarjs/shorthand-property-grouping": "off",
    "func-style": "off",
    "unicorn/import-style": "off",
    "typescript/method-signature-style": "off",
    "typescript/parameter-properties": "off",
    // Redirects, graph traversal and publication have ordered effects.
    "no-await-in-loop": "off",
    "no-bitwise": "off",
  },
});
