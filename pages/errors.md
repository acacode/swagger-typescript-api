# Handle errors

A missing pet, a broken response and a server you cannot reach need different fixes. An HTTP error such as 404 returns a reply. A network failure or timeout rejects the call.

## Try three responses offline

After the [Quickstart](./index.md), replace `demo.ts` with this example and run `node demo.ts`.

```ts
import { createClient } from "./generated/index.ts";

const client = createClient({
  baseUrl: "https://pets.example.com",
  fetch: async (input) => {
    const url = new Request(input).url;
    if (url.endsWith("/1")) return new Response(null, { status: 404 });
    if (url.endsWith("/2")) return Response.json({ id: 2 });
    throw new Error("Offline");
  },
});

async function findPet(id: number) {
  try {
    const reply = await client.pets.getPet({ path: { id } });
    if (reply.match === "404") return "Pet not found";
    if (reply.match === "200" && reply.body.kind === "decoded") {
      return reply.body.data.name;
    }
    if (reply.body.kind === "invalid") return "Invalid pet data";
    return `Unexpected response (HTTP ${reply.status})`;
  } catch (error) {
    return error instanceof Error ? error.message : "Request failed";
  }
}

for (const id of [1, 2, 3]) console.log(await findPet(id));
```

| Output | What happened | What your app can do |
| --- | --- | --- |
| Pet not found | The API returned the declared 404. | Show an empty state or offer another search. |
| Invalid pet data | The 200 response lacks `name`. | Inspect `reply.body.cause` and compare the JSON with the schema. |
| Offline | The request failed before a reply arrived. | Offer to retry the lookup. |

## Check an unexpected reply

Read `reply.status` for the actual HTTP code. Use `reply.match` to find the response declared in the specification. For example, a 401 from the sample API has `status === 401` and `match === null` because the sample declares no 401 response.

If `body.kind` is `untyped`, check the status and `reply.headers.get("content-type")` against the specification. An HTML sign-in page can arrive where you expected JSON. See [Troubleshooting](./troubleshooting.md).
