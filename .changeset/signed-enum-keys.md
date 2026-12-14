---
"swagger-typescript-api": patch
---

Preserve minus signs and decimal points in enum keys. For example, `-1`, `1`, and `-1.5` produce `ValueNegative1`, `Value1`, and `ValueNegative1Point5`. Numeric strings follow the same rules. Update references to renamed members after regenerating. Values on the wire stay the same.
