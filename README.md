<h1 align="center">
  <img src="pages/public/logo.png" width="104" height="104" alt="">
  <br>
  Swagger TypeScript API
</h1>

<p align="center">
  Generate a typed Fetch client or standalone TypeScript types from Swagger or OpenAPI.
</p>

<p align="center">
  <a href="https://acacode.github.io/swagger-typescript-api/"><strong>Documentation</strong></a> ·
  <a href="#quickstart">Quickstart</a> ·
  <a href="pages/types.md">Types only</a> ·
  <a href="docs/migration.mdx">Migrate from v13</a> ·
  <a href="https://www.npmjs.com/package/swagger-typescript-api">npm</a> ·
  <a href="https://github.com/acacode/swagger-typescript-api/discussions">Discussions</a>
</p>

## Sponsor this project

If Swagger TypeScript API saves you time, you can support its maintainers.

- Support Sergey Volkov (@js2me) on Boosty with a [one-time donation](https://boosty.to/js2me/donate) or a [Supporter subscription for 200 RUB per month](https://boosty.to/js2me/purchase/4229066?ssource=DIRECT&share=subscription_link).
- Support Sora Morimoto (@smorimoto) on [GitHub Sponsors](https://github.com/sponsors/smorimoto).

## Quickstart

Use Node.js 22.x (from 22.22.3), 24.x (from 24.8.0), or 26 and later.

Replace `openapi.yaml` with your JSON or YAML file. The generator supports Swagger 2.0 and OpenAPI 3.0, 3.1 and 3.2.

```sh
npm install --save-dev swagger-typescript-api
npx sta generate -p ./openapi.yaml
```

Import the client from `generated/index.ts`. This example uses the [Pets API](docs/index.mdx#describe-an-endpoint). Replace the URL with your server’s address or [try it offline](docs/index.mdx).

```ts
import { createClient } from "./generated/index.ts";

const client = createClient({ baseUrl: "https://pets.example.com" });
const reply = await client.pets.getPet({ path: { id: 42 } });

if (reply.match === "200" && reply.body.kind === "decoded") {
  console.log(reply.body.data.name);
}
```

HTTP errors also return a result. Check `reply.match` and `reply.body.kind` before reading the data.

The default Fetch client decodes responses without checking them against the schema. It needs no Zod dependency. Malformed JSON in a declared JSON response gives an `invalid` body in either mode. A missing required property in valid JSON only causes a schema error with Zod enabled. To enable [runtime validation](docs/cli.mdx#validate-a-model), install `zod@^4.6.7` in the app and regenerate with `--validation zod`.

## CLI and configuration

For [typed multipart responses](docs/responses.mdx#read-multipart-responses), also install `@remix-run/multipart-parser` in the client project.

For [structured YAML responses](docs/responses.mdx#read-yaml), install `yaml@^2.9.1` in the client project.

Keep `.sta-manifest.json` with the generated files so the writer can detect manual edits.

To reuse settings, export `defineConfig({ ... })` as the default in [`swagger-typescript-api.config.ts`](docs/cli.mdx#save-a-configuration) and run `npx sta generate`. Both `sta` and `swagger-typescript-api` accept the same options.

| Option | Behaviour |
| --- | --- |
| `-p`, `--path` | Read a local file or an HTTP(S) URL. Omit if the config supplies a source. |
| `-o`, `--output` | Write to this directory. Defaults to `./generated`. |
| `--validation` | Choose `none` (default) or `zod` for request and response validation. |
| `--no-client` | Generate standalone contracts without a Fetch runtime or validators. |
| `--enum-style` | Choose `const` (default), `enum`, `const-enum` or `union`. |
| `--references` | Choose `same-source` (default), `document`, or `allow-list`. |
| `--clean`, `--no-clean` | Remove obsolete, unchanged generated files or disable configured cleanup. |
| `--config` | Load a trusted TypeScript or JSON configuration file. |

## Guides

- [CLI and configuration](docs/cli.mdx) covers flags, naming, enum values, and model validation.
- [Library](docs/library.mdx) shows how to inspect diagnostics and write files with `generate` and `write`.
- [Type mappings](docs/types.mdx) explains why `int64` integers use `bigint` and how the client handles dates and files.
- [Sources and references](docs/references.mdx) covers protected specifications and external `$ref` targets.
- [Plugins](docs/plugins.mdx) shows how to filter operations, change names, and add files.
- [Requests](docs/requests.mdx) covers inputs, authentication, and uploads.
- [Responses](docs/responses.mdx) explains status matching, validation errors, and event streams.
- [Troubleshooting](docs/troubleshooting.mdx) helps diagnose generation and runtime failures.

## Development

The [architecture guide](docs/architecture.mdx) follows `getPet` through the [generator](src/index.ts), [schema compiler](src/compiler/index.ts), [emitter](src/emit/index.ts), and [Fetch runtime](src/runtime/fetch.ts).

Use [mise](https://mise.jdx.dev/) to install the versions in [mise.toml](mise.toml).

```sh
git submodule update --init vendor/json-schema-test-suite
mise install
bun install --frozen-lockfile
bun run lint
bun run typecheck
mise run models
mise run induction
mise run differential
mise run sensitivity
bun run test
bun run build
bun run knip
bun run test:pack
```

Run `bun run fix` to apply Ultracite fixes. See the [test guide](tests/README.md) for conformance, property tests and package checks. The [verification guide](verification/README.md) explains the proofs, their limits and the additional tools for checking mutations.

Run `bun run docs` to preview the [Docs7 guides](docs/) locally. Edit [docs.json](docs/docs.json) to change the navigation.

Run `bun run docs:build` to build the [short guides](pages/) for GitHub Pages. Use `bunx docusite preview` to check the site under `/swagger-typescript-api/`.

## License

[MIT](LICENSE)
