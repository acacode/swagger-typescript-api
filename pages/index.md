# Generate your first API client

Turn a Swagger or OpenAPI file into TypeScript methods you can call from your app. Already have an HTTP client? [Generate types only](./types.md).

## Install

For this example, use Node.js 26 in a project with `"type": "module"` in `package.json`.

```sh
npm install -D swagger-typescript-api
npm install zod@^4.6.7
```

## Generate

Save [pets.yaml](/pets.yaml) in your project. It describes one request, `GET /pets/{id}`.

```sh
npx sta generate -p pets.yaml -o generated
```

## Try it without a server

Save this as `demo.ts` next to `pets.yaml`. The sample response lets you try the client offline.

```ts
import { createClient } from "./generated/index.ts";

const client = createClient({
  baseUrl: "https://pets.example.com",
  fetch: async () => Response.json({ id: 42, name: "Tama" }),
});

const reply = await client.pets.getPet({ path: { id: 42 } });

if (reply.match === "200" && reply.body.kind === "decoded") {
  console.log(reply.body.data.name);
}
```

Run `node demo.ts`. You should see `Tama`.

## Use your own API

Replace `pets.yaml` with your JSON or YAML file and run the generator again. Set `baseUrl` to your API address and remove the `fetch` line.

Use autocomplete after `client.` to find your methods. In the sample, the tag `pets` and operation ID `getPet` give you `client.pets.getPet`.

Upgrading from v13? [Check what changed](https://github.com/acacode/swagger-typescript-api/blob/main/docs/migration.mdx) before replacing your client.
