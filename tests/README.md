# Testing

Run `git submodule update --init` to fetch the pinned JSON Schema tests. Run `bun run test` to start Vitest on Node.js. The tests use local files and loopback HTTP servers. They work before the first build. Pass a directory or file to narrow the run, for example `bun run test tests/property`.

Run `bun run typecheck` to check the source, tests, and tool configuration together. The TypeScript projects created during tests live in temporary directories. They model consumers of the generated code.

## Choose a regression test

| What changed | Where to test it | What to check |
| --- | --- | --- |
| OpenAPI input and references | [Input tests](unit/input) | The resolved document, the diagnostic code and location, or the requests received by a local server |
| Generated types | [Schema tests](unit/compiler/schemas.test.ts) | A consumer can import and use the generated types. Include a rejected use with `@ts-expect-error` when the types must exclude a value. |
| Fetch behaviour | [Transport tests](unit/runtime/fetch.test.ts) | The URL, headers, and body sent over HTTP, or the result the caller receives |
| Generated validation | [Client validation tests](e2e/validation.test.ts) | Invalid inputs fail before authorisation. Invalid responses retain their status and headers. |
| Request encoding | [Parameters and forms](e2e/requests.test.ts), [media ranges](e2e/request-media.test.ts) and [encoded uploads](e2e/encoded-upload.test.ts) | Check which fields, bytes and media type reach Fetch. Missing required fields and ambiguous media types must fail before authorisation. |
| Plugins and output files | [Public API tests](unit/api.test.ts) | Plugin effects, diagnostics, and files left on disk after success or failure |
| Invariants across many inputs | [Hegel properties](property) | Reordering schemas preserves output. Path and query values survive URL encoding. Keep each property's database key stable for replay. |
| CLI and documentation | [End-to-end tests](e2e) | Run the generated TypeScript directly in Node.js and check the request and response. The Docs7 tests run examples directly from the guides. |

Avoid snapshots of entire generated files. A change to whitespace or declaration order should leave a type test green. Compare output text when the text itself matters, such as a documentation comment or deterministic generation.

## Check conformance

