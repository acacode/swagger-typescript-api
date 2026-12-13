---
"swagger-typescript-api": minor
---

Add `disableFormatRouteNames` option (CLI: `--disable-format-route-names`, alias `--allow-special-character`) to preserve `operationId` verbatim as the route method name when it is a valid identifier, so `sample_getInfo` stays `sample_getInfo` instead of becoming `sampleGetInfo`.
