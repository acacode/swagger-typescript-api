import Lean.Data.Json

namespace Integers

-- RFC 8259 §6, after tokenisation. A signed coefficient and net exponent
-- denote an exact ratio. No binary floating-point operation is involved.
def numerator (c e : Int) := c * 10 ^ e.toNat
def denominator (e : Int) : Int := 10 ^ (-e).toNat

-- https://spec.openapis.org/registry/format/int64 with type: integer.
def allowed (lo hi x : Int) : Prop :=
  -(2^63) ≤ x ∧ x < 2^63 ∧ lo ≤ x ∧ x ≤ hi

def convert (lo hi c e : Int) : Option Int :=
  let n := numerator c e
  let d := denominator e
  let q := n / d
  if n % d = 0 ∧ -(2^63) ≤ q ∧ q < 2^63 ∧ lo ≤ q ∧ q ≤ hi then some q else none

theorem convert_iff (lo hi c e x : Int) :
    convert lo hi c e = some x ↔
      numerator c e = x * denominator e ∧ allowed lo hi x := by
  have nz : denominator e ≠ 0 := Int.pow_ne_zero (by decide)
  unfold convert
  dsimp only
  constructor
  · split
    next h =>
      intro eq
      cases eq
      exact ⟨(Int.ediv_mul_cancel (Int.dvd_of_emod_eq_zero h.1)).symm, h.2⟩
    next => simp
  · rintro ⟨eq, lower, upper, min, max⟩
    rw [eq, Int.mul_ediv_cancel _ nz]
    exact ite_eq_left ⟨by simp, lower, upper, min, max⟩

/-- info: 'Integers.convert_iff' depends on axioms: [propext] -/
#guard_msgs in
#print axioms convert_iff

-- Appending k fractional zeroes to an integer changes neither its value nor its bounds.
theorem roundTrip (lo hi x : Int) (k : Nat) :
    convert lo hi (x * 10^k) (-k) = some x ↔ allowed lo hi x := by
  simp [convert_iff, numerator, denominator]

/-- info: 'Integers.roundTrip' depends on axioms: [propext] -/
#guard_msgs in
#print axioms roundTrip

-- For a nonzero coefficient with at least k + 1 digits, a valid result fits in 19 digits.
theorem cutoff {lo hi c e x : Int} {k : Nat} (digits : 10^k ≤ c.natAbs)
    (ok : convert lo hi c e = some x) : k + 1 + e ≤ 19 := by
  obtain ⟨eq, lower, upper, _⟩ := (convert_iff ..).mp ok
  have same := congrArg Int.natAbs eq
  simp [numerator, denominator, Int.natAbs_mul, Int.natAbs_pow] at same
  apply Classical.byContradiction
  intro h
  have bound : 10^(19 + (-e).toNat) ≤ (10:Nat)^(k + e.toNat) :=
    Nat.pow_le_pow_right (by decide) (by omega)
  rw [Nat.pow_add, Nat.pow_add] at bound
  have large := Nat.le_trans bound (Nat.mul_le_mul_right _ digits)
  rw [same] at large
  have := Nat.le_of_mul_le_mul_right large (Nat.pow_pos (by decide))
  omega

/-- info: 'Integers.cutoff' depends on axioms: [propext, Classical.choice, Quot.sound] -/
#guard_msgs in
#print axioms cutoff

open Lean

-- Construct the wire spelling and exact coefficient from the same digits.
def sample (whole : String) (fraction := "") (exponent : Int := 0) : Json :=
  let token := whole ++ (if fraction.isEmpty then "" else "." ++ fraction) ++
    (if exponent == 0 then "" else "e" ++ toString exponent)
  let c := (whole ++ fraction).toInt!
  let e := exponent - fraction.length
  let result := fun lo hi => toJson ((convert lo hi c e).map toString)
  Json.mkObj [("token", .str token), ("full", result (-(2^63)) (2^63 - 1)),
              ("bounded", result (-2) 7)]

def examples := [
  sample "-9223372036854775809", sample "-9223372036854775808", sample "-9223372036854775807",
  sample "9223372036854775806", sample "9223372036854775807", sample "9223372036854775808",
  sample "9007199254740991", sample "9007199254740992", sample "9007199254740993",
  sample "-9" "223372036854775808" 18, sample "922337203685477580700" "" (-2),
  sample "9007199254740993" "000", sample "9007199254740992" "1",
  sample "-3", sample "-2" "00", sample "-1", sample "-0", sample "0" "07" 2,
  sample "6", sample "7", sample "8", sample "7" "0000000000000001",
  sample "5" "" (-324), sample "1" "" (-400), sample "1" "" 19]

end Integers

def main : IO Unit := IO.println (Lean.toJson Integers.examples).compress
