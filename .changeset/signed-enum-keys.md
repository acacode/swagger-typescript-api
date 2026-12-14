---
"swagger-typescript-api": patch
---

Preserve minus signs and decimal points in enum keys. Numeric strings follow the same rules. Values on the wire stay the same.

After regenerating, replace `Value1` with `ValueNegative1` where it represented `-1`. Keep `Value1` for `1`. Use `Value1Point5` for `1.5` and `ValueNegative1Point5` for `-1.5`.
