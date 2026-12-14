# JSON Schema vocabularies

These files are unmodified [Draft 2020-12 meta-schemas](https://json-schema.org/draft/2020-12/). The JSON Schema Specification Authors publish them under the [BSD 3-Clause licence](LICENSE).

| Vocabulary | SHA-256 |
| --- | --- |
| [applicator](https://json-schema.org/draft/2020-12/meta/applicator) | `bf273b26f9f735b93ece78f2b61b36676e1d122ce78ab37ad5a2e45dfa1ca2b1` |
| [content](https://json-schema.org/draft/2020-12/meta/content) | `a10456605b2b5bb12a1b4dcfc0300f02f54d3e8bb3646bed7724583866627682` |
| [core](https://json-schema.org/draft/2020-12/meta/core) | `21f79d143fab1f180245c331e5657057045b36794d41fe151e6e4fed65035299` |
| [unevaluated](https://json-schema.org/draft/2020-12/meta/unevaluated) | `fc99f32188da41689a9382af174dd42e8b255e4374965c157b8286556b4ab2bc` |

At build time, [the Bun macro](../../src/assets.ts) reads the vocabulary definitions to find keywords that contain subschemas. The compiler follows references in those positions and treats examples and defaults as data.

When updating a file, download the version named by its `$id`, update its checksum and run `bun run build` and `bun run test`.
