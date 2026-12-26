import Lean.Data.Json

namespace Values
open Lean

-- JSON Schema Validation §6.1.1 treats 1 and 1.0 as the same integer.
def integer : Json → Option Int
  | .num n =>
    let scale : Int := 10 ^ n.exponent
    if n.mantissa % scale = 0 then some (n.mantissa / scale) else none
  | _ => none

inductive Kind where
  | object | array | string | boolean | integer | null

def hasType : Kind → Json → Bool
  | .object, .obj _ | .array, .arr _ | .string, .str _
  | .boolean, .bool _ | .null, .null => true
  | .integer, v => (integer v).isSome
  | _, _ => false

inductive Rule where
  | all | any | one

-- The successful occurrence excludes every other match, even a duplicate.
def holds {α : Type} (xs : List α) (p : α → Prop) : Rule → Prop
  | .all => ∀ x ∈ xs, p x
  | .any => ∃ x ∈ xs, p x
  | .one => ∃ x before after, xs = before ++ x :: after ∧
    (∀ a ∈ before, ¬p a) ∧ p x ∧ (∀ b ∈ after, ¬p b)

def combine {α : Type} (xs : List α) (test : α → Bool) : Rule → Bool
  | .all => xs.all test
  | .any => xs.any test
  | .one => xs.countP test == 1

theorem combine_iff {α : Type} (xs : List α) (rule : Rule) (test : α → Bool)
    (p : α → Prop) (ih : ∀ x, test x = true ↔ p x) :
    combine xs test rule = true ↔ holds xs p rule := by
  cases rule <;> simp [combine, holds, List.all_eq_true, List.any_eq_true,
    List.countP_eq_length_filter, List.length_eq_one_iff, List.filter_eq_cons_iff,
    List.filter_eq_nil_iff, ih]

inductive Schema where
  | top
  | typed (types : List Kind) (body : Schema)
  | interval (lo hi : Int)
  | required (key : String)
  | property (key : String) (child : Schema)
  | items (lo hi : Nat) (child : Schema)
  | group (rule : Rule) (children : List Schema)
  | neg (child : Schema)
  | branch (condition yes no : Schema)

-- The interval includes type: integer. The property, required and items
-- keywords apply only to the corresponding containers.
def satisfies : Schema → Json → Prop
  | .top, _ => True
  | .typed types s, v => (∃ t ∈ types, hasType t v) ∧ satisfies s v
  | .interval lo hi, v => ∃ i, integer v = some i ∧ lo ≤ i ∧ i ≤ hi
  | .required k, .obj fields => ∃ x, fields.get? k = some x
  | .property k s, .obj fields => ∀ x, fields.get? k = some x → satisfies s x
  | .items lo hi s, .arr xs =>
    lo ≤ xs.size ∧ xs.size ≤ hi ∧ ∀ x ∈ xs, satisfies s x
  | .required .., _ | .property .., _ | .items .., _ => True
  | .group rule xs, v => holds xs.attach (fun x =>
      have := List.sizeOf_lt_of_mem x.property
      satisfies x.val v) rule
  | .neg s, v => ¬satisfies s v
  | .branch c t e, v =>
    (satisfies c v → satisfies t v) ∧ (¬satisfies c v → satisfies e v)

abbrev Validator := Json → Bool

def both (f g : Validator) : Validator := fun v => f v && g v

def onObject (test : Std.TreeMap.Raw String Json compare → Bool) : Validator
  | .obj fields => test fields
  | _ => true

def onArray (test : Array Json → Bool) : Validator
  | .arr xs => test xs
  | _ => true

def compile : Schema → Validator
  | .top => fun _ => true
  | .typed types s => both (fun v => types.any (hasType · v)) (compile s)
  | .interval lo hi => fun v => (integer v).any (fun i => decide (lo ≤ i ∧ i ≤ hi))
  | .required k => onObject (fun o => (o.get? k).isSome)
  | .property k s => onObject (fun o => (o.get? k).all (compile s))
  | .items lo hi s => onArray fun xs =>
    decide (lo ≤ xs.size ∧ xs.size ≤ hi) && xs.all (compile s)
  | .group rule xs => fun v => combine xs.attach (fun x =>
      have := List.sizeOf_lt_of_mem x.property
      compile x.val v) rule
  | .neg s => fun v => !compile s v
  | .branch c t e => fun v => if compile c v then compile t v else compile e v

