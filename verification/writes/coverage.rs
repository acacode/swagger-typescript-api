// The CLI no longer exposes guard and write coverage. Use the same engine that
// checks the model, without rebuilding the CLI or parsing its human output.
use std::{cell::RefCell, collections::BTreeMap, env, path::Path};

use serde_json::{Value, json};
use spock_cache::Digest;
use spock_engine::cover::{Family, WriteExplanation, cover, plan};
use spock_engine::{Options, Outcome, State, requires::Form};
use spock_ir::{Program, Span};
use spock_report::json::value_json;
use spock_syntax::{Disk, FileIdentity, FileIdentityError, Files, line_col};

#[cfg(feature = "probes")]
mod domain;

// Hash and quote the exact bytes that the engine read, including imported modules.
#[derive(Default)]
struct Inputs(RefCell<BTreeMap<String, String>>);

impl Files for Inputs {
    fn read(&self, path: &str) -> Result<String, String> {
        let mut sources = self.0.borrow_mut();
        if let Some(text) = sources.get(path) {
            return Ok(text.clone());
        }
        let text = Disk.read(path)?;
        sources.insert(path.to_owned(), text.clone());
        Ok(text)
    }

    fn identity(&self, path: &str) -> Result<FileIdentity, FileIdentityError> {
        Disk.identity(path)
    }
}

fn replay(program: &Program, witness: &(Vec<State>, State), expected: &str) -> Value {
    let call = |step: &State| {
        let action = &program.actions[step.action?.index()];
        let args: Vec<_> = step.args.iter().map(|v| value_json(program, v)).collect();
        assert_eq!(args.len() + 1, action.params as usize);
        Some(json!({"action": action.name, "args": args}))
    };
    let prefix: Vec<_> = witness.0.iter().filter_map(call).collect();
    json!({"prefix": prefix, "trigger": call(&witness.1).unwrap(), "expected": expected})
}

fn main() {
    let spec = env::args().nth(1).expect("provide a .spock file");
    let name = Path::new(&spec).file_stem().unwrap().to_str().unwrap();
    let inputs = Inputs::default();
    let source = inputs.read(&spec).unwrap();
    let p = spock_types::load_all_with(&spec, &source, Some(name), &inputs).unwrap();
    let files = inputs.0.into_inner();
    assert!(p.model.hidden.is_empty() && !p.probability_model().unwrap());

    let families = [Family::Actions, Family::Guards, Family::Writes];
    let planned = plan(&p, &families);
    assert!(planned.unsupported_actions.is_empty() && planned.truncated.is_empty());
    let options = Options {
        workers: 1,
        ..Options::exact()
    };
    let (report, found) = cover(&p, &options, &families);
    assert!(
        report.outcome == Outcome::Ok && report.unchecked.is_empty(),
        "{report:?}"
    );
    let found = found.unwrap();
    assert!(
        found.failures.is_empty() && found.unsupported.is_empty() && found.truncated.is_empty()
    );
    assert!(found.actions.complete && !found.actions.constrained);
    assert!(
        found.actions.unreachable.is_empty(),
        "{:?}",
        found.actions.unreachable
    );

    let actions: BTreeMap<_, _> = planned
        .actions
        .unreachable
        .iter()
        .map(|id| {
            let a = &p.actions[id.index()];
            assert!(
                found
                    .actions
                    .witnesses
                    .iter()
                    .any(|(actual, _)| actual == id)
            );
            (&a.name, a.params - 1)
        })
        .collect();
    assert!(!actions.is_empty());
    assert_eq!(actions.len(), found.actions.witnesses.len());

    // Preserve the 0.17 evidence IDs so model changes remain reviewable.
    let mut goals = Vec::new();
    let mut record = |action: &str,
                      kind: &str,
                      suffix: String,
                      span: Span,
                      facts: Value,
                      replay: Option<Value>,
                      explanation: Option<&str>| {
        let file = &p.files[span.file as usize];
        let input = &files[file];
        let (line, column) = line_col(input, span.lo);
        let text = &input[span.lo as usize..span.hi as usize];
        let hash = Digest::of(&(
            "generate-goal-v1",
            name,
            action,
            &suffix,
            text,
            &facts["operator"],
            &facts["replacement"],
        ))
        .to_string();
        goals.push(json!({
            "id": format!("{action}.{suffix}.{}", &hash[..12]), "kind": kind, "action": action,
            "source": {"file": file, "line": line, "column": column, "text": text, "start_byte": span.lo, "end_byte": span.hi},
            "facts": facts, "status": if replay.is_some() { "reached" } else { "no_defined_witness" },
            "replay": replay, "explanation": explanation
        }));
    };
    let guards = planned.guards.unwrap();
    let hits = found.guards.unwrap();
    assert_eq!(guards.len(), hits.len());
    for (goal, hit) in guards.into_iter().zip(hits) {
        assert_eq!(
            (goal.action, goal.index, goal.part, goal.span),
            (hit.action, hit.index, hit.part, hit.span)
        );
        assert!(hit.complete && !hit.constrained && hit.form == Form::UniqueCause);
        let action = &p.actions[hit.action.index()].name;
        let part = hit.part.map_or(String::new(), |n| format!(".part{n}"));
        record(
            action,
            "guard",
            format!("guard{}{part}", hit.index),
            hit.span,
            json!({"form": "unique_cause", "require": hit.index, "part": hit.part}),
            Some(replay(
                &p,
                hit.witness.as_ref().expect("guard has no refused call"),
                "refused",
            )),
            None,
        );
    }

    let writes = planned.writes.unwrap();
    let hits = found.writes.unwrap();
    assert_eq!(writes.len(), hits.len());
    for (goal, hit) in writes.into_iter().zip(hits) {
        assert_eq!(
            (goal.action, goal.index, goal.span, goal.op, goal.with),
            (hit.action, hit.index, hit.span, hit.op, hit.with.clone())
        );
        assert!(hit.complete && !hit.constrained);
        let explanation = hit.explanation.expect("missing write explanation");
        assert_ne!(explanation, WriteExplanation::Inconclusive);
        assert_eq!(
            hit.witness.is_some(),
            explanation == WriteExplanation::Witnessed
        );
        assert_eq!(
            hit.undefined,
            matches!(
                explanation,
                WriteExplanation::Partial {
                    witness: Some(_),
                    ..
                }
            )
        );
        let action = &p.actions[hit.action.index()].name;
        record(
            action,
            "write",
            format!("write{}", hit.index),
            hit.span,
            json!({"index": hit.index, "operator": hit.op.name(), "replacement": hit.with}),
            hit.witness.as_ref().map(|w| replay(&p, w, "allowed")),
            Some(explanation.kind()),
        );
    }

    #[cfg(feature = "probes")]
    domain::export(&p, &report);
    let sources: Vec<_> = files.iter().map(|(file, source)|
        json!({"file": file, "blake3": Digest::of_bytes(source.as_bytes()).to_string()})
    ).collect();
    let scope = Digest::of(&("generate-v1", name, &sources, &p.types, &p.consts));
    println!(
        "{}",
        json!({
            "spec": spec, "model": name, "scope": scope.to_string(), "sources": sources,
            "actions": actions, "opportunities": goals,
            "reachability": {"distinct": report.distinct, "generated": report.generated, "depth": report.depth}
        })
    );
}
