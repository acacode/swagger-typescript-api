---
"swagger-typescript-api": major
---

Generate TypeScript Fetch clients and standalone contracts from Swagger 2.0, OpenAPI 3.0, and OpenAPI 3.1. The generator ships as an ES module. Follow the [migration guide](https://github.com/acacode/swagger-typescript-api/blob/main/docs/migration.mdx) before regenerating.

- Generate into a fresh directory. Import from `index.ts` and keep `.sta-manifest.json` with the output. The CLI defaults to `./generated`. Use `--no-client` for standalone contracts.
- Replace legacy library options with `generateApi({ source })`. Check `result.ok` before calling `writeFiles`. Replace templates and hooks with typed plugins.
- Install `zod@^4.6.7` in the application that uses the Fetch client. Import named schemas such as `PetSchema` for independent validation. Standalone contracts do not import Zod.
- Replace `new Api(...)` with `createClient(...)`. Pass parameters and the request body in one object. Move Axios interceptors into a Fetch wrapper.
- Handle HTTP errors as typed results. Check `match` and `body.kind` before reading the body. Invalid input rejects before authorisation. Invalid responses retain their HTTP metadata.
- Use `bigint` for signed 64-bit integers. String and numeric enums now export a constant object and a type with the same name. Read server-sent events with `for await`.
- Keep `.ts` extensions in relative imports. Enable `rewriteRelativeImportExtensions` if you compile the client with TypeScript.
