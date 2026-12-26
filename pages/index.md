# Generate your first API client

Give swagger-typescript-api a Swagger or OpenAPI file and it writes TypeScript methods for your endpoints. You get autocomplete for inputs and a check that the response matches your API.

Already have an HTTP client? [Generate types only](./types.md). Have a specification ready? [Connect your API](./connect.md).

## 1. Start a project

This walkthrough uses Node.js 26 to run TypeScript directly. If your project already uses ES modules, skip to step 2.

```sh
mkdir pets-demo
cd pets-demo
npm init -y
npm pkg set type=module
```

## 2. Install the generator and client dependency

```sh
npm install -D swagger-typescript-api
npm install zod@^4.6.7
```

The generator runs during development. It uses Zod, which npm normally installs as a peer dependency. The generated client also imports `zod/mini` to check requests and responses, so keep Zod in your app's production dependencies.

## 3. Generate the files

Save [pets.yaml](/pets.yaml) next to `package.json`. It describes how to list pets, look one up by ID and create a pet.

```sh
npx sta generate -p pets.yaml -o generated
```

`-p` selects the specification and `-o` selects the output folder. Open `generated/pets.ts` to see the methods. Import them through `generated/index.ts` so your code stays separate from generated files.

## 4. Make a request offline

Save this as `demo.ts` next to `pets.yaml`. The custom `fetch` returns a sample pet so you can run the example without a server.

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

```sh
node demo.ts
```

You should see `Tama`. The client filled in `{id}` in `GET /pets/{id}`, matched the declared `200` response and checked that the pet has a numeric ID and a name.

## 5. Try a change

Remove `name` from the sample response and log `reply.body.kind` before the `if`. You should see `invalid`. The server returned HTTP 200, but the data is incomplete.

Next, [send a JSON body with a token](./requests.md), [handle a missing pet](./errors.md) or [switch to your own server](./connect.md).

Upgrading from v13? [Check what changed](https://github.com/acacode/swagger-typescript-api/blob/main/docs/migration.mdx) before replacing your client.
