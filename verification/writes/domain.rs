// Walk only original, fully observed steps. A mutation cannot contribute a
// pre-state to its own proof. Cross-check completeness against exact BFS.
use std::collections::BTreeMap;
use std::env;

use spock_engine::{Report, trace::Session};
use spock_ir::{Event, Program, Seen, Value};

pub fn export(p: &Program, report: &Report) {
    let mut session = Session::open(p, &Default::default()).unwrap();
    assert!(!session.has_hidden() && p.model.symmetry.is_empty());
    let limit = usize::try_from(report.generated).unwrap() + 1;
    let initial = session.initial_states(limit).unwrap();
    let mut states = BTreeMap::new();
    let mut stack = vec![(initial.into_iter(), None)];
    while let Some((remaining, _)) = stack.last_mut() {
        let Some(state) = remaining.next() else {
            if let Some(mark) = stack.pop().unwrap().1 {
                session.rewind(mark);
            }
            continue;
        };
        let key = serde_json::to_vec(&state.fields).unwrap();
        if states.contains_key(&key) {
            continue;
        }
        let before = session.mark();
        session
            .push(&Event {
                action: state
                    .action
                    .map(|a| (a, state.args.into_iter().map(Seen::Is).collect())),
                state: Seen::Fields(state.fields.iter().cloned().map(Seen::Is).collect()),
                line: (session.matched() + 1).try_into().unwrap(),
            })
            .unwrap();
        states.insert(key, Value::Struct(p.state, state.fields));
        assert!(states.len() as u64 <= report.distinct);
        let steps = session.enabled_steps(limit).unwrap();
        assert!(steps.len() < limit);
        let next: Vec<_> = steps.into_iter().map(|s| s.next_state).collect();
        stack.push((next.into_iter(), Some(before)));
    }
    assert_eq!(states.len() as u64, report.distinct);
    let states: Vec<_> = states.into_values().collect();
    let names: Vec<_> = env::var("WRITE_GOALS")
        .unwrap()
        .split(',')
        .map(String::from)
        .collect();
    let probes = spock_engine::writes::inspect(p, &names);
    spock_smt::obligations::export(&probes, &states, &names, &env::var("WRITE_SMT").unwrap());
}
