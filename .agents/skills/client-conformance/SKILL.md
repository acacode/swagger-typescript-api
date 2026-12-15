---
name: client-conformance
description: Check JSON Schema validation, OpenAPI parameters, multipart messages, generated Fetch clients and file publication against the Spock models. Use when changing these behaviours, investigating a Vitest trace or replaying a Tear counterexample.
---

# Client conformance

Last checked against `97a1979453e3aece53392aed8229c13e5d21881c`. Start at the repository root. Inspect changes since that commit, including uncommitted work and new files.

```sh
git status --short
git diff 97a1979453e3aece53392aed8229c13e5d21881c -- src spec tests package.json bun.lock tsconfig.json knip.config.ts mise.toml .github/workflows/main.yml .gitmodules vendor/openapi vendor/json-schema vendor/json-schema-test-suite vendor/spock verification
```

## Find the relevant property

Use the [model inventory](../../../tests/README.md#check-conformance) for input counts, assumptions and links to the concrete observers. Each `spec/<name>.spock` has a matching `tests/conformance/<name>.test.ts`. The inventory test checks names, observer files and the documented input counts of models that use a reset action.

| Models | Code to compare | What a failure can mean |
| --- | --- | --- |
| All models | `tests/conformance/trace.test.ts` checks each model and its witness inventory separately. | A skipped witness test means `STA_SPOCK_INVENTORY` was unset. A missing model in a supplied inventory fails the test. |
| `objects` | `TypeTranslator.translate` in `src/compiler/translate.ts`, `compilePatterns` and `remainingProperties` in `src/compiler/containers.ts`, `objectValidator` in `src/compiler/validators.ts` and `objectSchema`, `patternProperties`, `anyOfSchema` and `unevaluatedProperties` in `src/runtime/validation.ts` | A missing key passes as required, an overlapping rule is lost or a failed branch or previous parse marks a key as evaluated. |
| `sources`, `styles`, `collections` | `dialectTables` in `src/assets.ts`, `isParameterStyle` in `src/dialects/positions.ts`, `merged`, `checkDeclaration` and `swaggerStyle` in `src/dialects/parameters.ts`, `supportsQueryStyle` in `src/dialects/encoding.ts` | The client accepts an invalid declaration, loses an override, allows an empty Swagger value or ignores an inner collection delimiter. |
| `parameters`, `headers`, `members`, `escaping`, `items` | `expandField`, `parameterFields`, `simpleParameter`, `invalidHeaderValue`, `namedParameters`, `appendQuery`, `encodeCookie` and `applyCookies` in `src/runtime/parameters.ts` | A name, separator, escape, blank item or repeated cookie changes. Fetch strips a header value. A gap or an iterator supplies a different value from the one validated. |
| `encodings`, `conditions`, `choices` | `encodingFields` in `src/assets.ts`, `schemaLayers` in `src/dialects/positions.ts`, `conditionalBranches` in `src/dialects/predicate.ts` and `formEncodings` and `multipartEncoding` in `src/dialects/encoding.ts` | A dead branch changes the available fields, an unsupported encoding is accepted or a media choice is ambiguous. Check the diagnostic code and JSON Pointer. |
| `fields`, `branches`, `overlays`, `assertions`, `binary` | `translateMultipart` and `partValues` in `src/compiler/multipart.ts`, `rawFile` and `binaryProjection` in `src/dialects/content.ts`, `wireConstraints` and `binaryMaxLength` in `src/compiler/translate.ts`, `withBinaryLimit` in `src/compiler/constraints.ts` and `checked` in `src/compiler/validators.ts` | A fallback hides an applicable declaration, a raw upload admits text, a byte limit counts characters or a repeated part becomes one JSON value. |
| `variants`, `isolation`, `representations` | `scopedForms`, `projectionKeys` and `wireKey` in `src/compiler/multipart.ts`, `formBranch` in `src/runtime/validation.ts` and `requestPart` and `wireKind` in `src/runtime/request.ts` | A shared reference gives one field the type of another, an inactive branch changes the encoding, or a `toJSON()` result changes how many parts to send. Test both orders with `tests/property/multipart-isolation.test.ts`. |
| `media`, `urlencoded`, `multipart`, `names`, `renamed`, `linebreaks` | `selectMedia`, `formContent`, `urlEncodedBody`, `multipartFile`, `appendValue`, `textProjection`, `styledProjection`, `multipartBody`, `partStyle`, `partChanged` and `checkedForm` in `src/runtime/request.ts` | The sent bytes disagree with their media type, a separator is escaped as data, names collide after conversion or repeated parts change order. Check length limits on the supplied value, the value read during serialisation and the text after line break conversion. |
| `exchange`, `projection`, `replies` | `compileOperation` and `operationDescriptor` in `src/emit/operations.ts` and `requestParameter` and `authorizeRequest` in `src/runtime/parameters.ts`, `multipartResponse` in `src/runtime/response.ts` and `requestBody` and `decodeResponse` in `src/runtime/fetch.ts` | A changed value reaches authorisation, a response selects the wrong schema, invalid parts pass or an error loses HTTP metadata. |
| `indices` | `arrayType` in `src/compiler/containers.ts` and `containsItems`, `mergedIndices` and `unevaluatedItems` in `src/runtime/validation.ts` | An omitted `items` marks all indices, a failed branch contributes matches or overlapping indices count twice. |
| `equivalence`, `operations`, `identity` | `dialectTables` in `src/assets.ts`, `registerPosition` in `src/input/schema-resources.ts`, `checkFetchMethod` in `src/dialects/methods.ts` and `securityFor` in `src/dialects/security.ts` | Equivalent descriptions diverge. An additional HTTP method changes case, a relative reference uses the retrieval URL in place of `$self` or the hook receives the wrong scheme. |
| `hints` | `discriminatorHint` in `src/compiler/discriminator.ts` and `discriminatorHelper` in `src/compiler/validators.ts` | A mapping changes validation, or the wrong target wins for a missing or unknown tag. |
| `wholequery`, `cookies` | `checkQueryLocations` in `src/dialects/parameters.ts` and `wholeQuery` in `src/runtime/request.ts` and `cookiePair` and `applyCookies` in `src/runtime/parameters.ts` | A whole query collides with a query parameter, an empty query loses its delimiter or the hook changes cookie quotes and order. |
| `records`, `streams` | `mediaEntry` in `src/dialects/content.ts` and `eventParser` in `src/runtime/media.ts` and `recordParser`, `parseNdjson`, `recordStream` and `decodeSequence` in `src/runtime/response.ts` | Splitting bytes changes a record. An event inherits the wrong ID, an incomplete item passes or a failed stream stays locked. |
| `named`, `ordered` | `translateMultipart` in `src/compiler/multipart.ts` and `orderedPart` in `src/runtime/media.ts`, `writeSequence` and `nestedForm` in `src/runtime/request.ts` and `multipartStream` in `src/runtime/response.ts` | An encoding applies to the whole array instead of each named item. An ordered part picks the wrong media type, nested boundary, disposition or header scope. |
| `publication` | `fileId`, `readManifest`, `prepare`, `publish` and `write` in `src/api/writer.ts` | An interruption leaves the manifest or write report inconsistent with disk. A retry can delete a replacement file. |

### Trace a generated type

Follow the [OCaml compiler's distinction between type expressions, declarations and environments](https://github.com/ocaml/ocaml/blob/trunk/typing/HACKING.adoc). In `src/compiler/translate.ts`, `TypeTranslator.translate` produces a `TypeExpr`. A `TypeDeclaration` pairs the input and output representations. In `src/compiler/names.ts`, `bindTypes` assigns identifiers in the `TypeEnvironment` used by both emitters.

For a discrepancy on the wire, inspect the `OperationDescriptor` passed to `runtime.request`. Check each `ParameterDescriptor` and any `MultipartDescriptor` on request or response media. If a descriptor name changes, check the export filter in `src/emit/resource.ts` and run the collision test in `tests/e2e/schemas.test.ts`. The client entry point must expose the user's renamed schema and keep the runtime descriptor private.

## Run the checks

In a new checkout, run `git submodule update --init vendor/json-schema-test-suite`, `mise install` and `bun install --frozen-lockfile`. Use `mise run conformance` to provision Z3 and run all three checks. The tools are pinned in `mise.toml` and `package.json`.

1. `bun run test:models` with Z3 on `PATH` checks formatting, explores the finite models exactly on the CPU and proves safety by induction. Check that the model count matches the inventory and every model has proved obligations. Investigate unknown, unchecked or failed obligations. Keep `--ignore-expect` on `spock check` to surface expected counterexamples. Let `spock prove` reject unchecked and empty proofs. The final `spock test --mode drive` exercises the publication and projection hosts with strict action and field coverage. Replay a seed with `bun run spock test --test projection_drive --seed 3`, substituting the failing test and seed.
2. `bun run test:tear` independently samples file and request histories on the same hosts with seed 1879. Prefix a printed Tear replay command with `bun run` and append `--twice`. Keep each reduced history as a Vitest regression.
3. `bun run test tests/conformance` checks each model's `spock lint --json` findings and validates concrete observations through `spock x types` and `tear-spock`'s `assertConforms`. Require complete nested fields, action arguments and explicit option tags in `tests/conformance/trace.ts`. A null observation can match any value. When changing `Concrete<T>`, check that omitting a nested field, dropping an option tag and combining two tags all fail. Run `bun run test tests/conformance/trace.test.ts` for coverage changes. Reordering object fields and qualifying action names must preserve the count. Preserve array and argument order.

After changing runtime dependencies, run `bun run test tests/e2e/runtime-selection.test.ts`. Check that `selectCodecs` in `src/emit/resource.ts` selects each direction from the final descriptors. Compare a JSON client, a mixed client and the JSON client again. Test range matches with concrete media types.

For multipart names, check the original and converted keys before escaping header syntax. Compare collisions on the physical names as well. If the converted name selects another declaration, compare the actual media type and repetition rule for every part with both declarations. Test a compatible pair and a mismatch in the second file. Keep the parent of an exploded form object when only its members appear on the wire.

For declarations, distinguish invalid input, undefined combinations and unsupported representations. For generated clients, use `tests/conformance/transport.ts` to check the raw URL, headers, cookie arguments, multipart metadata, bytes and order of effects. Pass the exact permitted diagnostic as the third argument to `send`. Omitting it makes every rejection fail the test. Supplying it lets the observer inspect a rejection. Check the send decision independently in the model or against the expected hooks. Every expected body or parameter validation failure requires an inspector. Pass the result of `validationIssues(...expected)` from `tests/conformance/issues.ts` as the fourth argument. Check every issue code and path, including union branches and item indices. For overlapping `oneOf` branches, check the matching indices. For multipart replies, keep the HTTP metadata and check the specific failure category. Missing and malformed closing delimiters share `MultipartParseError`. Verify that rejected input causes no authorisation or Fetch call. Check the captured projection after conversion as well as the original input. Server behaviour and the application's final cookie encoding are outside this boundary.

The 26 parameter and form models, the array model and the ten shared and OpenAPI 3.2 models take one step per input and one to reset. A reset makes no request. The isolation test repeats 40 pairs of observations under six placements of a shared field limit. `tests/conformance/projection.ts` checks 15 first submissions and all 225 ordered pairs with one mutable input. The 321 exchange transitions cover two signed 64-bit limits, overflow, cookie credentials, two header values and five statuses. Exercise each transition with a `bigint`, a `toJSON()` result, a concrete `+json` type selected from a range, a multipart JSON field and a URL-encoded JSON field.

Run `bun run test:exhaustive` separately after changing object evaluation, publication, either observer or the trace helper.

- `tests/exhaustive/objects.test.ts` reuses one input across 164,025 ordered pairs. In CI, `tests/conformance/objects.ts` covers all 405 states with frozen inputs, a reused object and hidden or inherited keys.
- `tests/exhaustive/publication.test.ts` checks all 10,224 transitions using one shortest history per state. The model assumes one writer, two paths and fresh replacement identities. It excludes concurrent edits, aliases, identity reuse and failures inside a single filesystem operation.

### Check proofs and counterexamples

Use the [verification guide](../../../verification/README.md) to identify the assumptions. Each new rule needs a standards example and an observable consequence in the compiler or a generated client.

- Run `mise run induction` for the Lean fragments and their generated examples. Check both dialects. For a recursive graph, separate same-value edges from descent to a child. Compare the diagnosis of cycles with the acceptance of guarded recursion. For an integer, use the original decimal token.
- Run `mise run differential` for the pinned document schemas, recursive Hegel properties, annotation sets and device flows. Treat a disagreement as a counterexample to investigate against the specification. Keep the reduced input.
- Follow the [write probe guide](../../../verification/writes/README.md) to initialise `vendor/spock` and install Rust. Set `out=$(mktemp -d)` to use a fresh directory and run `mise run writes --out "$out"`. The engine checks for hidden actions and truncated searches. Inspect `models.isolation.opportunities` in `$out/inventory.json` for an example. Each guard needs a distinct refused sequence with concrete typed arguments. Keep the guard on the action so that `next` can select a forbidden input. For `boundary` and `flip` writes, Vitest checks the minimum count per model and requires a distinguishing input. Repeat that check with `STA_SPOCK_INVENTORY="$out/inventory.json" bun run test tests/conformance/trace.test.ts`.
- Compare the exact write IDs, reachable pre-states, guards, definedness and complete successors. Check widened domains independently. A missing example alone does not establish unreachability. An unknown or missing solver result leaves the property open.
- Run `mise run sensitivity` to confirm a passing observer fails for the intended reason on a changed implementation. Errors starting the test or compiling a fixture do not count.

## Investigate a counterexample

1. Find the first differing observation. Compare the input, validator result, captured request, response or files against the contract. A model proof cannot establish whether an observer captured every relevant fact.
2. Check the source rule. For schema changes use `tests/conformance/json-schema.test.ts`, `tests/property/object-keys.test.ts` and `tests/e2e/constraints.test.ts`. Check reference scope in `tests/unit/input/schema-resources.test.ts` and event decoding in `tests/e2e/events.test.ts` and `tests/e2e/sequences.test.ts`. Test invalid patterns separately from the object model.
3. For a contract change, update the bound, actions and safety properties first. Keep expected behaviour independent of production helpers. Give each constraint a case that fails only that constraint. Run the observer against both versions. Reconcile changed state and transition counts with the input domain. Compare the raw bytes even when a decoded round trip passes.
4. Test detection on an isolated copy. For example, change the multipart JSON field's media type to `text/plain` without changing its bytes. The exchange test must fail. For publication, omit `owned.delete(alias)` in `readManifest`. Publish Schema, interrupt Client at Install, replace Schema with New, then publish Client without a fault. The retry must expose the loss. Restore each change and replay successfully.

## Refresh the coverage record

1. Use the diff above to identify affected models, observers and tests. Update the coverage table and `tests/README.md`. Identify anything still outside the model.
2. Run the checks above, `bun run typecheck` and `bun run test`. Confirm a known break fails and the restored implementation passes.
3. Commit the verified changes. Use `git rev-parse HEAD` to update both the opening paragraph and the `git diff` command. Commit this record separately.
