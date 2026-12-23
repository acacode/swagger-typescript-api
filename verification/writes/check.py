"""Compare stock Spock, concrete typed probes and independently solved SMT queries."""

import argparse
import json
import os
import shutil
import subprocess
from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory

HERE = Path(__file__).resolve().parent
STOCK = Path("node_modules/.bin/spock")
SPOCK = "775ef065a01c57a3ba45b35a3c734ebd46b2a775"
QUERIES = ("different", "same", "undefined", "site", "local")


def build(work):
    source = Path("vendor/spock")
    revision = subprocess.check_output(
        ["git", "-C", source, "rev-parse", "HEAD"], text=True
    )
    assert revision.strip() == SPOCK, "Initialise the pinned vendor/spock submodule"
    if subprocess.check_output(["git", "-C", source, "status", "--porcelain"]):
        raise RuntimeError("The stock build requires an unchanged Spock submodule")

    target = Path(os.environ.get("CARGO_TARGET_DIR", work / "target")).resolve()
    env = dict(
        os.environ,
        CARGO_TARGET_DIR=str(target),
        CARGO_PROFILE_DEV_DEBUG="0",
        CARGO_PROFILE_DEV_OPT_LEVEL="1",
        RUSTUP_TOOLCHAIN="1.100.1",
    )
    cargo = ["cargo", "build", "--locked"]
    subprocess.run(cargo, cwd=HERE, env=env, check=True)
    binary = target / "debug/write-coverage"
    stock = work / "stock"
    shutil.copy2(binary, stock)

    # Only the second build can instrument writes. Both use the same locked
    # engine and the same adapter. No CLI or submodule source is changed.
    tree = work / source
    tree.mkdir(parents=True)
    with (work / "source.tar").open("wb") as archive:
        subprocess.run(
            ["git", "-C", source, "archive", SPOCK, "crates", "Cargo.toml"],
            stdout=archive,
            check=True,
        )
    subprocess.run(["tar", "-xf", work / "source.tar"], cwd=tree, check=True)
    subprocess.run(["git", "apply", HERE / "spock.patch"], cwd=tree, check=True)
    for crate, module in (("spock_engine", "probes"), ("spock_smt", "obligations")):
        shutil.copy2(HERE / f"{module}.rs", tree / "crates" / crate / "src")
    adapter = work / "verification/writes"
    adapter.mkdir(parents=True)
    for file in ("Cargo.toml", "Cargo.lock", "coverage.rs", "domain.rs"):
        shutil.copy2(HERE / file, adapter)
    subprocess.run([*cargo, "--features", "probes"], cwd=adapter, env=env, check=True)
    return stock, binary


def search(cli, path, **mode):
    binary = cli[1] if mode else cli[0]
    env = {k: v for k, v in os.environ.items() if not k.startswith("WRITE_")}
    result = json.loads(
        subprocess.check_output([binary, path], env=dict(env, SPOCK_VM="1", **mode))
    )
    assert result["spec"] == str(path) and result["model"] == path.stem
    goals = result["opportunities"]
    assert len({g["id"] for g in goals}) == len(goals), path
    for g in goals:
        if g["status"] == "reached":
            assert g["replay"]["trigger"]["action"] == g["action"], g
            expected = "allowed" if g["kind"] == "write" else "refused"
            assert g["replay"]["expected"] == expected, g
        else:
            assert g["kind"] == "write" and g["status"] == "no_defined_witness", g
    return result


def solve(script):
    """Execute incremental SMT-LIB, recording a concrete pre-state and arguments for each SAT."""
    answers = {}
    with subprocess.Popen(
        ["z3", "-in", "-t:30000"],
        text=True,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
    ) as z3:
        for line in script.read_text().splitlines(keepends=True):
            if not line.startswith("; (get-value"):
                z3.stdin.write(line)
                continue
            z3.stdin.flush()
            name = z3.stdout.readline().strip()
            status = z3.stdout.readline().strip()
            if status == "unknown":
                z3.stdin.write("(get-info :reason-unknown)\n")
                z3.stdin.flush()
                reason = z3.stdout.readline().strip()
                save(
                    script.with_suffix(".unknown.json"),
                    {"script": script.name, "query": name, "reason": reason},
                )
                raise RuntimeError(f"Unresolved proof in {script}, {name}: {reason}")
            assert name not in answers and status in ("sat", "unsat"), (
                script,
                name,
                status,
            )
            witness = None
            if status == "sat":
                z3.stdin.write(line[2:] + '(echo "end")\n')
                z3.stdin.flush()
                rows = []
                for row in z3.stdout:
                    if row.strip() == "end":
                        break
                    rows.append(row)
                witness = "".join(rows).strip()
                assert witness.startswith("((s_cur "), (script, name, witness)
            answers[name] = witness
        z3.stdin.close()
        rest = z3.stdout.read()
        assert not rest and z3.wait() == 0, (script, rest)
    for key in ("original-undefined", "probe-error"):
        violation = answers.pop(key)
        assert violation is None, (script, key, violation)
    return answers


