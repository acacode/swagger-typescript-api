# OpenAPI schema sources

The [OpenAPI Initiative](https://spec.openapis.org/oas/) publishes these JSON Schemas under the [Apache License 2.0](./LICENSE). The files below are unmodified downloads. They match the [distribution repository at 8cb7683](https://github.com/OAI/spec.openapis.org/tree/8cb7683dcfecc1f20530fa7bbc2f5701f6d50e71/oas).

| File | Published schema | SHA-256 |
| --- | --- | --- |
| 2.0.json | [Swagger 2.0](https://spec.openapis.org/oas/2.0/schema/2017-08-27) | `b36871c8016292c5e66dd3b203e69aeff98bfef97e0b3c67c1909036095586a5` |
| 3.0.json | [OpenAPI 3.0](https://spec.openapis.org/oas/3.0/schema/2024-10-18) | `2385f5bbb8c37878daae73baeabe7f34b2f022a4a8c049329ee61f71796f039c` |
| 3.1.json | [OpenAPI 3.1](https://spec.openapis.org/oas/3.1/schema/2026-11-05) | `4751a7777357b26b09a9a61b9addd08081de2e65cf80d3ae0df2b4cd931b2d7b` |
| 3.2.json | [OpenAPI 3.2](https://spec.openapis.org/oas/3.2/schema/2026-11-12) | `f1f7ee38d431a7bb1082e4df2288dbe1d4d3f49081b497af249c07b77737fb43` |
| 3.1-dialect.json | [3.1/dialect/2024-11-10](https://spec.openapis.org/oas/3.1/dialect/2024-11-10) | `647f32dfff64949d5020a28ecd1af4ffeffb1e9c695f861a52255a8004e07460` |
| 3.1-meta.json | [3.1/meta/2024-11-10](https://spec.openapis.org/oas/3.1/meta/2024-11-10) | `80706a9a404affedbf84ac4dc1328c9ce0d2a00804cdfc4d95c0ddd0053121dd` |
| 3.1-schema-base.json | [3.1/schema-base/2026-11-05](https://spec.openapis.org/oas/3.1/schema-base/2026-11-05) | `1256f323406523ca05f00f873c2d6425147c0e9e62905b2afd373756cd885228` |
| 3.2-dialect.json | [3.2/dialect/2026-02-26](https://spec.openapis.org/oas/3.2/dialect/2026-02-26) | `9375b7042aa0b01848403f0a9ebf12a3425e01a9e24337ce12624f10fea73833` |
| 3.2-meta.json | [3.2/meta/2026-02-26](https://spec.openapis.org/oas/3.2/meta/2026-02-26) | `f444d02ef7d36f30293983fad8118c823a3c70a49a8e5aa6f1afe21215e35417` |
| 3.2-schema-base.json | [3.2/schema-base/2026-11-12](https://spec.openapis.org/oas/3.2/schema-base/2026-11-12) | `8e432f0f148597960daa3aafa0c0030d8aae7538d32c217854a1e3aada595216` |

The [Bun macro](../../src/assets.ts) extracts HTTP methods from each version. It combines OpenAPI object definitions with the [JSON Schema vocabularies](../json-schema/README.md) to locate references. OpenAPI 3.2 supplies its own object definitions, parameter locations, styles and encoding fields. Earlier dialects share the 3.1 traversal rules for compatibility.

For OpenAPI 3.1 and 3.2, the document schema leaves the Schema Object dialect open. The [differential tests](../../tests/property/schema-base.ts) bundle each `schema-base` with its document schema, dialect and base vocabulary for offline validation. This binding lets the tests reject malformed keywords inside nested schemas.

When updating a schema, replace its JSON file, update the link and checksum here and run `bun run build`, `bun run test` and `mise run differential`.
