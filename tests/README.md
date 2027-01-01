# Testing

Run `git submodule update --init vendor/json-schema-test-suite` to fetch the pinned JSON Schema tests. Run `bun run test` to start Vitest on Node.js. The tests use local files and loopback HTTP servers. They work before the first build. Pass a directory or file to narrow the run, for example `bun run test tests/property`.

Run `bun run typecheck` to check the generator, tests and tool configuration with `ESNext` and `DOM`. Code in `src/runtime` can also appear in generated clients. The [runtime selection tests](e2e/runtime-selection.test.ts) compile JSON and mixed-media clients in temporary projects with both `ES2022` and `ESNext`, the DOM library and no ambient Node.js types.

## Choose a regression test

| What changed | Where to test it | What to check |
| --- | --- | --- |
| OpenAPI input and references | [Input tests](unit/input) | The resolved document, the diagnostic code and location, or the requests received by a local server |
| Generated types | [Schema tests](unit/compiler/schemas.test.ts) | Compile a valid consumer and [check the exact diagnostic](#generated-client-types) for each rejected use. |
| Internal compiler types | [Descriptor and stage tests](unit/compiler/invariants.test.ts) | Compile valid uses and check the exact diagnostic for contradictory choices and out-of-order calls. Include an intermediate variable or intersection to test structural assignability. |
| Schema analysis | [Kind tests](unit/compiler/kinds.test.ts) and [reference counts](unit/compiler/shared-references.test.ts) | Reverse the order of cyclic definitions, vary the dynamic scope and measure graph operations when adding a consumer of a shared definition. |
| Runtime names | [Schema exports](e2e/schemas.test.ts) | Give a schema the same name as a runtime descriptor. Check that the consumer can use the renamed schema and cannot import the descriptor from the client entry point. |
| Fetch behaviour | [Transport tests](unit/runtime/fetch.test.ts) | The URL, headers, and body sent over HTTP, or the result the caller receives |
| Optional validation | [Plain and Zod clients](e2e/optional-validation.test.ts) | Generate and run the default client without installed dependencies. Compare the same input and response with the Zod plugin enabled. |
| Generated validation | [Client validation tests](e2e/validation.test.ts) | Invalid inputs fail before authorisation. Invalid responses retain their status and headers. |
| Request encoding | [Parameters and forms](e2e/requests.test.ts), [media ranges](e2e/request-media.test.ts) and [encoded uploads](e2e/encoded-upload.test.ts) | Check which fields, bytes and media type reach Fetch. Missing required fields and ambiguous media types must fail before authorisation. |
| Plugins and output files | [Public API](unit/api.test.ts), [plugins](unit/plugins.test.ts) and [writer](unit/writer.test.ts) | Check plugin effects and diagnostics. Verify which files remain on disk after success or failure. Reject unpaired surrogates before writing. Preserve valid Unicode, ownership and the reported paths across retries. |
| Invariants across many inputs | [Hegel properties](property) | Reordering schemas preserves output. Path and query values survive URL encoding. Keep each property's database key stable for replay. |
| Interactions within a document | [Generated documents](property/documents.test.ts) | Compile and run the same calls with inherited references and with inline definitions. [Replay a reduced case](#replay-a-generated-document) after a failure. |
| CLI and documentation | [End-to-end tests](e2e) | Run the generated TypeScript directly in Node.js and check the request and response. The Docs7 tests run examples directly from the guides. |

## Find gaps with mutation tests

[Mutator](https://github.com/mizchi/mutator) makes small changes to the source and checks which tests fail. Use Node.js 24 or later. From the repository root, try the integer branch search with the runtime unit tests.

```sh
mkdir -p .mutator
echo 'export default { test: { include: ["tests/unit/runtime/*.test.ts"] } }' > .mutator/runtime.mjs
bunx -p @mizchi/mutator@0.5.15 mutator --runner vitest \
  --config .mutator/runtime.mjs --include src/runtime/integer-choices.ts \
  --skip-hangs -j 2 --max-workers 2 --reporter text --reporter json
```

Look for `Survived` in `.mutator/report/mutation.json`. Pick a change that affects observable behaviour. Add an assertion and run the command again with `--only <id>` to check that the test catches the change.

The report covers the selected tests. The generator reads runtime files from disk, so an in-memory mutation can miss a generated client. Replay the change on disk in a separate checkout before adding a [client test](e2e/response-decoding.test.ts).

## Review generated API changes

Run `bun run test tests/e2e/public-api.test.ts` to compare ten specifications in both Fetch modes with the [committed snapshots](e2e/__snapshots__/public-api). Shared lines appear once. The `[default]` and `[zod]` prefixes mark differences between the generated clients. Each snapshot records the files, exports, models, enums, JSDoc, method signatures and result types. The operation summaries include the server, HTTP method, path, serialisation settings, security requirements, response statuses and media types. The snapshots replace private binding numbers with `<decoder>` or `<validator>`. The clients share [one snapshot of the public runtime types](e2e/__snapshots__/public-api/runtime.snap).

The [corpus snapshot](compatibility/__snapshots__/corpus.snap) adds one line per original regression document. It records generation errors or counts and a SHA-256 digest of the declarations, method signatures and serialisation settings. The second digest appears only when enabling Zod changes the output.

For an intentional API change, run `bun run test tests/e2e/public-api.test.ts tests/compatibility/corpus.test.ts -u`. Review the diff and commit it with the change. CI requires an explicit snapshot update. Keep consumer tests for the values TypeScript accepts and HTTP tests for the requests the client sends.

### Compare the PR with its base and v13.15.0

[The comparison job](../.github/workflows/api-comparison.yml) builds the PR base, PR head and v13.15.0 with their own lockfiles. It passes the same unmodified files from the head checkout to all three default Fetch generators, using only specifications present in all three revisions. Local fixtures stand in for the two GitHub references in `spec/paths`. The default v14 source policy still rejects those references.

For a local run on Linux, build the three checkouts with `bun install --frozen-lockfile --ignore-scripts` and `bun run build` in each. From the head checkout, run `node tests/compatibility/compare.ts ../base ../v13 ../api-comparison`. The script uses `/usr/bin/git` to produce the same files as the CI artifact.

Read `summary.md` or the GitHub job summary for diagnostics, added and removed operations, type changes, signatures and serialisation changes. Each pair compares only successful generations. The `api-comparison` artifact includes all three diffs of the extracted declarations and operations. It omits private runtime implementations and normalises generated validator and decoder numbers. Differences from v13 are informational. Unexpected generation failures and changes to the [known diagnostic codes](corpus.ts) fail the job.

The [fixtures](fixtures/schemas) cover Swagger 2.0 and OpenAPI 3.0, 3.1 and 3.2. The OpenAPI Initiative provides the [3.1 examples](https://github.com/OAI/learn.openapis.org/tree/e2a7747e4483544babff9210c1ac98e8ff667fae/examples/v3.1) and [3.2 examples](https://github.com/OAI/learn.openapis.org/tree/e2a7747e4483544babff9210c1ac98e8ff667fae/examples/v3.2) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The four files in those two fixture directories are unchanged copies.

## Check one contract across generated code

Run `bun run test tests/property/literal-projections.test.ts tests/e2e/projection-contract.test.ts` after changing how the compiler combines schemas. The [case builder](property/projections.ts) owns the OpenAPI inputs. The [consumer](e2e/projection-contract.test.ts) owns the expected types, raw messages and decoded values. An operation such as `sendGroupedLiteralFirst` identifies the rewrite, the other constraint and the position of the exact integer.

- Use a closed schema fragment where the added branch is redundant. Give a changed rule a separate witness that it must reject. For example, only the literal constraint rejects `8n` when the required value is `7n`. Isolate a fallback from annotations introduced by a new branch as described in the [verification guide](../verification/README.md#check-the-same-value-across-layers).
- Add each new spelling to the expected rows and the builder. Run every row for each applicable media type. Compare request bytes with an independent fixture and use a separate reply. An echo server can hide two compensating errors.
- Keep reduced Hegel failures as examples when they expose a new interaction. Check required keys, neighbouring ordinary integers, and the code and path on the same validation issue.

Run `bun run test tests/property/representation-equivalence.test.ts` for changes to form fields. The tests vary a constraint inside `not`, compare input and result types in both directions and run the generated validators. Each request is decoded with the platform form reader. The reply uses a separate fixture in reverse order. Keep a case where the change matters, such as `required: [id]` inside an object exclusion.

Use [schema work](e2e/schema-work.test.ts) for observable copies, getter reads and object identity. Use [runtime selection](e2e/runtime-selection.test.ts) for local renames and free references. CI runs these two suites and the generated consumer on ARM64 at each supported Node.js minimum.

## Test whole OpenAPI documents

Run `bun run test tests/property/documents.test.ts` for a quick check. It runs the [saved cases](property/document-cases) and three Hegel cases per dialect with seed `1879`. Run `mise run differential` for eight cases per dialect and validation against the [published schemas](../vendor/openapi/README.md). Both commands run in pull request CI.

The [generator](property/documents.ts) builds one to three paths in Swagger 2.0 and OpenAPI 3.0.4, 3.1.2 and 3.2.1. Cases vary the method, parameter names, query cardinality, JSON media type, security requirements, required and optional bodies, and single or list replies. Each operation has an exact success response and a shared default response. OpenAPI 3 also uses a `2XX` response to check that an exact match takes precedence. Swagger uses a second exact status.

Each case produces two documents. One uses reusable definitions and path parameters inherited by the operation. The other inlines the definitions at the operation and reverses the `allOf` branches. The generator also varies equivalent enum constraints and the way a closed object rejects extra keys. These rewrites apply only to the restricted schemas in this generator.

The test generates the first document twice and compares the files and diagnostics. Reversing the order of paths must preserve the files. Removing the last operation's path parameter definition must produce `REF_NOT_FOUND` at the broken reference.

The [consumer](property/document-client.ts) compiles both clients together, checks valid calls and matches error codes and ranges for invalid uses. It runs the generated validators and client methods. The Fetch hook checks the request and supplies independent responses, including a 64-bit ID beyond the safe integer range.

Ajv checks the payload examples in every run. The differential run also checks them with jsonschema-rs. This comparison uses shared JSON Schema keywords. The HTTP checks cover OpenAPI-specific behaviour such as nullable responses and the conversion to `bigint`.

### Replay a generated document

The test saves the first failing case as `initial.json`. Hegel then shrinks the operations, nested schemas and values together. The generator rebuilds path bindings and references after each shrink. The test prints the path to the reduced `case.json` and saves both valid documents and the broken reference example beside it. Local runs use `.hegel/documents` by default. Set `STA_DOCUMENT_FAILURES` to choose another directory.

1. In CI, download the `document-failures-*` artifact and extract it.
2. Run `STA_DOCUMENT_REPLAY=/path/to/case.json mise run differential` to try that case without drawing new documents. If shrinking was interrupted, use `initial.json` instead.
3. Copy the reduced `case.json` into `tests/property/document-cases/` under a descriptive name. Keep the input that demonstrates the failure in the same change as the fix. The suite discovers every JSON file there.

The [nightly workflow](../.github/workflows/documents.yml) uses the GitHub run ID as its seed and runs 100 cases per dialect. To repeat a search at the same revision, use the seed and count in the test title. For example, run `STA_DOCUMENT_SEED=42 STA_DOCUMENT_CASES=100 mise run differential`. The count must be between 1 and 1,000 per dialect.

## Check conformance

After [setting up the project](../README.md#development), run `mise run conformance`. This runs `mise run models` and `bun run test tests/conformance`. CI runs the models once and includes the Vitest tests on every supported Node.js version.

[Spock](https://github.com/leostera/spock) explores every reachable state of each finite model. By default, its built-in solver proves safety properties by induction. Vitest checks the implementation by recording what generated clients, validators and `write` actually do.

The [trace tests](conformance/trace.test.ts) always check model reachability, lint findings and documented input counts. Without `STA_SPOCK_INVENTORY`, Vitest marks each model's guard and comparison witness test as skipped. [Run the write probes](../verification/writes/README.md) to generate the inventory and run those tests, including the call argument type checks. A supplied inventory must cover every model.

`spock test --mode drive` chooses operations from the [projection](../spec/projection.spock) and [publication](../spec/publication.spock) models and sends them to the same hosts that Tear uses. Each run starts from a fresh client or directory. Spock checks the observed state after each step and shrinks failing histories. To replay one seed, run `bun run spock test --test projection_drive --seed 3`. Tear also samples histories independently with its own choice weights and seed.

Run `mise run induction` to check the Lean theorems and compare their executable examples with generated clients. The [verification guide](../verification/README.md) gives the assumptions for each proof and the limits of the implementation checks.

Run `mise run differential` to compare [recursive schema trees](property/schema-differential.test.ts) and [graphs with shared references](property/schema-graphs.test.ts) with jsonschema-rs. The ordinary test run compares a subset with Ajv. Both runs exercise OpenAPI 3.1 and 3.2. Keep a reduced failure as a regression even if a later seed avoids it.

To inspect the inputs Hegel tried, set `out=$(mktemp -d)` and run `HEGEL_OBSERVABILITY="$out" mise run differential`. Hegel writes individual cases and per-property statistics to separate JSON Lines files in that directory.

Run `mise run sensitivity` to check the [implementation faults and equivalent rename](verification/sensitivity.test.ts) in isolated copies. The runner selects a single test by its full title. That test must pass before the edit. A fault must then produce the expected assertion or model difference. The rename must still pass. When a source expression or test name changes, update its case and verify both runs.

[The trace helper](conformance/trace.ts) checks every observation against `spock x types`, including nested arguments, discriminated unions and option tags. Vitest uses `tear-spock` to require all actions and fields and disallow stuttering. Coverage counts distinguish successive calls by their starting state, action, arguments and final state. Reordering JSON fields or spelling `authorize` as `State::authorize` leaves the counts unchanged.

### Generated client types

A well-typed Spock trace can still come from a client whose public types reject a valid call. [Compile a consumer](conformance/client.ts) against the generated `index.ts`. Use the same files that the runtime test imports and the inferred type of `api.createClient()`. The test driver's mock interfaces never enter the consumer project. [The transport helper](conformance/transport.ts) lets a test collect calls while recording a trace, then check them in one TypeScript program.

| Contract | Models with consumer checks | Examples |
| --- | --- | --- |
| Parameters | `styles`, `parameters`, `sources`, `members`, `collections`, `items`, `headers`, `cookies`, `wholequery` | Required keys, empty collections, nested Swagger arrays and whole query strings |
| Names and values | `escaping`, `names`, `renamed`, `linebreaks`, `projection` | Original field names, scalar and repeated values, getters shared across CLI-generated methods |
| Request bodies | `encodings`, `media`, `binary`, `urlencoded`, `multipart`, `named`, `choices`, `ordered` | Media selection, text versus `Blob`, repeated parts and tuple positions |
| Composed forms | `assertions`, `branches`, `conditions`, `fields`, `isolation`, `overlays`, `representations`, `variants` | Named fields, conditional keys, binary projections and operations sharing a schema |
| Operations and authorisation | `operations`, `identity` | Rewritten methods, standalone contracts, optional OAuth flows and read-only scopes |
| Calls and responses | `equivalence`, `exchange`, `replies`, `records`, `streams` | `bigint`, status narrowing, decoded values and arrays versus async iterables |
| Schema composition | `hints`, `indices`, `objects` | Directional fields, tuple prefixes and assignments to the six object schemas |

Pair a valid call with a rejected one that differs only in the value under test. In a consumer string, wrap the exact range that TypeScript should underline with the diagnostic code and an end marker.

```ts
const example = `
  client.pets.updatePet({ path: { id: 1 } });
  client.pets.updatePet({ path: { /*TS2322*/id/*end*/: "1" } });
`;
```

The [checker](diagnostics.ts) removes the markers before compiling. Each marker must match one semantic error in the consumer by file, code, start and end. Mark both errors if a line should produce two. A missing diagnostic, an extra error or a syntax error fails the test. For generated calls, pass a `[code, span]` pair to [`call`](conformance/client.ts) for a unique span. Use `mark` while constructing the argument if the same text occurs twice.

Check response types in both directions with `Assert<Equal<…>>` and narrow on the public discriminants. For example, [multipart replies](conformance/replies.test.ts) check the exact status and body of each branch.

Every model except `publication` has client type checks. That model exercises file operations without generating a client. Transition counts below measure runtime coverage. A static check can cover several transitions. File sizes, dynamic dictionary contents, getter effects and the set of properties evaluated by successful branches still need runtime checks.

### State and history

| Model | Observation | Bound |
| --- | --- | --- |
| [Object keys](../spec/objects.spock) | [Six generated schemas](conformance/objects.ts) check overlapping patterns and keys evaluated by successful branches. | All 405 states for four keys and three policies for additional properties. Each runs with frozen inputs, a reused object and an object with hidden or inherited keys. |
| [HTTP exchange](../spec/exchange.spock) | [Generated clients](conformance/exchange.test.ts) validate an `int64`, obtain credentials, apply cookies, send a request and interpret the reply. | All 133 states and 321 transitions for three integers, two header values and statuses 200, 201, 299, 300 and 404. Each transition runs with six request representations on OpenAPI 3.1 and 3.2, including an `anyOf` request and a `oneOf` response. |
| [Repeated submissions](../spec/projection.spock) | [One input object](conformance/projection.ts) changes between calls and during serialisation. Either the original or the serialised value can fail independently. | 15 first calls and all 225 ordered pairs across query, URL-encoded and multipart requests. |
| [File publication](../spec/publication.spock) | [A single writer](conformance/publication.test.ts) encounters an interrupted rename or removal, a replacement file and a retry. | Spock explores 639 states for two paths. In CI, Vitest and Tear sample histories on disk. |

At the [Fetch success boundary](https://fetch.spec.whatwg.org/#ok-status), 299 uses the `2XX` schema and 300 falls back to `default` in both response models. The HTTP observer checks a JSON `bigint`, an object with `toJSON()`, a concrete `+json` type selected from `application/*` and JSON fields in both multipart and URL-encoded forms. An overflow during serialisation must stop the call before authorisation.

### Parameters and forms

The models below cover [Swagger 2.0](https://spec.openapis.org/oas/v2.0.html#parameter-object) and OpenAPI [3.0.4](https://spec.openapis.org/oas/v3.0.4.html#parameter-object), [3.1.2](https://spec.openapis.org/oas/v3.1.2.html#parameter-object) and [3.2.1](https://spec.openapis.org/oas/v3.2.1.html#parameter-object). Shared rules run against several versions. The [3.2 models](#shared-behaviour-and-openapi-32) cover changes such as applying an encoding to each item of a named array.

Counts are distinct model inputs. One input can have several concrete examples. Each takes one transition to exercise and one to reset the observer. A reset makes no HTTP request.

| Model | Inputs | What the observer checks |
| --- | --: | --- |
| [Parameter lists](../spec/sources.spock) | 87 | [Parameter identity](conformance/sources.test.ts) within and across two lists, path requirements and the difference between an absent value and an empty string. |
| [Style declarations](../spec/styles.spock) | 288 | [Generation and diagnostic locations](conformance/styles.test.ts) for four locations, seven styles plus omission, three settings for `explode` and three value shapes. |
| [Parameter values](../spec/parameters.spock) | 237 | [Compile all 237 calls in each dialect](conformance/parameters.test.ts) and check the URLs, headers, cookie arguments and hooks. Required styled parameters reject empty collections. JSON parameters can carry those same collections. |
| [Header values](../spec/headers.spock) | 120 | [Completed expansions](conformance/headers.test.ts) cover every byte and U+0100 in text and JSON. Check that Unicode in JSON headers round-trips through ASCII escapes. Reject [invalid field values](https://www.rfc-editor.org/rfc/rfc9110.html#section-5.5) before authorisation, including exposed Swagger tab separators that [Fetch](https://fetch.spec.whatwg.org/#concept-header-value-normalize) would strip. |
| [Object members](../spec/members.spock) | 192 | [Two members](conformance/members.test.ts) can each be absent, null, blank or text. Check bare keys, equals signs and separators against [RFC 6570 section 3.2.1](https://www.rfc-editor.org/rfc/rfc6570.html#section-3.2.1). |
| [URI escaping](../spec/escaping.spock) | 312 | [Raw paths, queries and forms](conformance/escaping.test.ts) for twelve character classes and their ordered pairs, including all ASCII characters and 484 spellings of percent triplets. Compare [form encoding](https://url.spec.whatwg.org/#concept-urlencoded-serializer) with URI expansion. |
| [Swagger collections](../spec/collections.spock) | 219 | [Parameter and Items Objects](conformance/collections.test.ts) control each delimiter and the number of fields. [Deeper arrays and invalid declarations](conformance/collection-items.test.ts) have separate tests. |
| [Array elements](../spec/items.spock) | 70 | [Seven array shapes](conformance/items.test.ts) in ten layouts. Holes and inherited indices cannot supply values. A custom iterator cannot replace the validated elements. |
| [Request media](../spec/media.spock) | 176 | [Selection](conformance/media.test.ts) by specificity and parameters, including quoted values, raw bytes and UTF-8 labels. |
| [Encoding declarations](../spec/encodings.spock) | 152 | [Generation and JSON Pointers](conformance/encodings.test.ts) across both form types, including [conditional fields and JSON alternatives](conformance/multipart-content.test.ts), unsupported codecs and undefined styles. |
| [Conditional declarations](../spec/conditions.spock) | 60 | [Form, part and item rules](conformance/conditions.test.ts) for both arms of a conditional. Omitted, constant and data-dependent guards exercise [JSON Schema Core section 10.2.2](https://json-schema.org/draft/2020-12/json-schema-core#section-10.2.2). |
| [Media alternatives](../spec/choices.spock) | 180 | [Media lists](conformance/choices.test.ts) with one encoding for URL-encoded fields, explicit multipart headers or file selection by `Blob.type`. |
| [URL-encoded forms](../spec/urlencoded.spock) | 102 | [Raw request bodies](conformance/urlencoded.test.ts) distinguish field delimiters from escaped data for styles, content types and omitted fields. |
| [Multipart forms](../spec/multipart.spock) | 178 | [Part names, filenames, media types, order and bytes](conformance/multipart.test.ts). [OpenAPI 3.0](https://spec.openapis.org/oas/v3.0.4.html#encoding-object) ignores style options here. [OpenAPI 3.1](https://spec.openapis.org/oas/v3.1.2.html#encoding-object) gives explicit options precedence over `contentType`. |
| [Field names](../spec/names.spock) | 276 | [Fields and object members](conformance/names.test.ts) retain order and legal repetitions. Check `propertyNames` before and after line break and Unicode conversion, including exploded, `deepObject` and packed keys. Check collisions separately after [FormData escaping](https://html.spec.whatwg.org/multipage/form-control-infrastructure.html#multipart-form-data-encoding-algorithm). |
| [Renamed fields](../spec/renamed.spock) | 60 | [Compare the emitted parts](conformance/renamed.test.ts) with both declarations when a line break or an unpaired surrogate selects a second field. In 3.1 a joined array uses a single part. In 3.2 each primitive has its own part. [Nested tests](e2e/normalised-multipart.test.ts) also compare child encodings. |
| [Line breaks](../spec/linebreaks.spock) | 371 | [Single and repeated text fields](conformance/linebreaks.test.ts) must satisfy length limits on input, when reading members for serialisation and after Fetch converts lone CR and LF to CRLF. Vary both reads of a getter across lengths two to five and compare the bytes of JSON parts, files and URL-encoded values. |
| [Field schemas](../spec/fields.spock) | 504 | [Named and dynamic fields](conformance/fields.test.ts) must satisfy each matching pattern and named rule. Check local fallbacks and unevaluated keys through references and `allOf`. |
| [Conditional parts](../spec/branches.spock) | 60 | [Generated requests](conformance/branches.test.ts) apply defaults to keys evaluated by successful branches. The same model inputs cover 300 submissions across 30 declarations. Check repeated values, files, JSON and text against [JSON Schema Core section 11.3](https://json-schema.org/draft/2020-12/json-schema-core#section-11.3). |
| [Field constraints](../spec/overlays.spock) | 80 | [Typed fields](conformance/overlays.test.ts) with constraints in `oneOf`, `anyOf`, `allOf` and conditional branches. Compare the same limits with and without an explicit type in the branch. |
| [Field encodings](../spec/variants.spock) | 108 | [Named and patterned fields](conformance/variants.test.ts) share an Encoding Object. Verify that the selected branch determines whether to serialise a value or send the original bytes. |
| [Operation isolation](../spec/isolation.spock) | 40 | [Compare the same upload](conformance/isolation.test.ts) in clients generated separately and together. A shared limit counts bytes for a file, code points for text and items for an array, in either declaration order. Reusing the limit under `if` or `dependentSchemas` must preserve each branch’s field type and both alternatives of an active `anyOf`. |
| [Projected parts](../spec/representations.spock) | 90 | [JSON conversion](conformance/representations.test.ts) can change which branch applies. Check part counts, media types, bytes and rejection before authorisation. |
| [Field assertions](../spec/assertions.spock) | 848 | [Single and repeated parts](conformance/assertions.test.ts) honour `const`, `enum` and negative schemas when `type` is absent. All 64 ordered pairs of eight values distinguish failures in either item and test both orders of an array literal. Across 44 declarations the client receives 1,640 submissions. |
| [Binary values](../spec/binary.spock) | 320 | [Raw uploads](conformance/binary.test.ts) require a file even without a size limit. Check request and reply octet limits on whole bodies, single files and either position in a pair, including equivalent bounds under references, negation and conditional schemas. |
| [Multipart replies](../spec/replies.spock) | 702 | [Six statuses across four response branches](conformance/replies.test.ts) each receive 117 distinct messages. Vary legal headers across absent, single and repeated values. Isolate malformed inputs on a valid singleton. Check 21 failure causes and preserve the HTTP status and headers. |

### Array annotations

| Model | Inputs | What the observer checks |
| --- | --: | --- |
| [Evaluated indices](../spec/indices.spock) | 240 | [Four generated operations](conformance/indices.test.ts) expose the indices left for `unevaluatedItems` after `anyOf`, `prefixItems`, `items` and bounded `contains`. Reuse an array of up to three elements, reverse the branches and compare both modern dialects. |

### Shared behaviour and OpenAPI 3.2

Use the [OpenAPI 3.2.1 specification](https://spec.openapis.org/oas/v3.2.1.html) for the added features. The [document checks](property/dialect-documents.test.ts) validate examples against the published schemas and check semantic restrictions separately. For example, the structural schema allows `explode: false` on a cookie but the [parameter rules](https://spec.openapis.org/oas/v3.2.1.html#parameter-object) forbid it. Counts below exclude the reset between inputs.

| Model | Inputs | What the observer checks |
| --- | --: | --- |
| [Shared operation](../spec/equivalence.spock) | 240 | [Five versions](conformance/equivalence.test.ts) run 48 inputs each. Compare all ten pairs for path and operation parameters, UTF-8 bytes, validation before authorisation, response status and invalid bodies. |
| [HTTP methods](../spec/operations.spock) | 270 | [Operations and overrides](conformance/operations.test.ts) check case-sensitive method names, `QUERY` bodies, relative Path Item references under `$self`, security scheme URIs, plugin views and Fetch restrictions. Hegel and the [Lean alias examples](conformance/schema-aliases.test.ts) check tag hierarchies through the same [plugin](conformance/tags.ts). |
| [Discriminator hints](../spec/hints.spock) | 160 | [Five tag cases](conformance/hints.test.ts) cross explicit and implicit mappings with `anyOf` and `oneOf` and eight combinations of fields. Check request and response hints separately from acceptance, including read-only and write-only fields. |
| [Whole query](../spec/wholequery.spock) | 70 | [24 declarations and 46 calls](conformance/wholequery.test.ts) check parameter overrides, query exclusivity, absent and empty queries, text, JSON, forms and reserved path characters. |
| [Document identity](../spec/identity.spock) | 216 | [Device authorisation](conformance/identity.test.ts) checks reference reads, inherited, replaced and cleared security requirements, both server schemes for all nine flows and the metadata passed to the hook. The differential task also checks nine declarations against both official schemas. |
| [Cookies](../spec/cookies.spock) | 134 | [10 declarations and 124 calls](conformance/cookies.test.ts) compare grouped values, quoted, literal and escaped bytes, repeated names, credential replacement and the header passed to the cookie hook. |
| [Streaming records](../spec/records.spock) | 380 | [SSE, JSON Lines, NDJSON and JSON Text Sequences](conformance/records.test.ts) arrive in one chunk and in single bytes. Check up to three records, per-item and whole-array validation, incomplete records, event IDs and cancellation. [Separate client tests](e2e/sequences.test.ts) cover the 1 MiB boundary across CRLF splits and `int64` retry delays. |
| [Stream lifetime](../spec/streams.spock) | 9 | [Five media types](conformance/streams.test.ts) distinguish caller return, abort, disconnection and invalid data before the first read, during a read or while collecting a response. Check the original error and reader release. |
| [Encoding by name](../spec/named.spock) | 81 | [51 requests, two 3.1 controls and 28 independent responses](conformance/named.test.ts) check the order and bytes of repeated fields in whole queries and forms. Distinguish a singleton list from a scalar and malformed JSON from invalid data. |
| [Ordered multipart](../spec/ordered.spock) | 141 | [Independent MIME messages](conformance/ordered.test.ts) exercise prefix and remaining parts, header scope, nesting, 100 sender and receiver combinations, and invalid declarations. A [separate client test](e2e/multipart32.test.ts) compares the full request bytes and decoded parts for an `int64`, an image and a nested message with a different image. |

### Check a new rule

1. Identify the specification and dialect. Separate invalid declarations from undefined behaviour and client limitations. For example, of the 288 [style declarations](../spec/styles.spock) per version, 99 have defined expansions, 171 use a style in the wrong location and 18 have undefined combinations of shape and `explode`. The client rejects the latter two groups for different reasons.
2. Extend an existing model or add `spec/<name>.spock` and `tests/conformance/<name>.test.ts`. Link the pair here. Keep the expected results independent of production helpers. The [inventory test](conformance/trace.test.ts) checks model names, files and input counts. It fails on any `spock lint` finding, including an unreachable branch or redundant guard.
3. Check the public effect. For example, decoding a form before inspecting its bytes can hide a missing part header or an escaped separator. An empty array can satisfy the schema but cannot produce a required repeated part. Include a valid input that differs only in the field under test.
4. In a temporary checkout, change the model transition while leaving its invariant intact. Confirm that exploration or proof fails. Restore the model and break only the implementation. The corresponding Vitest test should fail on a concrete observation. Replay after restoring the implementation.

To compare uncommitted model edits with the last commit, run [`bun run spock diff --base HEAD`](https://spocklang.dev/diff.md). Spock can match states by renaming concrete values. It counts parallel steps with the same start and end states as one transition. Even if the verdict is `identical`, rerun the proofs and replay the traces with their original action arguments.

When a case can reject a request, pass the exact diagnostic to [`send`](conformance/transport.ts) as its third argument. An omitted or mismatched diagnostic lets the error escape. Check whether the request was sent and which hooks ran. An empty multipart message and a rejected upload can both yield an empty list of parts.

For every expected body or parameter validation failure, pass [`validationIssues(...expected)`](conformance/issues.ts) as the fourth argument. `send` requires a non-empty Zod issue list and awaits the inspection callback. Match each code and path, including root errors, array indices and nested union branches. Two constraints can report the same code at the same path. In that case, vary one constraint at a time and check a neighbouring valid input too.

For a shared rule, compare the same input with the constraint written inline, referenced from another operation and reused under different conditions. Check values below, at and above the limit in each unit. For instance, `😀` is one Unicode code point and four UTF-8 bytes. Changing the order of operations must preserve both the request bytes and any rejection before authorisation.

The [write verification job](../verification/writes/README.md) uses Spock's coverage engine to check guards and mutations. It rejects hidden actions, unsupported probes and truncated searches. Put each guard on the action. Repeating it in `next` can hide the input that would exercise it. Each guard needs a distinct sequence ending in a call refused when only that guard fails.

Each `boundary` or `flip` write needs an allowed example that distinguishes the changed comparison. For example, checking 200 and 404 alone misses a client that treats 300 as a success. Several comparisons can share an example. Vitest checks the arguments of every guard and comparison witness against `spock x types` and compares the state and transition counts with the stock CLI.

To investigate a missing example, [run the Z3 probes](../verification/writes/README.md) and inspect `models.replies.opportunities` in `inventory.json` for the replies model. A missing example alone is inconclusive. A new unresolved write or a change to the recorded assumptions fails CI until you review the evidence.

### Limits

- Check the actual value [before authorisation](conformance/parameter-boundaries.test.ts) when a schema admits multiple shapes. The declaration tests distinguish malformed input from undefined combinations such as `deepObject` with `explode: false`. Rejecting undefined forms, unsupported transfer encodings and ambiguous names is client policy.
- Finite examples cover the listed combinations. They do not cover every Unicode sequence, nested object, combination of conditional schemas, equally specific media type tie or stream split. File bounds apply to decoded bytes and do not limit buffering.
- The request observer checks the [Fetch request and callback order](conformance/transport.ts). The application supplies the final cookie encoding. Browser cookie policy, the server's interpretation of a request and a custom Fetch implementation are outside these models.
- The multipart observer groups missing and malformed closing delimiters by the parser's error class. It ignores the parser's message text. When a client diagnostic names a part's media type, the observer checks it against the original headers.
- The JSON Schema comparison covers the selected vocabularies and examples. It checks the generated validator's acceptance of JSON values. Static types can be broader. For example, a TypeScript array type cannot enforce `uniqueItems`.

### Replay and exhaustive runs

`bun run test:tear` uses `tear-spock` to check 24 file histories of up to eight steps and 16 request histories of up to twelve steps. Tear requires each label in at least 1% of passing histories. With these run counts, each label must appear at least once after initialisation.

- [File publication](conformance/publication.tear.ts) records file replacements, successful writes, interruptions and refusals.
- [Request projection](conformance/projection.tear.ts) records each request target and input sample separately. The [transition test](conformance/projection.test.ts) checks every ordered pair of submissions.

On failure, prefix the printed replay command with `bun run` and append `--twice` to confirm the reduced history. Keep a failing history as a Vitest regression. To try another seed, run `bun run tear test --host 'node tests/conformance/projection.tear.ts' --runs 16 --seed 42`.

Run `bun run test:exhaustive` after changing schema composition, object evaluation, file ownership or the trace helper. This takes several minutes and runs separately from CI.

- [Nested integer schemas](exhaustive/projections.test.ts) compiles and executes eight equivalent declarations at each of 2,801 positions through depth four. Each generated schema checks five values. A failing name such as `GroupedCase31` identifies the spelling and the zero-based index in `paths()`.
- [Object evaluation](exhaustive/objects.test.ts) checks all 164,025 ordered pairs of inputs. Each trace reuses a mutable object so the next parse can expose stale annotations.
- [File publication](exhaustive/publication.test.ts) replays a shortest history for each observed state in a fresh directory and tries all 16 operations from there. It checks 10,224 transitions. The model assumes each replacement has a fresh file identity. It excludes concurrent writers, identity reuse and crashes inside a filesystem operation.

The [JSON Schema tests](conformance/json-schema.test.ts) run 1,509 Draft 2020-12 examples from 63 files in the [upstream suite](../vendor/json-schema-test-suite) through validators generated for both OpenAPI 3.1 and 3.2. They include `format` annotations and five optional files covering dynamic scope, regular expressions, large multiples and non-schema positions. Each test resolves references from its supplied documents.

The runner checks every top-level validation file for new applicable cases. The [dialect tests](unit/input/schema-dialects.test.ts) separately check that unsupported custom vocabularies produce a diagnostic. Format assertions, other drafts and the remaining optional files are outside this comparison. Review any changes to the per-file counts when updating the submodule.

## Test changes to the specification tables

Run `bun run test tests/property`. The tests use local copies of the [OpenAPI schemas](../vendor/openapi/README.md). Hegel records failing examples under each property's database key.

- [References](property/references.test.ts) checks that a broken reference points to the right field, including names with a slash or tilde. The same reference in an example or default must have no effect.
- [Operation descriptions](property/operation-docs.test.ts) checks which description wins along an OpenAPI 3.1 reference chain and where the schema comes from.
- [Generated annotations](property/annotations.test.ts) checks the JSDoc attached to each method, input type, enum member and inline enum field. A description on a neighbouring declaration cannot satisfy the check.
- [Operation contracts](property/operation-contracts.test.ts) checks dotted parameter names, optional queries and required bodies in typed calls and HTTP requests. It also compares the bytes of successful and unsuccessful spreadsheet responses.
- [Collection types](property/collection-types.test.ts) checks enum arrays and typed dictionaries with `null` first or last in the type list.
- [Swagger arrays](property/swagger-arrays.test.ts) checks the same positional constraints in TypeScript, Zod and both sides of Fetch. `mise run differential` also compares generated examples with a Draft 4 validator.
- [Array bounds](property/array-bounds.test.ts) checks generated clients on both sides of the declared length limits. An invalid request must stop before Fetch and an invalid response must keep its status.
- [Constraints](property/constraints.test.ts) compares the enum values exported by a generated module with the values allowed by the chosen bounds and exclusions.
- [Object keys](property/object-keys.test.ts) combines named fields, overlapping patterns and fallbacks, including keys such as `__proto__`.
- [Multipart](property/multipart.test.ts) checks name collisions and the length of single and repeated values against Fetch's own serialisation. It also sends text, numbers, booleans, JSON and arbitrary file bytes through Fetch and decodes the original bytes with the generated client.
- [Shared multipart fields](property/multipart-isolation.test.ts) swaps which name takes a list and which takes text. The same condition written inline or through a reference must produce identical part names, order, headers and bytes.
- [URL-encoded forms](property/form-encoding.test.ts) checks raw field names, separators and escaped values with repeated names, reserved characters and non-ASCII text.
- [Operations](property/operations.test.ts) checks the actual Fetch request for Swagger collection formats and OpenAPI parameter locations. It also checks status matching and response validation.

## Check generated clients

[Compilation tests](e2e/compile.test.ts) check the generated TypeScript with and without the client under NodeNext and bundler resolution. They check enum constants and types in each combination and discover OpenAPI documents in `fixtures/schemas` and `spec`.

[Public schema tests](e2e/schemas.test.ts) build a browser bundle with Bun, execute it in Node.js and check that unrelated enum values disappear while recursive validation still works.

Add a fixture when an inline schema cannot capture a regression. Keep each new input small. For an intentionally invalid document, add its path and expected diagnostic code to the `invalid` table. The suite compiles all other clients with unused checks enabled.

The [minimum versions job](../.github/workflows/main.yml) runs the [deep schema](e2e/schema-depth.test.ts) and [multipart](e2e/multipart.test.ts) tests on Linux ARM64. A deep type can pass on x64 and fail during type stripping on ARM64.

When a generated file fails to load, try the same file with the latest stable Node.js and the oldest supported release. Check it with `tsc` and isolate the import from the generated runtime. If an engine defect only affects earlier versions, verify the first working release on each affected line and update `engines.node` and CI together. Fix deviations from the relevant standard in the generator or client.

## Check the npm package

Run `bun run build` followed by `bun run test:pack`. The [package test](pack/package.test.ts) needs npm registry access. CI runs it on Node.js 22, 24, and 26.

1. Check the tarball with [publint](https://publint.dev/docs/cli) in strict mode and [Are the Types Wrong?](https://github.com/arethetypeswrong/arethetypeswrong.github.io/blob/main/packages/cli/README.md) with the `esm-only` profile.
2. Install that tarball in a temporary project and compile the [TypeScript consumer](pack/consumer.ts). The consumer imports both public entry points. The test uses `tsc --listFiles` to check that the consumer loads every published declaration. Check ESM imports and verify that CommonJS resolution fails.
3. Run both CLI names and compare their generated clients. Compile the generated client with `rewriteRelativeImportExtensions` and run a multipart upload in a separate project where only Zod is installed. Then install the optional parser and check a typed multipart response.