def name(goal):
    return f"{goal['action']}!{goal['facts']['index']}"


def inventory(plan):
    # Only the write witnesses and verdicts may change between probes.
    stable = ("id", "action", "source", "facts", "kind")
    return dict(
        plan,
        opportunities=[
            {k: g[k] for k in stable} if g["kind"] == "write" else g
            for g in plan["opportunities"]
        ],
    )


def analyse(cli, path, stock, goals, out):
    out.mkdir(parents=True, exist_ok=True)
    selected = {name(g): g for g in goals}
    assert len(selected) == len(goals)
    results = {key: {} for key in selected}
    for mode in QUERIES:
        script = out / f"{mode}.smt2"
        plan = search(
            cli,
            path,
            WRITE_SMT=str(script),
            WRITE_GOALS=",".join(selected),
            WRITE_PROBE=mode,
        )
        if mode == "different":
            assert plan == stock, (
                f"{path}: patched difference search diverges from stock"
            )
        else:
            assert inventory(plan) == inventory(stock), (path, mode)
        answers = solve(script)
        assert answers.keys() == selected.keys(), (path, mode)
        for g in plan["opportunities"]:
            if g["kind"] != "write" or name(g) not in selected:
                continue
            key = name(g)
            result = answers[key]
            assert (result is not None) == (g["status"] == "reached"), (
                path,
                mode,
                key,
                result,
                g,
            )
            if result is not None:
                results[key][mode] = {"model": result, "replay": g["replay"]}
    for key, goal in selected.items():
        assert (goal["explanation"] == "partial") == ("undefined" in results[key]), (
            path,
            key,
            goal,
            results[key],
        )
    return results


def classify(hits):
    assert "same" in hits and "different" not in hits, hits
    if "undefined" in hits:
        assert "site" in hits
        return "partial"
    if "local" in hits:
        assert "site" in hits
        return "masked"
    return "unchanged" if "site" in hits else "skipped"


def save(path, value):
    path.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n")


# Each expression is changed to always take its else branch. The last case
# would have a counterexample with a refused call or an unreachable precursor.
CONTROLS = {
    "if pick { [true] } else { [] }": {"same", "site", "local"},
    "if pick { true } else { !false }": {"same", "site"},
    "if blank == [] { true } else { blank[0] }": {"undefined", "site"},
    "if part == [] { true } else { part[0] }": {"same", "undefined", "site"},
    "if pick { true } else { false }": {"same", "different", "site", "local"},
    "if pick { false } else { true }": {"same"},
    "if self.locked || denied { true } else { false }": {"same", "site"},
}


def controls(cli, out):
    path = HERE / "controls.spock"
    plan = search(cli, path)
    goals = [
        g
        for g in plan["opportunities"]
        if g["facts"].get("replacement") == "always the else branch"
        and g["source"]["text"] in CONTROLS
    ]
    assert len(goals) == len(CONTROLS)
    results = analyse(cli, path, plan, goals, out / "controls")
    assert {g["source"]["text"]: set(results[name(g)]) for g in goals} == CONTROLS
    save(out / "controls/evidence.json", results)

    # Admitting the denied argument makes the last control distinguishable.
    opened = out / "controls/controls.spock"
    opened.write_text(path.read_text().replace("require !denied;", ""))
    plan = search(cli, opened)
    (changed,) = [
        g
        for g in plan["opportunities"]
        if g["facts"].get("replacement") == "always the else branch"
        and g["action"] == "State::guard"
    ]
    results = analyse(cli, opened, plan, [changed], out / "unguarded")
    trigger = results[name(changed)]["different"]["replay"]["trigger"]
    assert trigger["args"] == [True]
    save(out / "unguarded/evidence.json", results)


def widened(cli, out, model, source, expression):
    path = out / "controls" / f"{model}.spock"
    path.write_text(source)
    plan = search(cli, path)
    (goal,) = [
        g
        for g in plan["opportunities"]
        if g["source"]["text"] == expression
        and g["facts"].get("replacement") == "left out"
    ]
    original = json.loads((HERE / "cohort.json").read_text())[model]["writes"]
    assert original[goal["id"]] == "unchanged"
    directory = out / "wider" / model
    results = analyse(cli, path, plan, [goal], directory)
    save(directory / "evidence.json", dict(goal, sat=results[name(goal)]))
    return results[name(goal)]["different"]["replay"]


