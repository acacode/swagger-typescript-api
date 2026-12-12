---
"swagger-typescript-api": patch
---

Preserve the sign when generating numeric enum keys. Negative values now use names such as `ValueNegative1`, so positive values retain names such as `Value1` regardless of their order. Apply the same naming to numeric string keys while preserving enum values, custom names and formatting options.

Keep enum-key formatting separate from cached schema names so matching names do not override enum keys or bypass their formatting hook.
