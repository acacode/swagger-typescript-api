# Regenerate files

When your API changes, regenerate the files. Keep your own code outside the output folder so you can update it independently.

## Save your settings

Create `swagger-typescript-api.config.ts` next to [pets.yaml](/pets.yaml). Replace the file name with your own when you're ready.

```ts
import { defineConfig } from "swagger-typescript-api";

export default defineConfig({
  source: { kind: "file", path: "./pets.yaml" },
  output: { directory: "./generated", clean: true },
});
```

Run this from your project folder whenever the specification changes.

```sh
npx sta generate
```

With `clean: true`, the generator removes obsolete files it created if you haven't edited them. Keep `.sta-manifest.json` in the output folder so it can track those files.

## Add a project command

Run these commands once from the folder containing `package.json`. The first saves a script and the second runs it with the locally installed generator.

```sh
npm pkg set scripts.api="sta generate"
npm run api
```

When the API changes, update `pets.yaml` and run `npm run api` again. Review the diff and run your project’s type check to find calls that need updating. For example, renaming `getPet` to `findPet` changes the method your app must call.

## Common changes

| Goal | Setting |
| --- | --- |
| Read a URL | Set `source` to `{ kind: "url", url: "https://example.com/openapi.json" }` |
| [Generate types only](./types.md) | Add `client: false` and set the output directory to `"./contracts"` |
| Use string literals instead of enums | Add `enumStyle: "union"` |

See [all options](https://github.com/acacode/swagger-typescript-api/blob/main/docs/cli.mdx#options) or [ask a question](https://github.com/acacode/swagger-typescript-api/discussions).
