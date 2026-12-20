---
"swagger-typescript-api": patch
---

The Fetch client returns a separate result object, so it can use responses with a read-only `data` property. Read decoded data from `reply.body.data` when `reply.body.kind === "decoded"`.
