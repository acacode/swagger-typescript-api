---
"swagger-typescript-api": patch
---

Fix Fetch clients losing headers supplied as `Headers` instances or tuple arrays. Normalise all `HeadersInit` inputs and merge header names case-insensitively, preserving request, security worker, and content type precedence without mutating caller inputs.
