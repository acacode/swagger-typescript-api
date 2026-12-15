import Lean.Data.Json

namespace Composition

-- JSON Schema Core §§10–11, restricted to finite compositions on one object.
-- A failed branch exports no evaluated properties. Even a successful branch
-- that marks no keys must count towards oneOf.
abbrev Marks := String → Bool
abbrev Result := Option Marks

def empty : Marks := fun _ => false

inductive Rule where
  | all | any | one

inductive Schema where
  | top | bottom | ref (name : String)
  | group (rule : Rule) (children : List Schema)
  | neg (child : Schema)
  | branch (condition yes no : Schema)
  | closed (child : Schema)

structure Input where
  keys : List String
  -- Each resolved component has the same result at every use on this object.
  resolve : String → Result

def marks (ds : List Result) : Marks := fun k => ds.any (fun d => d.any (· k))

def combine (ds : List Result) : Rule → Result
  | .all => if ds.all Option.isSome then some (marks ds) else none
  | .any => if ds.any Option.isSome then some (marks ds) else none
  | .one => match ds.filterMap id with
    | [seen] => some seen
    | _ => none

def close (keys : List String) (d : Result) : Result :=
  d.filter (fun seen => keys.all seen)

def eval (i : Input) : Schema → Result
  | .top => some empty
  | .bottom => none
  | .ref name => i.resolve name
  | .group r xs => combine (xs.map (eval i)) r
  | .neg x => if (eval i x).isSome then none else some empty
  | .branch c t e => match eval i c with
    | some seen => combine [some seen, eval i t] .all
    | none => eval i e
  | .closed x => close i.keys (eval i x)

-- TypeTranslator.compose keeps the first occurrence of each reference.
-- Filtering later occurrences from the tail leaves inline schemas alone.
def isRef (name : String) : Schema → Bool
  | .ref n => n == name
  | _ => false

def unique : List Schema → List Schema
  | [] => []
  | .ref n :: xs => .ref n :: (unique xs).filter (fun x => !isRef n x)
  | x :: xs => x :: unique xs

theorem mem_unique (s : Schema) (xs : List Schema) : s ∈ unique xs ↔ s ∈ xs := by
  induction xs with
  | nil => simp [unique]
  | cons x xs ih =>
    cases x with
    | ref n =>
      have h : isRef n s = true ↔ s = .ref n := by cases s <;> simp [isRef]
      by_cases e : s = .ref n <;> simp [unique, ih, e, ← Bool.not_eq_true, h]
    | _ => simp [unique, ih]

theorem unique_all (p : Schema → Bool) (xs : List Schema) :
    (unique xs).all p = xs.all p := by
  apply Bool.eq_iff_iff.mpr
  simp [List.all_eq_true, mem_unique]

theorem unique_any (p : Schema → Bool) (xs : List Schema) :
    (unique xs).any p = xs.any p := by
  apply Bool.eq_iff_iff.mpr
  simp [List.any_eq_true, mem_unique]

def isTop : Schema → Bool
  | .top => true
  | _ => false

def isBottom : Schema → Bool
  | .bottom => true
  | _ => false

-- intersect treats unknown as the identity and never as absorbing.
def intersect (xs : List Schema) : Schema :=
  if xs.any isBottom then .bottom else .group .all (xs.filter (fun x => !isTop x))

theorem intersect_sound (i : Input) (xs : List Schema) :
    eval i (intersect xs) = combine (xs.map (eval i)) .all := by
  unfold intersect
  split
  next h =>
    obtain ⟨x, hx, eq⟩ := List.any_eq_true.mp h
    have : x = .bottom := by cases x <;> simp_all [isBottom]
    subst x
    simp [eval, combine, List.all_eq_true]
    exact ⟨.bottom, hx, by simp [eval]⟩
  next =>
    have ok : (fun x => !!isTop x || (eval i x).isSome) = (Option.isSome ∘ eval i) := by
      funext x
      cases x <;> simp [eval, isTop]
    have seen (k : String) :
        (fun x => !isTop x && (eval i x).any (· k)) =
        ((fun d : Result => d.any (· k)) ∘ eval i) := by
      funext x
      cases x <;> simp [eval, isTop, empty]
    simp only [eval, combine, List.all_map, List.all_filter, Function.comp_apply, ok]
    unfold marks
    simp only [List.any_map, List.any_filter, Function.comp_apply, seen]

def compose (xs : List Schema) : Rule → Schema
  | .all => intersect (unique xs)
  | .any => .group .any (unique xs)
  | .one => .group .one xs

theorem compose_sound (i : Input) (xs : List Schema) (r : Rule) :
    eval i (compose xs r) = combine (xs.map (eval i)) r := by
  cases r with
  | one => simp [compose, eval]
  | all | any =>
    simp only [compose, intersect_sound, eval, combine, List.all_map, List.any_map,
      unique_all, unique_any]
    unfold marks
    simp only [List.any_map, unique_any]

def normalise : Schema → Schema
  | .group r xs => compose (xs.map normalise) r
  | .neg a => .neg (normalise a)
  | .branch c t e => .branch (normalise c) (normalise t) (normalise e)
  | .closed a => .closed (normalise a)
  | x => x

