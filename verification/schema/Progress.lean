import Lean.Data.Json

namespace Progress

-- Same-instance references include allOf. Properties and items descend
-- to strictly shorter JSON subtrees and may revisit any schema node.
structure Graph (n : Nat) where
  same : Fin n → List (Fin n)
  child : Fin n → List (Fin n)

variable {n : Nat} (g : Graph n) (rank : Fin n → Nat)

def checked : Bool :=
  (List.finRange n).all fun x =>
    decide (rank x < n) && (g.same x).all fun y => decide (rank y < rank x)

abbrev State (n : Nat) := Fin n × Nat

-- The recursive call comes first, as in Lean's WellFounded relation.
inductive Call : State n → State n → Prop where
  | same {x y h} : y ∈ g.same x → Call (y, h) (x, h)
  | child {x y h k} : y ∈ g.child x → k < h → Call (y, k) (x, h)

def cost (s : State n) := s.2 * n + rank s.1

theorem decreases (ok : checked g rank) {a b : State n} (step : Call g a b) :
    cost rank a < cost rank b := by
  simp [checked, List.all_eq_true] at ok
  cases step with
  | same edge => exact Nat.add_lt_add_left (ok _ |>.2 _ edge) _
  | @child x y h k _ shorter =>
    have smaller := Nat.mul_le_mul_right n shorter
    rw [Nat.succ_mul] at smaller
    have bound := (ok y).1
    simp only [cost]
    omega

theorem terminates (ok : checked g rank) : WellFounded (Call g) :=
  Subrelation.wf (fun {_ _} step => decreases g rank ok step) (measure (cost rank)).wf

/-- info: 'Progress.terminates' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms terminates

-- Bound a single path of recursive calls, not the work across sibling paths.
theorem path_bound (ok : checked g rank) (path : Nat → State n) (k : Nat)
    (steps : ∀ i < k, Call g (path (i+1)) (path i)) :
    cost rank (path k) + k ≤ cost rank (path 0) := by
  induction k with
  | zero => simp
  | succ k ih =>
    have prior := ih (fun i h => steps i (Nat.lt_succ_of_lt h))
    have last := decreases g rank ok (steps k (Nat.lt_succ_self k))
    omega

/-- info: 'Progress.path_bound' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms path_bound

-- Look for a non-empty path to the supplied target. A bad proposed rank
-- alone would not imply a cycle.
def reaches : Nat → Fin n → Fin n → Bool
  | 0, _, _ => false
  | k+1, x, y => (g.same x).any fun z => z == y || reaches k z y

theorem reaches_sound {k : Nat} {x y : Fin n} (h : reaches g k x y) :
    Relation.TransGen (Call g) (y, 0) (x, 0) := by
  induction k generalizing x with
  | zero => simp [reaches] at h
  | succ k ih =>
    simp [reaches, List.any_eq_true] at h
    obtain ⟨z, e, rfl | next⟩ := h
    · exact .single (.same e)
    · exact .tail (ih next) (.same e)

theorem cycle {x : Fin n} (loop : reaches g n x x) : ¬ WellFounded (Call g) := by
  intro wf
  have no : ∀ s, ¬Relation.TransGen (Call g) s s := by
    intro s
    induction s using wf.transGen.induction with
    | h s ih => exact fun e => ih s e e
  exact no _ (reaches_sound g loop)

/-- info: 'Progress.cycle' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms cycle

-- On the replay's object paths, each node checks one optional marker.
inductive Sample (n : Nat) where
  | invalid
  | leaf (bad : Option (Fin n))
  | field (key : Fin n) (value : Sample n)

def height : Sample n → Nat
  | .field _ value => height value + 1
  | _ => 0

def accepts (ok : checked g rank) (x : Fin n) (v : Sample n) : Bool :=
  (g.same x).attach.all (fun y => accepts ok y.val v) &&
    match v with
    | .invalid => false
    | .leaf bad => bad != some x
    | .field key value =>
      if _h : key ∈ g.child x then accepts ok key value else true
termination_by cost rank (x, height v)
decreasing_by
  · exact decreases g rank ok (.same y.property)
  · exact decreases g rank ok (.child _h (Nat.lt_succ_self _))

/-- info: 'Progress.accepts' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms accepts

open Lean

def document : Sample n → Json
  | .invalid => .null
  | .leaf none => Json.mkObj []
  | .leaf (some key) => Json.mkObj [("mark" ++ toString key.val, .bool false)]
  | .field key value => Json.mkObj [("to" ++ toString key.val, document value)]

-- Truncate the proposed longest path at n. Only checked ranks are used.
def propose : Nat → Fin n → Nat
  | 0, _ => 0
  | k+1, x => ((g.same x).map fun y => propose k y + 1).max?.getD 0

def sample (inputs : List (Sample n)) : Json :=
  let nodes := List.finRange n
  let edges := nodes.map fun x =>
    Json.mkObj [("same", toJson ((g.same x).map Fin.val)),
                ("child", toJson ((g.child x).map Fin.val))]
  let r := propose g n
  let result := if ok : checked g r then
      ("accepted", toJson (nodes.map fun x => inputs.map (accepts g r ok x)))
    else
      ("cycles", toJson ((nodes.filter fun x => reaches g n x x).map Fin.val))
  Json.mkObj [("edges", toJson edges), result]

def suite (graphs : List (Graph n)) : Json :=
  let nodes := List.finRange n
  let leaves := Sample.invalid :: .leaf none :: nodes.map (fun x => .leaf (some x))
  let extend := fun xs => nodes.flatMap (fun x => xs.map (Sample.field x))
  let inputs := leaves ++ extend leaves ++ extend (extend leaves)
  Json.mkObj [("values", toJson (inputs.map document)),
              ("graphs", toJson (graphs.map fun graph => sample graph inputs))]

-- Two independent bits per directed pair, including self-edges.
def pairs (mask : Nat) : Graph 2 :=
  let edges := fun (bit : Nat) (x : Fin 2) =>
    (List.finRange 2).filter fun y => mask.testBit (4 * x.val + 2 * y.val + bit)
  ⟨edges 0, edges 1⟩

-- Both branches share node 3, which re-enters node 0 on a child.
-- An additional same-instance edge to 0 makes that graph unguarded.
def diamond (extra : Bool) : Graph 4 :=
  ⟨fun x => match x.val with
    | 0 => [1, 2]
    | 1 | 2 => [3]
    | _ => if extra then [0] else [],
   fun x => if x.val == 3 then [0] else []⟩

end Progress

open Progress

def main : IO Unit := IO.println (Lean.toJson [
  suite ((List.range 256).map pairs), suite [diamond false, diamond true]]).compress
