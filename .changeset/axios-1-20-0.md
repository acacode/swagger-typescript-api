---
'swagger-typescript-api': patch
---

Move the generator's own axios dependency to 1.20.0, clearing three high advisories
(GHSA-3pq3-5fj3-cg6v, GHSA-542g-h47m-68v8, GHSA-c29m-xwm3-cm6r) in the CLI's request
path. Generated clients keep their own axios version, so this does not change emitted code.
