import Lean.Data.Json

namespace Scopes

-- JSON Schema Core §8.2.3.2. Assume unique resource IDs, one declaration
-- per name in each resource, and successful static URI resolution.
structure Resource where
  uri : String
  dynamic : String → Bool

abbrev Scope := String → Option String

def binding (r : Resource) (name : String) : Option String :=
  if r.dynamic name then some r.uri else none

def enter (scope : Scope) (r : Resource) : Scope :=
  fun name => scope name <|> binding r name

def inheritPath (path : List Resource) (scope : Scope) : Scope :=
  path.foldl enter scope

-- The incremental map and a search from the entry point agree, including
-- when the path revisits a resource or has no matching dynamic anchor.
theorem first (path : List Resource) (scope : Scope) (name : String) :
    inheritPath path scope name =
      (scope name <|> path.findSome? (fun r => binding r name)) := by
  induction path generalizing scope with
  | nil => cases h : scope name <;> simp [inheritPath, h]
  | cons r rs ih =>
    change inheritPath rs (enter scope r) name = _
    rw [ih]
    cases h : scope name <;> cases b : binding r name <;>
      simp [enter, h, b, List.findSome?]

theorem idempotent (path : List Resource) (scope : Scope) :
    inheritPath path (inheritPath path scope) = inheritPath path scope := by
  funext name
  rw [first, first]
  cases scope name <;> cases path.findSome? (fun r => binding r name) <;> rfl

inductive Reference where
  | static
  | pointer
  | plain (name : String)
  | dynamic (name : String)

-- Only a $dynamicRef whose initial fragment came from a $dynamicAnchor
-- can change the target resource. The fragment name itself stays fixed.
def select (scope : Scope) (initial : String) : Reference → String
  | .dynamic name => (scope name).getD initial
  | _ => initial

theorem correct (path : List Resource) (initial : String) (ref : Reference) :
    select (inheritPath path (fun _ => none)) initial ref =
      match ref with
      | .dynamic name => (path.find? (fun r => r.dynamic name)).elim initial Resource.uri
      | _ => initial := by
  cases ref with
  | dynamic name =>
    simp [select, first]
    induction path with
    | nil => rfl
    | cons r rs ih =>
      cases h : r.dynamic name <;> simp [List.findSome?, List.find?, binding, h] <;> exact ih
  | _ => rfl

/-- info: 'Scopes.correct' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms correct

/-- info: 'Scopes.idempotent' depends on axioms: [propext, Quot.sound] -/
#guard_msgs in
#print axioms idempotent

open Lean

def placements := ["empty", "plain", "a", "b", "both"]

def layer (id placement : String) : Resource :=
  ⟨id, fun name => match name with
    | "node" => id == "outer" || id == "base"
    | "a" | "b" => placement == "both" || placement == name
    | _ => false⟩

def sample (outer middle : String) : Json :=
  let path := [layer "outer" outer, layer "middle" middle, layer "base" "empty"]
  let scope := inheritPath path (fun _ => none)
  let target := select scope "default"
  Json.mkObj [
    ("outer", .str outer), ("middle", .str middle),
    ("a", .str (target (.dynamic "a"))),
    ("b", .str (target (.dynamic "b"))),
    ("node", .str (select scope "base" (.dynamic "node"))),
    ("pointer", .str (target .pointer)),
    ("fixed", .str (target .static)),
    ("plain", .str (select scope "plain" (.plain "a")))]

end Scopes

open Scopes in
def main : IO Unit :=
  IO.println (Lean.toJson (placements.flatMap fun outer =>
    placements.map (sample outer))).compress
