# Connect your API

Start with the [Quickstart installation](./index.md). You need two addresses. The generator reads the **specification** once. Your app sends requests to the **API server** whenever you call a method.

## Find the specification

Ask your backend team for the Swagger 2.0 or OpenAPI 3.x JSON or YAML file. If you have a Swagger UI link, open the raw document it loads. Look for a top-level `swagger` or `openapi` field.

Choose one command and replace the example URL or file path.

```sh
npx sta generate -p https://api.example.com/openapi.json -o generated
```

```sh
npx sta generate -p ./openapi.yaml -o generated
```

## Find your method

In [pets.yaml](/pets.yaml), the first tag is `pets` and the operation ID is `getPet`. Together they give you `client.pets.getPet`. Type `client.` in your editor to see your groups, then select a group to see its methods.

| Route               | Generated call                                      |
| ------------------- | --------------------------------------------------- |
| `GET /pets/42`      | `client.pets.getPet({ path: { id: 42 } })`          |
| `GET /pets?limit=5` | `client.pets.listPets({ query: { limit: 5 } })`     |
| `POST /pets`        | `client.pets.createPet({ body: { name: "Tama" } })` |

Without a tag, look under the first path segment. Without an operation ID, look for a name based on the HTTP method and path. Hover over a method to see its route.

## Share one client

Create `api.ts` next to the generated folder. Use your server address, including any prefix such as `/v1`. Leave out the offline example's `fetch` so requests reach the server.

```ts
import { createClient } from "./generated/index.ts";

export const client = createClient({
  baseUrl: "https://api.example.com/v1",
});
```

In another file, import the client and call your method. With the sample routes this sends `GET https://api.example.com/v1/pets/42`.

```ts
import { client } from "./api.ts";

const reply = await client.pets.getPet({ path: { id: 42 } });
console.log(reply.status);
```

For a protected endpoint, [add credentials](./requests.md). When the backend changes, [regenerate the files](./config.md).
