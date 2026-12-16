import Lean.Data.Json

namespace Verdicts

-- At one JSON value a definite verdict must agree with concrete membership.
-- A mixed set, or lack of information, is represented by none.
abbrev Verdict := Option Bool

def sound (v : Verdict) (b : Bool) : Prop := v = none ∨ v = some b

inductive Rule where
  | all | any | one

def passes (n hits : Nat) : Rule → Bool
  | .all => hits == n
  | .any => hits > 0
  | .one => hits == 1

-- Lower and upper bounds on the number of successful alternatives.
def classify (n lo hi : Nat) : Rule → Verdict
  | .all => if lo = n then some true else if hi < n then some false else none
  | .any => if lo > 0 then some true else if hi = 0 then some false else none
  | .one => if lo > 1 ∨ hi = 0 then some false else if lo = hi then some true else none

theorem classify_sound (r : Rule) {n lo hi hits : Nat}
    (lower : lo ≤ hits) (upper : hits ≤ hi) (size : hi ≤ n) :
    sound (classify n lo hi r) (passes n hits r) := by
  cases r <;> simp only [classify, passes]
  all_goals split <;> try split
  all_goals simp [sound] <;> omega

def certain (v : Verdict) := v == some true
def possible (v : Verdict) := v != some false

theorem bounds {α : Type} (xs : List α) (f : α → Verdict) (g : α → Bool)
    (ok : ∀ x ∈ xs, sound (f x) (g x)) :
    (xs.map f).countP certain ≤ (xs.map g).countP id ∧
    (xs.map g).countP id ≤ (xs.map f).countP possible ∧
    (xs.map f).countP possible ≤ xs.length := by
  induction xs with
  | nil => simp
  | cons x xs ih =>
    have tail := ih (fun a ha => ok a (by simp [ha]))
    simp at tail
    have head := ok x (by simp)
    simp only [List.map_cons, List.countP_cons, List.length_cons]
    rcases head with h | h <;> rw [h] <;> cases hg : g x <;>
      simp [certain, possible] <;> omega

def choose (c t e : Verdict) : Verdict :=
  match c with
  | some true => t
  | some false => e
  | none => if t = e then t else none

theorem choose_sound {c t e : Verdict} {b x y : Bool}
    (hc : sound c b) (ht : sound t x) (he : sound e y) :
    sound (choose c t e) (if b then x else y) := by
  rcases hc with h | h <;> rw [h] <;> cases b <;> simp [choose] <;> try assumption
  all_goals split <;> simp_all [sound]

inductive Formula where
  | atom (key : Nat)
  | neg (child : Formula)
  | branch (condition yes no : Formula)
  | group (rule : Rule) (children : List Formula)

def analyse (facts : Nat → Verdict) : Formula → Verdict
  | .atom k => facts k
  | .neg x => (analyse facts x).map (!·)
  | .branch c t e => choose (analyse facts c) (analyse facts t) (analyse facts e)
  | .group r xs =>
    let vs := xs.map (analyse facts)
    classify xs.length (vs.countP certain) (vs.countP possible) r

def eval (truth : Nat → Bool) : Formula → Bool
  | .atom k => truth k
  | .neg x => !eval truth x
  | .branch c t e => if eval truth c then eval truth t else eval truth e
  | .group r xs => passes xs.length ((xs.map (eval truth)).countP id) r

theorem analyse_sound (facts : Nat → Verdict) (truth : Nat → Bool)
    (ok : ∀ k, sound (facts k) (truth k)) (s : Formula) :
    sound (analyse facts s) (eval truth s) := by
  induction s using Formula.rec
    (motive_2 := fun xs => ∀ x ∈ xs, sound (analyse facts x) (eval truth x)) with
  | atom k => simpa only [analyse, eval] using ok k
  | neg x ih =>
    simp only [analyse, eval]
    rcases ih with h | h <;> simp [sound, h]
  | branch c t e hc ht he =>
    simpa only [analyse, eval] using choose_sound hc ht he
  | group r xs ih =>
    obtain ⟨lo, hi, n⟩ := bounds xs (analyse facts) (eval truth) ih
    simpa only [analyse, eval] using classify_sound r lo hi n
  | nil x h => cases h
  | cons x xs hx ih y hy =>
    rcases List.mem_cons.mp hy with rfl | h
    · exact hx
    · exact ih y h

/-- info: 'Verdicts.analyse_sound' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms analyse_sound

open Lean

-- Three witnesses for membership of the object kind. The last depends on
-- whether a particular object supplies the required key.
def facts : Nat → Verdict
  | 0 => some true
  | 1 => some false
  | _ => none

def keyword : Rule → String
  | .all => "allOf"
  | .any => "anyOf"
  | .one => "oneOf"

def document : Formula → Json
  | .atom 0 => Json.mkObj [("type", .str "object"), ("minLength", toJson 1)]
  | .atom 1 => Json.mkObj [("type", .str "string")]
  | .atom _ => Json.mkObj [("$ref", .str "#/components/schemas/WithId")]
  | .neg x => Json.mkObj [("not", document x)]
  | .branch c t e => Json.mkObj [("if", document c), ("then", document t), ("else", document e)]
  | .group r xs => Json.mkObj [(keyword r, toJson (xs.map document))]

def examples : List Formula :=
  let atoms := (List.range 3).map Formula.atom
  atoms.map Formula.neg ++
  atoms.flatMap fun a => atoms.flatMap fun b => atoms.flatMap fun c =>
    [.group .all [a, b, c], .group .any [a, b, c], .group .one [a, b, c],
     .branch a b c, .neg (.branch a (.group .any [b, c]) (.group .one [b, c]))]

def replay (s : Formula) : Json :=
  let accepts := fun (hasId : Bool) => eval (fun k => (facts k).getD hasId) s
  Json.mkObj [("schema", document s), ("verdict", toJson (analyse facts s)),
              ("accepted", toJson [accepts false, accepts true])]

end Verdicts

def main : IO Unit := IO.println (Lean.toJson (Verdicts.examples.map Verdicts.replay)).compress
