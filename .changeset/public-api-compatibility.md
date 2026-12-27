---
"swagger-typescript-api": patch
---

Keep Fetch methods with optional GET or HEAD bodies and warn when omitting those bodies. Required bodies still stop client generation. Standalone contracts preserve both kinds of bodies.

Apply Swagger positional item constraints only to arrays. Support binary multipart transfers, mixed request fields and SDP text in OpenAPI 3.1 and 3.2.

Send and decode structured YAML. Enable Zod to validate the decoded value. Install `yaml@^2.9.1` in the client project for structured YAML responses.

Preserve decimal integer bounds and `multipleOf` values from JSON and YAML specifications. Report an invalid response if a plain integer would round and no exact representation matches its schema.

Resolve relative references in GitLab repository file URLs and GitHub raw files. Keep the GitLab revision and send download headers only to the original origin.

Decode URL-encoded object responses in OpenAPI 3.0 and 3.1 as well as 3.2. Select the integer representation in tagged response unions using literal and enum values, including referenced schemas.

Reuse private types for repeated tuple elements so nested arrays of objects and choices can compile within the existing expansion limit. Exclude array positions where every alternative is impossible.

Quote property names that TypeScript cannot parse as identifiers. Omit unsupported characters from generated model names and report invalid identifiers returned by `proposeName` or `mapScalar`.
