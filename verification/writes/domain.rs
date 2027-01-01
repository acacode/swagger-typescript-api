use std::{collections::BTreeMap, env};

use spock_engine::{GraphOptions, Report, explore_graph};
use spock_ir::{Program, Temporal, Value};

pub fn export(p: &Program, report: &Report) {
    assert!(p.model.symmetry.is_empty() && p.model.view.is_none());
    for property in &p.model.properties {
        let formula = &property.formula;
        assert!(!matches!(formula, Temporal::Branch(_)));
        assert!(!formula.contains_past() && !formula.contains_temporal_ext());
    }

    let options = GraphOptions {
        max_states: report.distinct,
        ..Default::default()
    };
    let graph = explore_graph(p, &options).unwrap();
    assert!(!graph.truncated, "{:?}", graph.truncation_reason);
    assert_eq!(graph.complete_depth, graph.depth);
    assert_eq!(graph.state_count() as u64, report.distinct);
    assert_eq!(graph.generated, report.generated);
    assert_eq!(graph.depth, report.depth);
    assert!(graph.assumptions_failed.is_empty());
    assert!(graph.type_violations.is_empty());
    assert!(graph.invariant_violations.is_empty());
    assert!(graph.step_property_violations.is_empty());
    assert!(!p.model.deadlock || graph.deadlocks == 0);

    let mut states = BTreeMap::new();
    for id in 0..graph.state_count() {
        let fields = graph.decode_state(id);
        assert_eq!(fields.len(), p.state_fields().len());
        let key = serde_json::to_vec(&fields).unwrap();
        assert!(states.insert(key, Value::Struct(p.state, fields)).is_none());
    }
    let states: Vec<_> = states.into_values().collect();
    let names: Vec<_> = env::var("WRITE_GOALS")
        .unwrap()
        .split(',')
        .map(String::from)
        .collect();
    let probes = spock_engine::writes::inspect(p, &names);
    spock_smt::obligations::export(&probes, &states, &names, &env::var("WRITE_SMT").unwrap());
}
