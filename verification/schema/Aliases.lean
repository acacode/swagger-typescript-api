import Lean.Data.Json

namespace Aliases

-- Each transparent alias has one successor. A concrete declaration has none.
-- References inside objects and arrays are outside this relation.
variable {A : Type} [DecidableEq A] (next : A → Option A)

inductive Outcome (α : Type) where
  | target (node : α)
  | cycle (node : α)

def walk (pending : List A) (x : A) : Outcome A :=
  if _h : x ∈ pending then
    match next x with
    | none => .target x
    | some y => walk (pending.erase x) y
  else .cycle x
termination_by pending.length
decreasing_by
  have := List.length_pos_of_mem _h
  rw [List.length_erase_of_mem _h]
  omega

-- Every path contains at least one edge, so reaching oneself witnesses a cycle.
inductive Follows : A → A → Prop where
  | edge {a b} : next a = some b → Follows a b
  | step {a b c} : Follows a b → next b = some c → Follows a c

def Valid (origin : A) : Outcome A → Prop
  | .target v => (origin = v ∨ Follows next origin v) ∧ next v = none
  | .cycle v => (origin = v ∨ Follows next origin v) ∧ Follows next v v

theorem traverse (origin : A) (vertices remaining : List A) (x : A)
    (closed : ∀ {s t}, s ∈ vertices → next s = some t → t ∈ vertices)
    (member : x ∈ vertices)
    (reach : origin = x ∨ Follows next origin x)
    (ancestors : ∀ v, v ∈ vertices → v ∉ remaining → Follows next v x) :
    Valid next origin (walk next remaining x) := by
  induction remaining, x using walk.induct next with
  | case1 pending x hx terminal =>
    rw [walk, dite_eq_left hx, terminal]
    exact ⟨reach, terminal⟩
  | case2 pending x hx y edge ih =>
    rw [walk, dite_eq_left hx, edge]
    apply ih (closed member edge)
    · right
      cases reach with
      | inl eq => subst origin; exact .edge edge
      | inr path => exact .step path edge
    · intro v hv removed
      by_cases same : v = x
      · subst v; exact .edge edge
      · have prior := fun h => removed ((List.mem_erase_of_ne same).mpr h)
        exact .step (ancestors v hv prior) edge
  | case3 pending x hx =>
    rw [walk, dite_eq_right hx]
    exact ⟨reach, ancestors x member hx⟩

theorem correct (vertices : List A) (x : A)
    (closed : ∀ {s t}, s ∈ vertices → next s = some t → t ∈ vertices)
    (member : x ∈ vertices) :
    Valid next x (walk next vertices x) :=
  traverse next x vertices vertices x closed member (.inl rfl) (fun _ hv h => False.elim (h hv))

/-- info: 'Aliases.correct' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms correct

-- Four nodes allow two aliases to share a suffix of two declarations.
open Lean

def names := ["A", "B", "C", "D"]

def graphs : List (String → Option String) :=
  let choices := none :: names.map some
  names.foldr (fun name gs => gs.flatMap fun g =>
    choices.map fun value node => if node == name then value else g node) [fun _ => none]

def sample (successor : String → Option String) : Json :=
  Json.mkObj (names.map fun node =>
    let (cycle, destination) := match walk successor names node with
      | .target y => (false, y)
      | .cycle y => (true, y)
    (node, Json.mkObj [("next", toJson (successor node)), ("cycle", toJson cycle),
      ("destination", .str destination)]))

end Aliases

def main : IO Unit := IO.println (Lean.toJson (Aliases.graphs.map Aliases.sample)).compress
