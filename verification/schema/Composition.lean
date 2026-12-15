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
  -- None denotes false, some names a subschema for unevaluated values.
  | closed (child : Schema) (remaining : Option String)

structure Input where
  keys : List String
  -- Each resolved component has the same result at every use on this object.
  resolve : String → Result
  -- Validation of a property value against a named subschema.
  validate : String → Marks

def marks (ds : List Result) : Marks := fun k => ds.any (fun d => d.any (· k))

def combine (ds : List Result) : Rule → Result
  | .all => if ds.all Option.isSome then some (marks ds) else none
  | .any => if ds.any Option.isSome then some (marks ds) else none
  | .one => match ds.filterMap id with
    | [seen] => some seen
    | _ => none

def close (keys : List String) (valid : Marks) (d : Result) : Result := do
  let seen ← d
  if keys.all (fun k => seen k || valid k) then
    some (fun k => seen k || keys.contains k)
  else none

def eval (i : Input) : Schema → Result
  | .top => some empty
  | .bottom => none
  | .ref name => i.resolve name
  | .group r xs => combine (xs.map (eval i)) r
  | .neg x => if (eval i x).isSome then none else some empty
  | .branch c t e => match eval i c with
    | some seen => combine [some seen, eval i t] .all
    | none => eval i e
  | .closed x rest => close i.keys (rest.elim empty i.validate) (eval i x)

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
  | .closed a rest => .closed (normalise a) rest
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

theorem any_marks (ds : List Result) (seen : Marks) (ok : combine ds .any = some seen)
    (k : String) : seen k = true ↔ ∃ child, some child ∈ ds ∧ child k = true := by
  simp [combine] at ok
  rw [← ok.2]
  simp [marks, Option.any_eq_true]
  grind

private theorem marks_eq (a b : Marks) : a = b ↔ ∀ k, b k = true ↔ a k = true := by
  rw [eq_comm, funext_iff]
  exact forall_congr' (fun _ => Bool.eq_iff_iff)

-- Regex matching and validation of the corresponding value are inputs.
structure Pattern where
  test : Marks
  valid : Marks

def pattern (keys : List String) (p : Pattern) : Result :=
  if keys.all (fun k => !p.test k || p.valid k) then
    some (fun k => keys.contains k && p.test k)
  else none

def patterns (keys : List String) (ps : List Pattern) : Result :=
  combine (ps.map (pattern keys)) .all

theorem patterns_iff (keys : List String) (ps : List Pattern) (seen : Marks) :
    patterns keys ps = some seen ↔
      (∀ p ∈ ps, ∀ k ∈ keys, p.test k = true → p.valid k = true) ∧
      (∀ k, seen k = true ↔ k ∈ keys ∧ ∃ p ∈ ps, p.test k = true) := by
  simp [patterns, combine, pattern, List.all_eq_true, Classical.or_iff_not_imp_left]
  intro ok
  have matched (p : Pattern) (hp : p ∈ ps) :
      pattern keys p = some (fun k => keys.contains k && p.test k) := by
    simp [pattern, List.all_eq_true, Classical.or_iff_not_imp_left]
    exact ok p hp
  simp [marks_eq, marks, List.any_map, List.any_eq_true]
  apply forall_congr'
  intro k
  apply iff_congr Iff.rfl
  constructor
  · rintro ⟨p, hp, h⟩
    simp [matched p hp] at h
    exact ⟨h.1, p, hp, h.2⟩
  · rintro ⟨hk, p, hp, h⟩
    exact ⟨p, hp, by simp [matched p hp, hk, h]⟩

theorem close_iff (keys : List String) (valid : Marks) (d : Result) (seen : Marks) :
    close keys valid d = some seen ↔
      ∃ prior, d = some prior ∧
        (∀ k ∈ keys, prior k = false → valid k = true) ∧
        (∀ k, seen k = true ↔ prior k = true ∨ k ∈ keys) := by
  cases d <;> simp [close, List.all_eq_true]
  simp [marks_eq, Classical.or_iff_not_imp_left]

/-- info: 'Composition.patterns_iff' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms patterns_iff

/-- info: 'Composition.close_iff' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms close_iff

/-- info: 'Composition.any_marks' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms any_marks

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

def reference (n : String) : Json := Json.mkObj [("$ref", .str ("#/components/schemas/" ++ n))]

def document : Schema → Json
  | .top => .bool true
  | .bottom => .bool false
  | .ref n => reference n
  | .group r xs => Json.mkObj [(keyword r, toJson (xs.map document))]
  | .neg x => Json.mkObj [("not", document x)]
  | .branch c t e => Json.mkObj [("if", document c), ("then", document t), ("else", document e)]
  | .closed x rest => Json.mkObj [
      ("allOf", toJson [document x]),
      ("unevaluatedProperties", rest.elim (.bool false) reference)]

def schemas : List Schema :=
  let p := Schema.ref "Prefix"
  let q := Schema.ref "Suffix"
  let either := Schema.group .any [.top, p]
  let withZeros := Schema.closed p (some "Zero")
  [ .group .all [p, .top, q, p],
    .group .all [p, .bottom, q],
    .group .any [p, q, p],
    .group .one [p, q, p],
    .group .one [p, p, p],
    .neg (.group .one [p, q]),
    .branch p q (.neg p),
    .branch (.neg q) p q,
    either,
    .closed either none,
    .closed (.group .any [.group .all [p, .top, p], q]) none,
    .closed (.branch (.group .any [q, p, q]) (.group .one [q, p]) .bottom) none,
    .ref "Triple",
    .closed withZeros none,
    .closed (.group .any [withZeros, q]) none ]

abbrev Object := List (String × Json)

def objects : List String → List Object
  | [] => [[]]
  | k :: ks => (objects ks).flatMap fun xs =>
      [xs, (k, .num 0) :: xs, (k, .num 1) :: xs, (k, .str "") :: xs]

def input (xs : Object) : Input :=
  let keys := xs.map Prod.fst
  let zero := fun k => xs.lookup k == some (.num 0)
  let p : Pattern := ⟨(·.startsWith "x"), fun k => (xs.lookup k).any (·.getInt?.isOk)⟩
  let q : Pattern := ⟨(·.endsWith "id"), fun k => (xs.lookup k).any ([.num 0, .str ""].contains ·)⟩
  let r : Pattern :=
    ⟨fun k => k == "xid" || k == "other", fun k => xs.lookup k != some (.str "")⟩
  let resolve := fun
    | "Prefix" => patterns keys [p]
    | "Suffix" => patterns keys [q]
    | "Triple" => patterns keys [p, q, r]
    | _ => none
  ⟨keys, resolve, fun n => if n == "Zero" then zero else empty⟩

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
