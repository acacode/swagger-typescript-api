---
name: client-conformance
description: Checks the TypeScript implementation against the Spock models when JSON Schema object evaluation, generated Fetch exchanges or file publication change. Covers Vitest trace failures and replaying Tear counterexamples.
---

# Client conformance

Last checked against `795d830d6d6deffde130c0c9446b87097ba49d4c`. Start at the repository root. Review changes since that commit, including uncommitted work and new files.

```sh
git status --short
git diff 795d830d6d6deffde130c0c9446b87097ba49d4c -- src spec tests package.json bun.lock tsconfig.json mise.toml .github/workflows/main.yml .gitmodules vendor/json-schema-test-suite
```

## Coverage

| Model and observation | Code to compare | Promise and consequence of a failure |
| --- | --- | --- |
| `spec/objects.spock` and `tests/conformance/objects.ts` | `Planner.lower` in `src/compiler/planner.ts`, `compilePatterns` and `remainingProperties` in `src/compiler/containers.ts`, `fieldValidator` and `objectValidator` in `src/compiler/validators.ts`, `objectSchema`, `dependentSchema`, `patternProperties`, `anyOfSchema` and `unevaluatedProperties` in `src/runtime/fetch.ts` | Required keys must be own enumerable properties, every matching rule applies and only successful branches in the current parse contribute evaluated keys. A failed branch or a previous parse could otherwise admit an unexpected property. |
| `spec/exchange.spock` and `tests/conformance/exchange.test.ts` | `request`, `selectMedia`, `requestBody`, `formField`, `requestJson`, `authorizeRequest` and `decodeResponse` in `src/runtime/fetch.ts` and the generated operation in `src/emit/operations.ts` | The client validates the supplied value and serialised JSON before authorisation, sends exact integers and matches a response by status before range or default. A violation could invoke credentials for an invalid call or misreport an error as valid data. |
| `spec/publication.spock` and `tests/conformance/publication.ts` | `fileId`, `readManifest`, `prepare`, `publish` and `writeFiles` in `src/api/writer.ts` | The manifest and the write report must agree with disk after an interruption. A retry must protect a replacement file, even one with identical bytes. A stale ownership claim can delete user work. |

The object model uses valid patterns. For changes to `propertyGroups` in `src/compiler/composition.ts`, run `bun run test tests/property/object-keys.test.ts` to check diagnostics and generated types for invalid expressions. The HTTP model covers JSON responses and the five request representations below. For JSON bodies, parameters and forms, run `bun run test tests/e2e/validation.test.ts tests/e2e/requests.test.ts tests/e2e/multipart.test.ts tests/unit/runtime/fetch.test.ts`. For media selection and encoded bytes, run `bun run test tests/e2e/request-media.test.ts tests/e2e/encoded-upload.test.ts`. For Swagger collection formats, run `bun run test tests/property/operations.test.ts`. For event decoding in `src/dialects/content.ts` and `src/dialects/predicate.ts`, run `bun run test tests/e2e/events.test.ts tests/unit/input/graph.test.ts`.

## Run the checks

In a new checkout, run `git submodule update --init`, `mise install` and `bun install --frozen-lockfile`. Run `mise run conformance` to install Z3 and run the models, Tear and the Vitest conformance suite. Tool versions are pinned in `mise.toml` and `package.json`.

- `bun run test:models` with Z3 on `PATH` checks formatting, explores the three finite state spaces and proves safety by induction. Inspect the summaries for all three models and any unchecked or unknown obligations.
- `bun run test tests/conformance` checks concrete observations against `spock types` and `spock trace` through Vitest. Require complete action arguments, states and explicit option tags in `tests/conformance/trace.ts`. A null observation is a wildcard. For coverage changes, run `bun run test tests/conformance/trace.test.ts tests/conformance/objects.test.ts tests/conformance/exchange.test.ts`. Reordering object fields and qualifying action names must preserve the count. Preserve array and argument order.
- Run all 405 object states with frozen inputs, a reused object and an object with hidden or inherited keys. The 85 HTTP states and 201 transitions cover the two signed 64-bit limits, one overflow, cookie credentials, two header values and three statuses. Exercise each transition with a `bigint`, a `toJSON()` result, a concrete `+json` type selected from a media range, a multipart JSON field and a URL-encoded JSON field. Inspect the request that reaches Fetch and check that invalid values never reach authorisation.
- `bun run test:tear` generates file histories. On failure, prefix the printed replay command with `bun run` and append `--twice`. Add the reduced steps to `tests/conformance/publication.test.ts`.
- Run `bun run test:exhaustive` separately after changing object evaluation, file publication, either observer or the trace helper. The object test in `tests/exhaustive/objects.test.ts` reuses the input across 164,025 ordered pairs. Check for stale keys when a property changes from valid to invalid.
- The test in `tests/exhaustive/publication.test.ts` checks all 10,224 transitions from 639 observed states, using one shortest history per state. A publish action observes one call with a possible failure before a manifest rename, file installation or stale-file removal. The model assumes one writer, two paths and fresh replacement identities. It excludes concurrent edits, aliases, identity reuse and failures inside an individual filesystem operation.

## Investigate a counterexample

1. Locate the first differing observation. Check the input and raw evidence from the validator, Fetch hooks, response or files. Compare the evidence to the contract before changing the model or observer. A proof covers the abstract transitions. It cannot establish that the observer captured every relevant fact.
2. For schema rules, check the applicable Draft 2020-12 examples in `tests/conformance/json-schema.test.ts`. Include a small failing request and response in `tests/e2e/constraints.test.ts` and generalise the rule in `tests/property/object-keys.test.ts` where useful. For reference changes also run `bun run test tests/unit/input/schema-resources.test.ts`.
3. For an intended contract change, update the bound, actions and safety properties first. Keep expected behaviour independent of production helpers. Update the observer and run the relevant checks on the old and changed behaviour. Check every new action is exercised. Reconcile changed state counts with the new domain.
4. Test detection on an isolated copy. For example, omitting `owned.delete(alias)` in `readManifest` once let a retry prune a replacement. Publish Schema, interrupt Client at Install, replace Schema with New, then publish Client without a fault. The trace must diverge. Restore the code and replay the same history successfully.

## Refresh the coverage record

1. Use the diff at the top of this file to identify affected models, observers and tests. For each changed behaviour, update the coverage table or document what remains outside the model.
2. Run the checks above, `bun run typecheck` and `bun run test`. Confirm that the checks reject a known break and pass after restoring the implementation.
3. Commit the verified changes. Run `git rev-parse HEAD` and use the result in both the opening paragraph and the `git diff` command. Update `tests/README.md` if the bounds or commands changed. Commit the record separately.