theorem normalise_sound (i : Input) (s : Schema) :
    eval i (normalise s) = eval i s := by
  induction s using Schema.rec
    (motive_2 := fun xs => (xs.map normalise).map (eval i) = xs.map (eval i)) <;>
    simp only [normalise, compose_sound, eval, List.map_cons, List.map_nil, *]

/-- info: 'Composition.normalise_sound' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms normalise_sound

theorem one_counts_occurrences (seen : Marks) (rest : List Result) :
    combine (some seen :: some seen :: rest) .one = none := by
  simp [combine]

theorem failed_branch (keys : List String) (seen : Marks) (k : String)
    (present : k ∈ keys) (unmarked : seen k = false) :
    close keys (combine [some seen, none] .any) = none := by
  simp [close, combine, marks, Option.filter]
  exact ⟨k, present, unmarked⟩

-- A pattern must validate every matching property. Non-matches mark nothing.
def pattern (keys : List String) (test valid : Marks) : Result :=
  if keys.all (fun k => !test k || valid k) then
    some (fun k => keys.contains k && test k)
  else none

theorem invalid_match (keys : List String) (p v : Marks) (k : String)
    (present : k ∈ keys) (matched : p k = true) (invalid : v k = false) :
    pattern keys p v = none := by
  simp [pattern, List.all_eq_true]
  exact ⟨k, present, matched, invalid⟩

theorem overlap (keys : List String) (p q v w : Marks) (k : String)
    (present : k ∈ keys) (left : p k = true) (right : q k = true)
    (ok : (combine [pattern keys p v, pattern keys q w] .all).isSome) :
    v k && w k := by
  simp [combine, pattern, List.all_eq_true] at ok
  apply Bool.and_eq_true_iff.mpr
  constructor
  · simpa [left] using ok.1 k present
  · simpa [right] using ok.2 k present

/-- info: 'Composition.overlap' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms overlap

/-- info: 'Composition.invalid_match' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms invalid_match

/-- info: 'Composition.failed_branch' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms failed_branch

/-- info: 'Composition.one_counts_occurrences' depends on axioms: [propext, Classical.choice] -/
#guard_msgs in
#print axioms one_counts_occurrences

-- Executable witnesses. Give the generator the original schema, and compute
-- the expected marks on its normal form, without using the generator's code.
open Lean

def keyword : Rule → String
  | .all => "allOf"
  | .any => "anyOf"
  | .one => "oneOf"

def document : Schema → Json
  | .top => .bool true
  | .bottom => .bool false
  | .ref n => Json.mkObj [("$ref", .str ("#/components/schemas/" ++ n))]
  | .group r xs => Json.mkObj [(keyword r, toJson (xs.map document))]
  | .neg x => Json.mkObj [("not", document x)]
  | .branch c t e => Json.mkObj [("if", document c), ("then", document t), ("else", document e)]
  | .closed x => Json.mkObj [("allOf", toJson [document x]), ("unevaluatedProperties", .bool false)]

def schemas : List Schema :=
  let p := Schema.ref "Prefix"
  let q := Schema.ref "Suffix"
  let either := Schema.group .any [.top, p]
  [ .group .all [p, .top, q, p],
    .group .all [p, .bottom, q],
    .group .any [p, q, p],
    .group .one [p, q, p],
    .group .one [p, p, p],
    .neg (.group .one [p, q]),
    .branch p q (.neg p),
    .branch (.neg q) p q,
    either,
    .closed either,
    .closed (.group .any [.group .all [p, .top, p], q]),
    .closed (.branch (.group .any [q, p, q]) (.group .one [q, p]) .bottom) ]

abbrev Object := List (String × Json)

def objects : List String → List Object
  | [] => [[]]
  | k :: ks => (objects ks).flatMap fun xs =>
      [xs, (k, .num 0) :: xs, (k, .num 1) :: xs, (k, .str "") :: xs]

def input (xs : Object) : Input :=
  let keys := xs.map Prod.fst
  ⟨keys, fun
    | "Prefix" => pattern keys (·.startsWith "x") (fun k => (xs.lookup k).any (·.getInt?.isOk))
    | "Suffix" => pattern keys (·.endsWith "id") (fun k => (xs.lookup k).any ([.num 0, .str ""].contains ·))
    | _ => none⟩

def witness (s : Schema) (xs : Object) : Json :=
  let i := input xs
  let evaluated := (eval i s).map (fun seen => i.keys.filter seen)
  Json.mkObj [("value", Json.mkObj xs), ("evaluated", toJson evaluated)]

def examples : Json :=
  let keys := ["x", "xid", "id", "other"]
  let inputs := objects keys
  let samples := schemas.map fun s =>
    let cases := inputs.map (witness (normalise s))
    Json.mkObj [("schema", document s), ("cases", toJson cases)]
  Json.mkObj [("keys", toJson keys), ("examples", toJson samples)]

end Composition

def main : IO Unit := IO.println Composition.examples.compress
