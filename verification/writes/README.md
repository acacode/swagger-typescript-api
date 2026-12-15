# Check writes without a distinguishing input

Run this test from the repository root after installing the locked dependencies. It needs Python 3.11 or later, Git, tar, patch, Rust 1.100.0 and Z3 4.16.0.

```sh
git submodule update --init vendor/spock
rustup toolchain install 1.100.0 --profile minimal
out=$(mktemp -d)
mise exec pypi:z3-solver@4.16.0.0 -- python3 verification/writes/check.py --out "$out"
```

The driver builds the [pinned Spock source](https://github.com/leostera/spock/tree/43eac45ed70fa17f063b2670107b8b53f637ad7b) in a temporary directory. Set `CARGO_TARGET_DIR` to reuse compiled dependencies. The installed CLI and the submodule stay unchanged.

## Read the evidence

`inventory.json` counts the stock write opportunities in every model. At `65969d0`, Spock finds a distinguishing input for 753 of 860 writes. The test investigates the other 107. Each opportunity ID identifies one mutation at one call site. Several calls can share a source line.

For each affected model, `evidence.json` records the source, replacement, state counts and five solver results per write. A query under `sat` has two independently selected examples. The Z3 model gives a reachable pre-state and action arguments. The VM replay gives an original prefix and a triggering call. They can differ. An absent query in that list returned UNSAT. Rerun the corresponding file with `z3 -smt2 "$out/headers/undefined.smt2"`, for example.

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

- The 36 skipped sites in `escaping` belong to specific calls. A path call cannot take a form-only branch.
- At 54 sites evaluation occurs but no defined local change is possible. For example, `exchange` and `replies` use only statuses at or above 200. A separate model copy adds 199 and exposes the dropped lower bound. Native Fetch responses cannot supply that input.
- In 15 cases a local change disappears in the full update. For example, overlapping field rules can still reject the same record.
- In `branches` and `headers`, removing the empty-field check exposes index zero of an empty sequence. Only the `branches` mutation also has a defined local difference. The driver checks both faulty copies with the stock CLI and requires the specific evaluation error.

The controls include an always-undefined mutation, a real successor difference and a difference possible only with a refused call or an unreachable state. Removing the guard must expose a concrete difference.

These conclusions concern the finite models. The [conformance tests](../../tests/README.md) separately compare generated code with the original transitions. Review any drift in `$out/cohort.json` against [the checked-in inventory](cohort.json). Inspect the new queries, source bounds and replays before accepting a changed inventory.
