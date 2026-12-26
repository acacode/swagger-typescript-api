---
"swagger-typescript-api": major
---

The CLI and generator library now require Node.js 22.x (from 22.22.3), 24.x (from 24.8.0), or 26 and later. Use these versions when running generated TypeScript directly too. Earlier Node.js releases can fail while stripping types from deeply nested contracts on ARM64.

Regenerate clients and check imports that use names containing ordinal numbers or non-Latin characters. For example, `foo1stName` now generates `Foo1stName` instead of `Foo1StName`. Cross-file schema aliases can now reference the target type directly, and short union types may appear on one line.
