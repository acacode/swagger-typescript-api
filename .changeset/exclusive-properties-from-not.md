---
"swagger-typescript-api": minor
---

Add `exclusivePropertiesFromNot` (`--exclusive-properties-from-not`) to generate a union when `not` makes object properties mutually exclusive, as in `not: { required: [a, b] }`. Each member gets a branch that sets it and marks the others `never`, so TypeScript rejects objects that set two of them. It is off by default, so generated output does not change unless you enable it.
