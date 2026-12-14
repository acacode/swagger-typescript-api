import style from "ultracite/oxfmt";

export default {
  ...style,
  ignorePatterns: [
    ...(style.ignorePatterns ?? []),
    "CHANGELOG.md",
    "tests/fixtures/**",
    "tests/spec/**",
    "vendor/**/*.json",
  ],
};
