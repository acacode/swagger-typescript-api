---
"swagger-typescript-api": patch
---

Allow callers to omit the request body when `required` is absent. Respect `required` on referenced request bodies. With Zod enabled, validate required properties when the caller supplies a body.
