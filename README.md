# Swagger TypeScript API

- Support for OpenAPI 3.0, 2.0, JSON and YAML
- Generate the API Client for Fetch or Axios from an OpenAPI Specification

Any questions you can ask here: <https://github.com/acacode/swagger-typescript-api/discussions>

If Swagger TypeScript API saves you time, you can support Sergey Volkov (@js2me) on Boosty with a [one-time donation](https://boosty.to/js2me/donate) or a [Supporter subscription for 200 RUB per month](https://boosty.to/js2me/purchase/4229066?ssource=DIRECT&share=subscription_link).

## Examples

All examples you can find here: <https://github.com/acacode/swagger-typescript-api/tree/main/tests>

## Usage

The generator requires Node.js 22.19 or later in the 22.x series, 24.x, or 26 and later.

You can use this package in two ways:

### CLI

```bash
npx swagger-typescript-api generate --path ./swagger.json
```

Or install locally in your project:

```bash
npm install --save-dev swagger-typescript-api
npx swagger-typescript-api generate --path ./swagger.json
```

### Library

```bash
npm install --save-dev swagger-typescript-api
```

```typescript
import * as path from "node:path";
import * as process from "node:process";
import { generateApi } from "swagger-typescript-api";

await generateApi({ input: path.resolve(process.cwd(), "./swagger.json") });
```

For more detailed configuration options, please consult the documentation.

### Customizing primitive formats

The default mapping generates `Blob` for strings with `format: byte`. If your API uses `byte` for base64-encoded JSON strings, override it with `primitiveTypeConstructs`:

```typescript
await generateApi({
  input: "./swagger.json",
  primitiveTypeConstructs: () => ({
    string: {
      byte: "string",
    },
  }),
});
```

Use `format: binary` for raw binary payloads. The override applies to every `byte`-formatted string in the generated client.

## Mass media

- [5 Lessons learned about swagger-typescript-api](https://christo8989.medium.com/5-lessons-learned-about-swagger-typescript-api-511240b34c1)
- [Why Swagger schemes are needed in frontend development ?](https://dev.to/js2me/why-swagger-schemes-are-needed-in-frontend-development-2cb4)
- [Migration en douceur vers TypeScript (French)](https://www.premieroctet.com/blog/migration-typescript/)
- [swagger-typescript-api usage (Japanese)](https://zenn.dev/watahaya/articles/2f4a716c47903b)
- [Working with REST APIs using swagger-typescript-api (Russian)](https://habr.com/ru/articles/799853/)
- [Using custom templates and configs for swagger-typescript-api (Russian)](https://habr.com/ru/articles/802097/)

## License

Licensed under the [MIT License](https://github.com/acacode/swagger-typescript-api/blob/main/LICENSE).
