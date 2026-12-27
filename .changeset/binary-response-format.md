---
"swagger-typescript-api": patch
---

Read binary downloads as `Blob` values in the generated Fetch client. For media ranges such as `image/*`, the response type includes both the declared value and `Blob`. Zod checks the representation selected by the actual content type.
