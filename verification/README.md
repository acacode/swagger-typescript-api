# What the checks establish

Use the [development setup](../README.md#development) first. Each check answers a different question.

| Question | Check | Evidence |
| --- | --- | --- |
| Which rules come from a standard? | `bun run build` and the [input tests](../tests/unit/input) | The [Bun macro](../src/assets.ts) extracts syntax from the pinned [OpenAPI schemas](../vendor/openapi/README.md) and [JSON Schema vocabularies](../vendor/json-schema/README.md). The [dialect profile](../src/dialects/positions.ts) selects the rules for a document. The [model inventory](../tests/README.md#check-conformance) links rules from the prose to observations. |
| Does the model satisfy its invariants? | `mise run models` and `mise run induction` | Spock explores finite state spaces. Z3 checks safety properties. Lean checks induction proofs for the fragments below. |
| Does generated code agree with the models? | `mise run conformance`, `mise run induction` and `bun run test` | Vitest observes generated clients, validators and diagnostics. It compares them with Spock traces, Lean examples and the [JSON Schema Test Suite](../tests/conformance/json-schema.test.ts). Hegel generates inputs and Tear generates operation histories. Both shrink failures. |
| Can the checks distinguish faulty rules? | [Run the write probes](writes/README.md) | The stock Spock search identifies distinguishing calls. For the remaining writes, Z3 and the VM check reachability, definedness and differences at the expression and whole-state levels. CI keeps the queries, models and replays in the `write-proofs` artefact. |

## Read an induction result

`mise run induction` installs the pinned Lean toolchain and runs the `.lean` files with warnings treated as errors. The files check which axioms the theorems use. Their executable examples go directly to Vitest. The normal Vitest run needs no Lean installation.

- [Composition](schema/Composition.lean) models a finite tree of `allOf`, `anyOf`, `oneOf`, negation, conditionals, references and closure on one object. A result carries either failure or a set of evaluated keys. Given a stable result for each reference, removing repeated references from `allOf` and `anyOf` and simplifying intersections preserves both acceptance and the evaluated set at any finite depth. `oneOf` must count duplicate matches. Separate lemmas cover overlapping patterns and failed branches.
- [Aliases](schema/Aliases.lean) proves that following transparent aliases in a finite, closed graph with at most one successor per node terminates at a reachable concrete declaration or identifies a reachable cycle. Each step removes a pending node. A reference in a child property or item can validate a smaller value and lies outside this relation.
- [Recursive calls](schema/Progress.lean) covers finite graphs with multiple outgoing edges. Each call must decrease the instance height or keep it unchanged and decrease a checked node rank. A path takes at most `height × node count + initial rank` steps. A cycle on the same instance refutes termination. This bound applies to one path. Branches can still exceed the work budget. The [observer](../tests/conformance/schema-progress.test.ts) checks all 256 two-node graphs and two four-node graphs with a shared descendant. It requires a cycle witness for each rejected graph.
- [Dynamic scope](schema/Scopes.lean) proves that inheriting anchor bindings along a finite resource path picks the same target as searching from the outermost resource. Traversing the path again leaves the scope unchanged. It assumes unique resource identifiers, one declaration per name in each resource and successful static URI resolution. The [observer](../tests/conformance/schema-scopes.test.ts) checks 25 combinations of anchor placement per dialect.
- [Nested values](schema/Values.lean) proves by structural induction that compiling a schema to Boolean validators preserves its declarative acceptance on Lean JSON values. The fragment covers type unions, bounded integers, required keys, properties, arrays with length limits, conjunction and conditionals. Both definitions share the primitive type and integer predicates. A corollary rules out accepting a non-object through an explicitly typed object. The [observer](../tests/conformance/schema-values.test.ts) runs 15 schemas on 336 values in each dialect, including that regression inside an array.

The [composition observer](../tests/conformance/schema-composition.test.ts) covers every other key with `properties` and rejects unevaluated keys, so it can detect a missing annotation even when ordinary validation succeeds. The [alias observer](../tests/conformance/schema-aliases.test.ts) replays all 625 four-node maps as direct references and single-member `allOf` declarations. Both run against clients generated from OpenAPI 3.1 and 3.2.

## Compare independent validators

The [document tests](../tests/property/dialect-documents.test.ts) check Swagger 2.0 and OpenAPI 3.0 with Draft 4 and the two later versions with Draft 2020-12. The [bundled dialects](../tests/property/schema-base.ts) also check Schema Objects inside OpenAPI 3.1 and 3.2 documents. A negative control changes a nested `minLength` from zero to minus one. This distinguishes the official `schema-base` from the structural document schema alone.

`mise run differential` runs the [recursive Hegel property](../tests/property/schema-differential.test.ts) with Ajv and jsonschema-rs. The first run downloads the pinned Python package through uv. The [validator](schema/validate.py) resolves schemas offline. The property nests keywords up to four levels deep and checks a recursive object against the original and reordered `allOf` branches. It also reverses the order of the input values to expose state left behind by a previous parse.

An implementation can disagree with the standard. For example, Ajv 8.20 can retain evaluated keys from a failed `anyOf` branch. The [annotation rule](https://json-schema.org/draft/2020-12/json-schema-core#section-7.7.1.2) requires discarding them. The regression uses an explicit expected result and also checks it with jsonschema-rs. The comparison excludes format assertions, binary data, integer conversions and engine-specific regular expressions.

The second recursive property generates combinations of applicators up to five levels deep. It compares inline schemas, siblings of a reference and repeated references against jsonschema-rs. It closes both objects and arrays with generated constraints. A separate example checks the [indices marked by `contains`](https://json-schema.org/draft/2020-12/json-schema-core#section-10.3.1.3). Matching the second item alone leaves the first subject to `unevaluatedItems`.

## Interpret the limits

The proofs quantify over the stated mathematical models. The links to the TypeScript implementation are executable tests on concrete inputs. A new keyword, model transition or lowering rule needs an independent observation. Include a case where removing just that rule changes the result. An absent witness needs its own explanation. A mutation that fails to evaluate is an error even when all its defined results agree.

The [depth tests](../tests/e2e/schema-depth.test.ts) compile a consumer with 8,000 alias links and run the emitted validators. The [source limits](../docs/references.mdx#check-source-limits) and [generation limits](../docs/troubleshooting.mdx#the-cli-reports-a-warning-or-error) bound actual workloads. A budget failure does not decide whether an instance is valid under JSON Schema.

The checks do not prove the entire compiler, every combination of keywords, arbitrary network peers, browser-specific behaviour, user authorisation hooks or concurrent writers. The models inherit the chosen interpretation of the standards. The generated client's validation, TypeScript's static approximations and the compiler's ability to finish within its budgets are separate claims.