def check_domains(cli, out):
    # A Response constructor rejects status 199. Admit it in the models only.
    exchange = Path("spec/exchange.spock").read_text()
    exchange = exchange.replace("any status in {200,", "any status in {199, 200,")
    prefix = widened(cli, out, "exchange", exchange, "status >= 200")["prefix"]
    assert any(i["action"] == "State::fetch" and i["args"][0] == 199 for i in prefix)

    replies = Path("spec/replies.spock").read_text()
    replies = replies.replace("any status in {200,", "any status in {199, 200,")
    replies = replies.replace("in {300, 503}", "in {199, 300, 503}")
    replies = replies.replace("in {200, 300, 503}", "in {199, 200, 300, 503}")
    call = widened(cli, out, "replies", replies, "status >= 200")["trigger"]
    assert call["action"] == "State::receive" and call["args"][0]["status"] == 199

    # A third path makes the pruning test observable on the first publication.
    files = Path("spec/publication.spock").read_text()
    files = files.replace("    | Schema\n", "    | Schema\n    | Additional\n")
    unowned = "File { bytes: Mine, manifestDigest: Absent, pendingDigest: Absent }"
    files = files.replace(
        "p -> old for p: Path",
        f"p -> if p == Additional {{ {unowned} }} else {{ old }} for p: Path",
    )
    start = files.index("    action next(")
    end = files.index("    fn published(")
    step = "    action next(self) -> State { self.publish(Client, NoFault) }\n\n"
    result = widened(
        cli, out, "publication", files[:start] + step + files[end:], "p == other"
    )
    assert result["trigger"]["args"] == ["Client", "NoFault"]


def empty_index(model, original, mutant, out):
    # Reproduce the solver's two partial writes in unmodified Spock.
    path = Path(f"spec/{model}.spock")
    text = path.read_text()
    assert text.count(original) == 1
    path = out / "controls" / path.name
    path.write_text(text.replace(original, mutant))
    result = subprocess.run(
        [
            STOCK,
            "check",
            path,
            "--exact",
            "--no-gpu",
            "--no-cache",
            "--ignore-expect",
            "--json",
        ],
        stdout=subprocess.PIPE,
        check=False,
    )
    report = json.loads(result.stdout)
    assert result.returncode == 150 and report["outcome"]["kind"] == "error", report
    assert (
        "index 0 is out of range for a sequence of length 0"
        in report["outcome"]["message"]
    )
    save(out / f"{model}-fault.json", report)


def verify(cli, out):
    cohort = {}
    counts = Counter()
    coverage = {}
    for path in sorted(Path("spec").rglob("*.spock")):
        stock = search(cli, path)
        goals = [g for g in stock["opportunities"] if g["kind"] == "write"]
        assert path.stem not in coverage, path
        totals = Counter(g["status"] for g in goals)
        coverage[path.stem] = dict(stock, counts=totals)
        counts.update(totals)
        missing = [g for g in goals if g["status"] == "no_defined_witness"]
        if not missing:
            continue
        print(f"{path}: solving {len(missing)} writes", flush=True)
        folder = out / path.stem
        results = analyse(cli, path, stock, missing, folder)
        verdicts = {g["id"]: classify(results[name(g)]) for g in missing}
        cohort[path.stem] = {"scope": stock["scope"], "writes": verdicts}
        counts.update(verdicts.values())
        save(
            folder / "evidence.json",
            {
                "sources": stock["sources"],
                "scope": stock["scope"],
                "reachability": stock["reachability"],
                "queries": QUERIES,
                "unsat": ["original-undefined", "probe-error"],
                "writes": [
                    dict(g, category=verdicts[g["id"]], sat=results[name(g)])
                    for g in missing
                ],
            },
        )
    print(dict(counts))
    save(out / "inventory.json", {"models": coverage, "counts": counts, "spock": SPOCK})
    save(out / "cohort.json", cohort)
    assert cohort == json.loads((HERE / "cohort.json").read_text()), (
        f"Review inventory drift in {out / 'cohort.json'}"
    )


def main():
    if not __debug__:
        raise RuntimeError("Run verification with Python assertions enabled")
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("--out", type=Path, required=True)
    out = args.parse_args().out.resolve()
    out.mkdir(parents=True, exist_ok=True)
    assert subprocess.check_output([STOCK, "--version"]).strip() == b"spock 0.19.0"
    assert subprocess.check_output(["z3", "-version"]).startswith(b"Z3 version 5.5.0 ")
    with TemporaryDirectory() as target:
        cli = build(Path(target))
        controls(cli, out)
        check_domains(cli, out)
        verify(cli, out)
        empty_index("branches", " && field != []", "", out)
        empty_index("headers", "if value == [] {", "if false {", out)
        subprocess.run(
            ["bun", "run", "test", "tests/conformance/trace.test.ts"],
            env=dict(os.environ, STA_SPOCK_INVENTORY=str(out / "inventory.json")),
            check=True,
        )


if __name__ == "__main__":
    main()
