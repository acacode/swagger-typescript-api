# Generate types only

Keep your existing HTTP client and use generated types for request parameters and response data.

## Generate

Save [pets.yaml](/pets.yaml) in your project or use your own specification.

```sh
npm install -D swagger-typescript-api
npx sta generate -p pets.yaml -o contracts --no-client
```

The types live in `contracts/index.ts`. Your app can use them without Zod.

The generator uses Zod internally. npm installs it with the generator.

## Use the types

The sample API expects a numeric ID and returns a pet with a name.

```ts
import type { GetPetInput, Pet } from "./contracts/index.ts";

const input: GetPetInput = { path: { id: 42 } };
const pet: Pet = { id: input.path.id, name: "Tama" };

console.log(pet.name);
```

Try changing `42` to `"42"`. TypeScript will flag the mistake in your editor.

To make requests with native Fetch, [generate a client](./index.md). You can also [enable runtime validation](./validation.md).