After [setting up the project](../README.md#development), run `mise run conformance`. This runs `mise run models` and `bun run test tests/conformance`. CI runs the models once and includes the Vitest tests on every supported Node.js version.

[Spock](https://github.com/leostera/spock) explores the reachable states of each model and uses Z3 to prove its safety properties by induction. Mise installs Z3 for the task. A proof applies to the model. To check the implementation, Vitest records calls to generated clients and to `writeFiles`.

[The trace helper](conformance/trace.ts) checks complete states and action arguments against `spock types`. It uses `vitest-spock` to reject traces that skip an action or take a step the model forbids. Reordering JSON fields or spelling `authorize` as `State::authorize` leaves the coverage counts unchanged.

| Model | Observations | Coverage |
| --- | --- | --- |
| [Object keys](../spec/objects.spock) | [Six generated schemas](conformance/objects.ts) check overlapping patterns and keys evaluated by successful branches. | All 405 states for four keys and three policies for additional properties. Run each state with frozen inputs, a reused object and an object with hidden or inherited keys. |
| [HTTP exchange](../spec/exchange.spock) | [Generated clients](conformance/exchange.test.ts) validate an `int64`, obtain credentials, apply cookies, send a request and interpret the reply. | All 85 states and 201 transitions for three integers, two header values and statuses 200, 201 and 404. Repeat every transition for each of the five request representations below. |
| [File publication](../spec/publication.spock) | [A single writer](conformance/publication.test.ts) encounters an interrupted rename or removal, a replacement file and a retry. | Spock explores 639 states for two paths. In CI, Vitest and Tear sample histories on disk. |
| [Parameter declarations](../spec/styles.spock) | [The input reader](conformance/styles.test.ts) accepts a defined expansion or reports `INPUT_PARAMETER` at its source. | 288 combinations per OpenAPI version. Cross four locations, seven styles plus omission, three settings for `explode` and three value shapes. |
| [Parameter values](../spec/parameters.spock) | [Generated clients](conformance/parameters.test.ts) expose the URL, headers, cookie arguments and order of hooks. | 237 cases per version, including omitted values and single JSON or text representations. |
| [Swagger collections](../spec/collections.spock) | [Parameter and Items Objects](conformance/collections.test.ts) control each delimiter and the number of fields. | 219 cases across paths, headers, queries and both form types. [Deeper arrays and invalid declarations](conformance/collection-items.test.ts) have separate regression tests. |
| [Encoding declarations](../spec/encodings.spock) | [Generation](conformance/encodings.test.ts) succeeds or reports a diagnostic with its JSON Pointer. | 152 cases across both OpenAPI versions and both form types, including [conditional fields and JSON alternatives](conformance/multipart-content.test.ts), unsupported codecs and undefined styles. |
| [URL-encoded forms](../spec/urlencoded.spock) | [Raw request bodies](conformance/urlencoded.test.ts) distinguish field delimiters from escaped data. | 102 cases per version covering styles, content types and omitted fields. |
| [Multipart forms](../spec/multipart.spock) | [Parsed request parts](conformance/multipart.test.ts) retain names, filenames, media types, order and bytes. | 89 cases per version. OpenAPI 3.0 ignores style options here. OpenAPI 3.1 gives explicit options precedence over `contentType`. |
| [Repeated submissions](../spec/projection.spock) | [One input object](conformance/projection.ts) changes between calls and during serialisation. | 12 first calls and all 144 ordered pairs across query, URL-encoded and multipart requests. |

The OpenAPI versions are [3.0.4](https://spec.openapis.org/oas/v3.0.4.html#parameter-object) and [3.1.2](https://spec.openapis.org/oas/v3.1.2.html#parameter-object). The declaration tests distinguish invalid inputs from combinations with undefined behaviour. The client rejects both. For a schema that admits several shapes, check the [actual value before authorisation](conformance/parameter-boundaries.test.ts).

Each declaration or wire example takes one step to run and one to reset its observer. [The trace helper](conformance/trace.ts) counts both transitions. A reset is not another request. Keep the expected values independent of the generator and the client. In particular, decoding a form before inspecting it can hide a missing part header or an escaped separator.

The HTTP observer reads the request that reaches Fetch. It checks a JSON `bigint`, an object with `toJSON()`, a concrete `+json` type selected from `application/*` and JSON fields in both multipart and URL-encoded forms. An overflow introduced during serialisation must stop the call before authorisation.

`bun run test:tear` uses `tear-spock` to check 24 file histories of up to eight steps and 16 request histories of up to twelve steps. On failure, prefix the printed replay command with `bun run` and append `--twice` to confirm the reduced history. Keep a failing history as a Vitest regression. To try another seed, run `bun run tear test --host 'node tests/conformance/projection.tear.ts' --runs 16 --seed 42`.

Run `bun run test:exhaustive` after changing object evaluation, file ownership or the trace helper. This takes several minutes and runs separately from CI.

- [Object evaluation](exhaustive/objects.test.ts) checks all 164,025 ordered pairs of inputs. Each trace reuses a mutable object so the next parse can expose stale annotations.
- [File publication](exhaustive/publication.test.ts) replays a shortest history for each observed state in a fresh directory and tries all 16 operations from there. It checks 10,224 transitions. The model assumes each replacement has a fresh file identity. It excludes concurrent writers, identity reuse and crashes inside a filesystem operation.

The [JSON Schema tests](conformance/json-schema.test.ts) run 977 Draft 2020-12 examples from 34 files in the [upstream suite](../vendor/json-schema-test-suite) through generated validators. References resolve from each test's supplied documents. When updating the submodule, review the draft selectors and example counts before changing the expected totals.

## Test changes to the specification tables

Run `bun run test tests/property`. The tests use local copies of the [OpenAPI schemas](../vendor/openapi/README.md). Hegel records failing examples under each property's database key.

- [References](property/references.test.ts) checks that a broken reference points to the right field, including names with a slash or tilde. The same reference in an example or default must have no effect.
- [Operation descriptions](property/operation-docs.test.ts) checks which description wins along an OpenAPI 3.1 reference chain and where the schema comes from.
- [Array bounds](property/array-bounds.test.ts) checks generated clients on both sides of the declared length limits. An invalid request must stop before Fetch and an invalid response must keep its status.
- [Constraints](property/constraints.test.ts) compares the enum values exported by a generated module with the values allowed by the chosen bounds and exclusions.
- [Object keys](property/object-keys.test.ts) combines named fields, overlapping patterns and fallbacks, including keys such as `__proto__`.
- [Multipart](property/multipart.test.ts) checks names that collide after Fetch escapes them. It also sends text, numbers, booleans, JSON and arbitrary file bytes through Fetch and decodes the original bytes with the generated client.
- [URL-encoded forms](property/form-encoding.test.ts) checks raw field names, separators and escaped values with repeated names, reserved characters and non-ASCII text.
- [Operations](property/operations.test.ts) checks the actual Fetch request for Swagger collection formats and OpenAPI parameter locations. It also checks status matching and response validation.

## Check generated clients

[Compilation tests](e2e/compile.test.ts) check the generated TypeScript with and without the client under NodeNext and bundler resolution. They check enum constants and types in each combination and discover OpenAPI documents in `fixtures/schemas` and `spec`.

[Public schema tests](e2e/schemas.test.ts) build a browser bundle with Bun, execute it in Node.js and check that unrelated enum values disappear while recursive validation still works.

Add a fixture when an inline schema cannot capture a regression. Keep each new input small. For an intentionally invalid document, add its path and expected diagnostic code to the `invalid` table. The suite compiles all other clients with unused checks enabled.

## Check the npm package

Run `bun run build` followed by `bun run test:pack`. The [package test](pack/package.test.ts) needs npm registry access. CI runs it on Node.js 22, 24, and 26.

1. Check the tarball with [publint](https://publint.dev/docs/cli) in strict mode and [Are the Types Wrong?](https://github.com/arethetypeswrong/arethetypeswrong.github.io/blob/main/packages/cli/README.md) with the `esm-only` profile.
2. Install that tarball in a temporary project and compile the [TypeScript consumer](pack/consumer.ts). Check ESM imports and verify that CommonJS resolution fails.
3. Run both CLI names and compare their generated clients. Compile the generated client with `rewriteRelativeImportExtensions` and run a multipart upload in a separate project where only Zod is installed. Then install the optional parser and check a typed multipart response.
