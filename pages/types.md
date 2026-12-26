# Generate types only

Keep your existing HTTP client and use generated types for request parameters and response data.

## Generate

Save [pets.yaml](/pets.yaml) in your project or use your own specification.

```sh
npm install -D swagger-typescript-api
npx sta generate -p pets.yaml -o contracts --no-client
```

The types live in `contracts/index.ts`. Your app can use them without Zod.

The generator itself uses Zod during development. npm normally installs it automatically. You can ship the generated contracts without installing Zod in the consuming app.

## Use the types

The sample API expects a numeric ID and returns a pet with a name.

```ts
import type { GetPetInput, Pet } from "./contracts/index.ts";

const input: GetPetInput = { path: { id: 42 } };
const pet: Pet = { id: input.path.id, name: "Tama" };

console.log(pet.name);
```

Try changing `42` to `"42"`. TypeScript will flag the mistake in your editor.

Types help while you write code. To check data when it arrives, [generate a client](./index.md).
