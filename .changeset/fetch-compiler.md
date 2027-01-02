---
"swagger-typescript-api": major
---

Generate TypeScript Fetch clients and standalone contracts from Swagger 2.0 or OpenAPI 3.0, 3.1 or 3.2. The generator ships as an ES module. Follow the [migration guide](https://github.com/acacode/swagger-typescript-api/blob/main/docs/migration.mdx) before regenerating.

- Generate into a fresh directory. Import from `index.ts` and keep `.sta-manifest.json` with the output. The CLI defaults to `./generated`. Use `--no-client` for standalone contracts.
- Use `defineConfig` from `swagger-typescript-api` in `swagger-typescript-api.config.ts`. Node.js loads the file directly. JSON configuration remains available.
- Replace legacy library options with `generate({ source })`. Check `result.ok` before calling `write`. Replace templates and hooks with typed plugins.
- The default Fetch client and standalone contracts need no Zod dependency. For runtime checks and named schemas such as `PetSchema`, add `zodValidation()` to `plugins` or pass `--validation zod` and install `zod@^4.6.7` in the client application.
- Replace `new Api(...)` with `createClient(...)`. Pass parameters and the request body in one object. Move Axios interceptors into a Fetch wrapper.
- Handle HTTP errors as typed results. Check `match` and `body.kind` before reading the body. With the Zod plugin, schema mismatches in requests reject before authorisation. Invalid responses retain their HTTP metadata.
- Omit `readOnly` fields in requests and `writeOnly` fields in responses. The generated types mark them as optional `never` properties in the restricted direction.
- Use a string schema for serialised text including XML. The Fetch generator warns about unsupported text representations and preserves branded scalar types.
- Supply non-empty lists for required style-encoded array parameters. JSON parameters still accept empty arrays and nulls when declared.
- For requests with wildcard media types, use a concrete type argument in annotations such as `UploadInput<"image/png">`. Direct calls infer it from a literal `contentType`. You can omit `contentType` if the wildcard is the only declaration and `Blob.type` matches it.
- Use `bigint` for signed 64-bit integers. When several `anyOf` groups constrain the same fields, both Fetch clients choose compatible `number` and `bigint` representations across all the groups.
- String and numeric enums default to a constant object and a type with the same name. Choose `enumStyle` globally or `selectEnumStyle` per enum. Use `mapSchema` and `mapScalar` to adapt standalone contracts to a custom transport.
- Read server-sent events with `for await`.
- Keep `.ts` extensions in relative imports. Enable `rewriteRelativeImportExtensions` if you compile the client with TypeScript.
