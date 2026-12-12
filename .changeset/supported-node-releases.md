---
"swagger-typescript-api": major
---

The generator now requires Node.js 22.19 or later in the 22.x series, 24.x, or 26 and later. This requirement applies to the CLI and library that generate the client.

Regenerate clients and check imports that use names containing ordinal numbers or non-Latin characters. For example, `foo1stName` now generates `Foo1stName` instead of `Foo1StName`. Cross-file schema aliases can now reference the target type directly, and short union types may appear on one line.
