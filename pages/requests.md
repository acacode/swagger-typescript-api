# Requests and authentication

Use the client generated from [pets.yaml](/pets.yaml) in the [Quickstart](./index.md). Save each example as `demo.ts` and run `node demo.ts`. Both examples work offline.

## Limit a list

Pass filters in `query`. The client builds the URL and encodes the values. The optional second argument sets a timeout for this call.

```ts
import { createClient } from "./generated/index.ts";

const client = createClient({
  baseUrl: "https://pets.example.com",
  fetch: async (input) => {
    console.log(new Request(input).url);
    return Response.json([{ id: 42, name: "Tama" }]);
  },
});

const reply = await client.pets.listPets(
  { query: { limit: 5 } },
  { signal: AbortSignal.timeout(5000) }
);

if (reply.match === "200" && reply.body.kind === "decoded") {
  for (const pet of reply.body.data) console.log(pet.name);
}
```

You should see `https://pets.example.com/pets?limit=5` followed by `Tama`. Call `listPets()` to omit the optional limit.

## Create a pet with a bearer token

Only `POST /pets` requires a token in the sample. The key `bearerAuth` in `authorize` matches the security scheme named by that operation. Pass a plain object in `body`. The client converts it to JSON.

```ts
import { createClient } from "./generated/index.ts";

const client = createClient({
  baseUrl: "https://pets.example.com",
  authorize: () => ({
    bearerAuth: { headers: { Authorization: "Bearer demo-token" } },
  }),
  fetch: async (input) => {
    const request = new Request(input);
    if (request.headers.get("Authorization") !== "Bearer demo-token") {
      return new Response(null, { status: 401 });
    }
    const pet = await request.json();
    return Response.json({ id: 43, ...pet }, { status: 201 });
  },
});

const reply = await client.pets.createPet({ body: { name: "Milo" } });
if (reply.match === "201" && reply.body.kind === "decoded") {
  console.log(reply.body.data.id, reply.body.data.name);
}
```

You should see `43 Milo`. Change the name in the call and run it again.

## Use a real token

Remove the mock `fetch`, set your [server address](./connect.md) and replace `authorize` with the following option. Supply your app's session reader as `getAccessToken` so each call can pick up a refreshed token.

```ts
authorize: async () => ({
  bearerAuth: {
    headers: { Authorization: `Bearer ${await getAccessToken()}` },
  },
}),
```

Use the scheme name from your own specification. Keep secrets out of source control. If the server rejects a token, [check the response status](./errors.md).
