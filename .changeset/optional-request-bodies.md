---
"swagger-typescript-api": patch
---

Make request body parameters optional when `required` is omitted. Respect `required` on referenced request bodies while preserving required properties within optional bodies.

After regenerating a client, check the argument order at call sites. An optional query or mandatory request options can now precede the optional body.
