# Optional validation

The default client trusts the server. For example, if a pet arrives without a `name`, the JSON still decodes and `pet.name` is `undefined`. Enable Zod if you want to catch that mismatch before using the data.

## Enable checks

Use [pets.yaml](/pets.yaml) from the [Quickstart](./index.md). Install Zod in the app that imports the client.

```sh
npm install zod@^4.6.7
npx sta generate -p pets.yaml -o generated --validation zod
```

## Try an incomplete response

Save this as `demo.ts` and run `node demo.ts`.

```ts
import { createClient } from "./generated/index.ts";

const client = createClient({
  baseUrl: "https://pets.example.com",
  fetch: async () => Response.json({ id: 42 }),
});

const reply = await client.pets.getPet({ path: { id: 42 } });
console.log(reply.body.kind);
```

With Zod you get `invalid`. Inspect `reply.body.cause` inside an `if (reply.body.kind === "invalid")` block to see which fields failed. An invalid request rejects the call before Fetch sends it.

## Save the plugin in your config

Use this in `swagger-typescript-api.config.ts` to keep checks enabled when you run `npx sta generate`.

```ts
import { defineConfig, zodValidation } from "swagger-typescript-api";

export default defineConfig({
  source: { kind: "file", path: "./pets.yaml" },
  plugins: [zodValidation()],
});
```

The plugin also exports schemas such as `PetSchema`. Use `PetSchema.safeParse(value)` to check data outside the client.

To switch back, remove the plugin and [regenerate](./config.md). To skip it once, run `npx sta generate --validation none`. Run the same example again and you should see `decoded`.
