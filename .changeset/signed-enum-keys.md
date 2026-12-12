---
"swagger-typescript-api": patch
---

Preserve minus signs and decimal points in generated enum keys. For example, `-1`, `1`, `-1.5` and `-15` now produce `ValueNegative1`, `Value1`, `ValueNegative1Point5` and `ValueNegative15` in either order. Numeric strings follow the same naming rules. Enum values on the wire are unchanged.

After regenerating, update references to renamed members. For example, replace `Value1` with `ValueNegative1` where it previously represented `-1`, and use `Value1Point5` for `1.5`.

Keep enum keys separate from cached schema names so matching names do not override enum keys or bypass their formatting hook.
