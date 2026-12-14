# OpenAPI schema sources

The [OpenAPI Initiative](https://spec.openapis.org/oas/) publishes these JSON Schemas under the [Apache License 2.0](./LICENSE). The files below are unmodified downloads. They match the [distribution repository at 8cb7683](https://github.com/OAI/spec.openapis.org/tree/8cb7683dcfecc1f20530fa7bbc2f5701f6d50e71/oas).

| File | Published schema | SHA-256 |
| --- | --- | --- |
| 2.0.json | [Swagger 2.0](https://spec.openapis.org/oas/2.0/schema/2017-08-27) | `b36871c8016292c5e66dd3b203e69aeff98bfef97e0b3c67c1909036095586a5` |
| 3.0.json | [OpenAPI 3.0](https://spec.openapis.org/oas/3.0/schema/2024-10-18) | `2385f5bbb8c37878daae73baeabe7f34b2f022a4a8c049329ee61f71796f039c` |
| 3.1.json | [OpenAPI 3.1](https://spec.openapis.org/oas/3.1/schema/2026-11-05) | `4751a7777357b26b09a9a61b9addd08081de2e65cf80d3ae0df2b4cd931b2d7b` |

The [Bun macro](../../src/assets.ts) extracts HTTP methods from each version. It combines the OpenAPI 3.1 object definitions with the [JSON Schema vocabularies](../json-schema/README.md) to determine where to follow references. It also reads the parameter locations and response status pattern from OpenAPI 3.1.

When updating a schema, replace its JSON file, update the link and checksum here and run `bun run build` and `bun run test`.
