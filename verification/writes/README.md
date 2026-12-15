# Check writes without a distinguishing input

Run this test from the repository root after installing the locked dependencies. It needs Python 3.11 or later, Git, tar, patch, Rust 1.100.0 and Z3 4.16.0.

```sh
git submodule update --init vendor/spock
rustup toolchain install 1.100.0 --profile minimal
out=$(mktemp -d)
mise run writes --out "$out"
```

The driver builds the [pinned Spock source](https://github.com/leostera/spock/tree/43eac45ed70fa17f063b2670107b8b53f637ad7b) in a temporary directory. Set `CARGO_TARGET_DIR` to reuse compiled dependencies. The installed CLI and the submodule stay unchanged.

## Read the evidence

`inventory.json` counts the stock write opportunities in every model. At `65969d0`, Spock finds a distinguishing input for 753 of 860 writes. The test investigates the other 107. Each opportunity ID identifies one mutation at one call site. Several calls can share a source line.

For each affected model, `evidence.json` records the source, replacement, state counts and five solver results per write. A query under `sat` has two independently selected examples. The Z3 model gives a reachable pre-state and action arguments. The VM replay gives an original prefix and a triggering call. They can differ. An absent query in a completed report returned UNSAT. Rerun the corresponding file with `z3 -smt2 "$out/headers/undefined.smt2"`, for example. An UNKNOWN result stops the run and leaves the query name and solver reason in a neighbouring `.unknown.json` file.

| Query | Condition on an enabled action |
| --- | --- |
| `different` | Both updates are defined and their complete successor states differ. |
| `same` | Both updates are defined and their complete successor states agree. |
| `undefined` | The original is defined but evaluating the mutant would fail. |
| `site` | The action evaluates the specific expression at the mutated call site. |
| `local` | The expression and replacement are both defined there and their values differ. |

Every original check uses unreduced breadth-first search. The SMT exporter restricts `s_cur` to the resulting set of complete states. Spock's symbolic encoder supplies the choice domains, guards, typed expressions and evaluation obligations. A mutation changes one expression and recomputes its dependent writes. The probe yields the original state when the requested condition holds. Mutants never supply later pre-states.

For `site` and `local`, a marker on the changed expression runs through Spock's path-sensitive definedness checks. The original value continues downstream. This respects pattern matching and short circuits. Dropping one conjunct changes the conjunction, even though the source span highlights only the dropped operand. The probe therefore compares the whole conjunction with the remaining operand. Z3 must also rule out original evaluation errors and errors in the probes themselves. We trust Spock's exploration and typed mutation rules. The VM checks the predicates concretely and the patched difference run must match the stock search exactly. Unknown answers, unsupported probes and incomplete searches fail. The exporter rejects symmetry reductions, assumptions, model constraints and unsupported choices.

## Interpret the bounds

For each of the 107 writes, at least one input allows both updates to finish. Whenever both updates finish they agree on the entire state. Only 105 preserve definedness everywhere in the model.

The table counts mutations in the original cohort. A skipped site is unreachable in that call. An unchanged expression is reachable but has no defined local difference. A masked change differs locally and disappears in the final state. A partial change can fail during evaluation and takes precedence over the other categories.

| Model | Skipped | Unchanged | Masked | Partial | What constrains the result |
| --- | --: | --: | --: | --: | --- |
| [escaping](../../spec/escaping.spock) | 36 | 42 | 8 | 0 | Each call fixes the encoding mode. Some paths never reach a form branch. Ordinary escaping can ignore a changed reserved character test. The 312 inputs cover twelve character classes and an optional second character. |
| [exchange](../../spec/exchange.spock) | 0 | 6 | 0 | 0 | Guards and resets prevent stale credentials, cookies, wire values and results. The five statuses range from 200 to 404. |
| [replies](../../spec/replies.spock) | 0 | 1 | 0 | 0 | Each of the six statuses is at least 200, even across the 117 message variants. |
| [fields](../../spec/fields.spock) | 0 | 0 | 2 | 0 | A second record test still excludes a non-record wherever the suffix or named constraint contributes to acceptance. |
| [objects](../../spec/objects.spock) | 0 | 2 | 4 | 0 | Four keys, three additional-property policies and overlapping branches constrain which keys can remain unevaluated after success. |
| [representations](../../spec/representations.spock) | 0 | 1 | 0 | 0 | The affected call passes the record shape explicitly. Other calls may use a different shape. |
| [publication](../../spec/publication.spock) | 0 | 2 | 1 | 0 | There are two paths. The install branch handles the target before pruning. An absent file cannot conflict and copying its absent digest has no visible effect. |
| [branches](../../spec/branches.spock) | 0 | 0 | 0 | 1 | A conditional field can be empty. Removing the length guard also makes a defined local difference on other inputs. |
| [headers](../../spec/headers.spock) | 0 | 0 | 0 | 1 | An empty header field has no first byte. Forcing the non-empty branch can fail before producing a successor. |
| Total | 36 | 54 | 15 | 2 |  |

## Challenge the domain

The driver keeps the original models intact. Under `wider/` it checks the same write IDs in three modified copies. Each must yield a distinguishing call in the VM and in Z3.

- In `exchange` and `replies`, admitting 199 exposes the dropped lower bound. The [Fetch constructor](https://fetch.spec.whatwg.org/#initialize-a-response) accepts statuses from 200 to 599. This experiment concerns constructed responses. Opaque and network-error responses with status zero are outside the model.
- In `publication`, a third, unowned path exposes the dropped condition on the path to remove. Repeating a successful publication of the client suffices. A [writer regression](../../tests/unit/writer.test.ts) checks the three files on disk.

The [escaping observer](../../tests/conformance/escaping.test.ts) checks the twelve symbolic character classes with 769 concrete inputs per version. They include every ASCII character, all pairs of hexadecimal digits in percent escapes, examples of Unicode and malformed percent escapes, and every ordered pair of classes. This tests the choice of representatives separately from the 86 proofs about fixed encoding modes. Arbitrary Unicode strings remain outside the finite model.

Other controls include an always-undefined mutation, a real successor difference and a difference possible only with a refused call or an unreachable state. Removing the guard must expose a concrete difference. The stock CLI must reproduce the two partial changes as attempts to read index zero of an empty sequence.

These conclusions concern the finite models. The [conformance tests](../../tests/README.md) separately compare generated code with the original transitions. Review any drift in `$out/cohort.json` against [the checked-in inventory](cohort.json). Inspect the new queries, source bounds and replays before accepting a changed inventory.
