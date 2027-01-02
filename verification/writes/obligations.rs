// Compiled inside the pinned spock_smt crate, in a disposable source tree.
use std::collections::{BTreeMap, BTreeSet};

use crate::encode::{Branch, Encoded, encode_for, smt_and, smt_or};
use crate::source::Source;
use crate::symbolic::encode_value_smt;
use spock_ir::{Program, Value};

fn ask(out: &mut Source, name: &str, terms: &[String], arity: usize) {
    writeln!(out, "(echo \"{name}\")");
    writeln!(out, "(assert {})", smt_or(terms));
    // Split the finite disjunction before solving sequence constraints. After
    // simplification a single case may remain, so splitting is optional.
    writeln!(
        out,
        "(check-sat-using (then simplify solve-eqs (or-else split-clause skip) smt))"
    );
    let args = (0..arity).map(|i| format!(" arg{i}")).collect::<String>();
    // The driver requests values only after a satisfiable query.
    writeln!(out, "; (get-value (s_cur{args}))");
    writeln!(out, "(pop)");
}

fn goal(out: &mut Source, enc: &Encoded, name: &str, branches: &[&Branch]) {
    writeln!(out, "(push)");
    let args = &branches[0].args;
    for (index, (_, ty, _)) in args.iter().enumerate() {
        writeln!(out, "(declare-const arg{index} {})", enc.sort(*ty));
    }
    let mut cases = Vec::new();
    for branch in branches {
        assert_eq!(branch.args.len(), args.len());
        let mut terms = branch.axioms.clone();
        terms.push(branch.guard.clone());
        for (i, (_, ty, value)) in branch.args.iter().enumerate() {
            assert_eq!(*ty, args[i].1);
            terms.push(format!("(= arg{i} {value})"));
        }
        cases.push(smt_and(&terms));
    }
    ask(out, name, &cases, args.len());
}

pub fn export(p: &Program, states: &[Value], names: &[String], path: &str) {
    assert!(
        p.model.symmetry.is_empty(),
        "need every state, not representatives"
    );
    let enc = encode_for(p, crate::Solver::Z3).unwrap();
    assert!(enc.constraints.is_empty() && enc.step_constraints.is_empty());
    assert!(enc.assumptions.is_empty() && enc.const_checks.is_empty());
    let mut out = Source::from(enc.preamble.clone());
    writeln!(out, "(declare-const s_cur {})", enc.state_sort);
    writeln!(out, "(assert (or");
    for value in states {
        let state = encode_value_smt(&enc, enc.state_ty, value).unwrap();
        writeln!(out, "(= s_cur {state})");
    }
    writeln!(out, "))");

    let mut seen = BTreeSet::new();
    let mut queries = BTreeMap::<_, Vec<&Branch>>::new();
    let mut original = vec![];
    let mut probes = vec![];
    for b in enc.init_branches.iter().chain(&enc.next_branches) {
        assert!(b.choose_defined.is_empty() && !b.has_unbounded_choose);
        for sk in &b.skolems {
            if seen.insert(&sk.name) {
                sk.declare(&mut out);
            }
        }
        let action = &p.actions[b.action.index()].name;
        let errors = if names.contains(action) {
            queries.entry(action).or_default().push(b);
            &mut probes
        } else {
            &mut original
        };
        for check in &b.eval_checks {
            // Each eval check already carries the guards up to its evaluation site.
            assert!(!check.uncertain_order);
            let mut terms = b.axioms.clone();
            terms.push(format!("(not {})", check.smt));
            errors.push(smt_and(&terms));
        }
    }
    for (name, terms) in [("original-undefined", original), ("probe-error", probes)] {
        writeln!(out, "(push)");
        ask(&mut out, name, &terms, 0);
    }
    for name in names {
        goal(&mut out, &enc, name, &queries[name]);
    }
    std::fs::write(path, out.as_bytes()).unwrap();
}