theorem compile_iff (s : Schema) (v : Json) :
    compile s v = true ↔ satisfies s v := by
  induction s using Schema.rec
    (motive_2 := fun xs => ∀ t ∈ xs, ∀ x, compile t x = true ↔ satisfies t x)
    generalizing v with
  | top => simp [compile, satisfies]
  | typed types s ih => simp [compile, both, List.any_eq_true, ih, satisfies]
  | interval lo hi => simp [compile, Option.any_eq_true, satisfies]
  | required k =>
    cases v <;> simp [compile, onObject, satisfies, Option.isSome_iff_exists]
  | property k s ih =>
    cases v <;> simp [compile, onObject, satisfies, Option.all_eq_true, ih]
  | items lo hi s ih =>
    cases v <;> simp [compile, onArray, satisfies, -Array.all_eq_true,
      Array.all_eq_true', ih, and_assoc]
  | group rule xs ih =>
    rw [compile, satisfies]
    exact combine_iff _ _ _ _ (fun x => ih x.val x.property v)
  | neg s ih => simp [compile, satisfies, ← ih]
  | nil t ht _ => cases ht
  | cons x xs hx ih t ht v =>
    rcases List.mem_cons.mp ht with rfl | h
    · exact hx v
    · exact ih t h v
  | branch c t e hc ht he =>
    simp only [compile, satisfies, ← hc, ← ht, ← he]
    split <;> simp_all

/-- info: 'Values.compile_iff' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms compile_iff

theorem object_guard (s : Schema) (v : Json) (other : hasType .object v = false) :
    compile (.typed [.object] s) v = false := by
  simp [← Bool.not_eq_true, compile_iff, satisfies, other]

/-- info: 'Values.object_guard' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms object_guard

-- Replay the source schema against validators emitted for both OAS dialects.
def typeName : Kind → Json
  | .object => .str "object"
  | .array => .str "array"
  | .string => .str "string"
  | .boolean => .str "boolean"
  | .integer => .str "integer"
  | .null => .str "null"

def keyword : Rule → String
  | .all => "allOf"
  | .any => "anyOf"
  | .one => "oneOf"

def document : Schema → Json
  | .top => Json.mkObj []
  | .typed [] _ => .bool false
  | .typed (t :: ts) s =>
    let types := if ts.isEmpty then typeName t else toJson ((t :: ts).map typeName)
    let body := document s
    match s with
    | .typed .. | .interval .. =>
      Json.mkObj [("type", types), ("allOf", .arr #[body])]
    | _ => body.setObjVal! "type" types
  | .interval lo hi =>
    Json.mkObj [("type", .str "integer"), ("minimum", toJson lo), ("maximum", toJson hi)]
  | .required k => Json.mkObj [("required", toJson [k])]
  | .property k s => Json.mkObj [("properties", Json.mkObj [(k, document s)])]
  | .items lo hi s =>
    Json.mkObj [("minItems", toJson lo), ("maxItems", toJson hi), ("items", document s)]
  | .group rule xs => Json.mkObj [(keyword rule, toJson (xs.map document))]
  | .neg s => Json.mkObj [("not", document s)]
  | .branch c t e => Json.mkObj [("if", document c), ("then", document t), ("else", document e)]

def schemas : List Schema :=
  let interval := Schema.interval (-1) 1
  let x := Schema.property "x" interval
  let required := Schema.required "x"
  let boolean := Schema.typed [.boolean] .top
  let nullable := Schema.group .all [.typed [.object, .null] x, required]
  let numeric := Schema.group .all [required, .typed [.object, .integer] x]
  let row := Schema.typed [.object] nullable
  let arrayOf := fun s => Schema.typed [.array] (.items 1 2 s)
  let rows := arrayOf row
  let fallback := Schema.group .all [.required "y", .property "y" boolean]
  let conditional := Schema.typed [.object] (.branch required x fallback)
  let payload := fun s =>
    Schema.typed [.object] (.group .all [.required "payload", .property "payload" s])
  let overlaps := [interval, .interval 0 2, .interval 1 3]
  let repeated := Schema.group .one [interval, boolean, interval]
  [ interval, required, x, .group .all [x, required],
    .items 1 2 interval, arrayOf interval,
    nullable, row, numeric, .typed [.object] numeric,
    .typed [.object] (.group .all [x, .property "y" (.typed [.string] .top)]),
    conditional, rows, payload (.typed [.object] numeric), payload rows,
    .group .any overlaps, .group .one overlaps, repeated,
    .typed [.object] (.group .all [required, x, .neg (.required "y")]),
    .neg (.group .any [row, rows, conditional]),
    .group .one [arrayOf interval, rows, arrayOf interval],
    arrayOf repeated, payload (.group .one [conditional, conditional, rows]),
    .typed [.object] (.branch required (.property "x" repeated) fallback) ]

def values : List Json :=
  let atoms : List Json :=
    [.null, .bool false, .bool true, .str "", toJson (-2 : Int), toJson (-1 : Int),
     .num 0, .num ⟨5, 1⟩, .num ⟨10, 1⟩, .num 2]
  let fields := atoms.flatMap fun v =>
    [Json.mkObj [("x", v)], Json.mkObj [("y", v)],
     Json.mkObj [("x", .num 0), ("y", v)]]
  let small := atoms ++ Json.mkObj [] :: fields
  let row := Json.mkObj [("x", .num 0), ("extra", .null)]
  let limits := [Json.arr #[], .arr #[.num 0, .num 1], .arr #[.num 0, .num 1, .num 0],
                 .arr #[row, row, row]]
  let arrays := limits ++ small.flatMap fun v => [Json.arr #[v], .arr #[row, v], .arr #[v, row]]
  let inputs := small ++ arrays
  inputs ++ inputs.map fun v => Json.mkObj [("payload", v)]

def replay : Json :=
  let cases := schemas.map fun s =>
    Json.mkObj [("schema", document s), ("accepted", toJson (values.map (compile s)))]
  Json.mkObj [("values", toJson values), ("cases", toJson cases)]

end Values

def main : IO Unit := IO.println Values.replay.compress
