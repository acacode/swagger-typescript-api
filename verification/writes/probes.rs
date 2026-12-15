// Only used in the instrumented build, as a child module of spock_engine::writes.
use super::{Definer, Variant, augment, bind_goals};
use spock_ir::{BinOp, Expr, ExprKind, Program, Span, Step};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Probe {
    Difference,
    Equal,
    Undefined,
    Site,
    Local,
}

fn probe() -> Probe {
    static MODE: std::sync::OnceLock<Probe> = std::sync::OnceLock::new();
    *MODE.get_or_init(|| match std::env::var("WRITE_PROBE").as_deref() {
        Err(_) | Ok("different") => Probe::Difference,
        Ok("same") => Probe::Equal,
        Ok("undefined") => Probe::Undefined,
        Ok("site") => Probe::Site,
        Ok("local") => Probe::Local,
        _ => panic!("unrecognised write probe"),
    })
}

// Even a failing shadow let must satisfy subsequent original guards.
pub(super) fn blocked(tail: &Step, state: &Expr) -> Step {
    fn stutter(step: &mut Step, state: &Expr) {
        if let Step::Yield(value) = step {
            *value = state.clone();
        } else {
            crate::requires::each_child_mut(step, &mut |s| stutter(s, state));
        }
    }
    match probe() {
        Probe::Difference | Probe::Equal => Step::Stop,
        _ => {
            let mut step = tail.clone();
            stutter(&mut step, state);
            step
        }
    }
}

pub fn inspect(program: &Program, names: &[String]) -> Program {
    let (mut out, goals, truncated) = augment(program, program.actions.len());
    assert!(truncated.is_empty());
    let chosen: Vec<_> = goals
        .iter()
        .filter(|goal| names.contains(&out.actions[goal.goal.index()].name))
        .collect();
    assert_eq!(chosen.len(), names.len());
    bind_goals(&mut out, &chosen);
    out
}

pub(super) fn comparison(original: Expr, other: Expr) -> ExprKind {
    match probe() {
        Probe::Equal => ExprKind::Binary(BinOp::Eq, Box::new(original), Box::new(other)),
        Probe::Difference => ExprKind::Binary(BinOp::Ne, Box::new(original), Box::new(other)),
        _ => ExprKind::Bool(false),
    }
}

pub(super) fn mark(program: &mut Program, e: &Expr, out: &mut [Variant]) {
    // Mark the expression before lifting it into the caller. Keep the original
    // value downstream so unrelated failures cannot look like a local change.
    if matches!(probe(), Probe::Site | Probe::Local) {
        let ty = program.intern(spock_ir::Type::Bool);
        for v in out {
            let cond = Expr {
                kind: ExprKind::Bool(false),
                ty,
                span: Span {
                    file: u32::MAX,
                    ..e.span
                },
            };
            v.expr.kind = ExprKind::If {
                cond: Box::new(cond),
                then: Box::new(v.expr.clone()),
                otherwise: Box::new(e.clone()),
            };
        }
    }
}

impl Definer<'_> {
    pub(super) fn probe_condition(&mut self, e: &Expr) -> Option<Expr> {
        // Reuse the definer's short-circuit and match semantics. A failed
        // synthetic check witnesses evaluation or a defined change in value.
        if let ExprKind::If {
            cond,
            then,
            otherwise,
        } = &e.kind
            && cond.span.file == u32::MAX
            && matches!(cond.kind, ExprKind::Bool(false))
        {
            if probe() == Probe::Site {
                return Some(self.mk(ExprKind::Bool(false), e.span));
            }
            let defined = self.defined(then);
            let equal = self.mk(
                ExprKind::Binary(BinOp::Eq, then.clone(), otherwise.clone()),
                e.span,
            );
            return Some(match defined {
                None => equal,
                Some(d) => self.mk(
                    ExprKind::Binary(BinOp::Implies, Box::new(d), Box::new(equal)),
                    e.span,
                ),
            });
        }
        None
    }
}
