import * as Sta from "../src/index.ts";
import type { JsonValue } from "../src/ir.ts";

export const doc = (value: JsonValue): Sta.Source => ({
  kind: "document",
  value,
});

export const schemaVersions = ["3.1.2", "3.2.1"] as const;

export function success(result: Sta.Generation): Sta.Success {
  if (!result.ok) {
    throw new Error(JSON.stringify(result.diagnostics));
  }

  return result;
}

export function contents(result: Sta.Success, path = "index.ts") {
  const file = result.files.find((f) => f.path === path);

  if (!file) {
    throw new Error(`Missing ${path}`);
  }

  return file.content;
}

const petRef = { $ref: "#/components/schemas/Pet" };
const json = (schema: JsonValue) => ({ "application/json": { schema } });

export const petApi = {
  openapi: "3.1.0",
  info: { title: "Pets", version: "1" },
  components: {
    schemas: {
      Pet: {
        type: "object",
        required: ["id", "name", "secret"],
        properties: {
          id: { type: "integer", readOnly: true },
          name: { type: "string" },
          secret: { type: "string", writeOnly: true },
          friend: petRef,
        },
      },
      Status: { type: "string", enum: ["ok", "problem"] },
    },
  },
  paths: {
    "/pets/{id}": {
      put: {
        tags: ["pets"],
        operationId: "updatePet",
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "integer" },
          },
          { name: "notify", in: "query", schema: { type: "boolean" } },
        ],
        requestBody: { content: json(petRef) },
        responses: {
          "200": { description: "Updated", content: json(petRef) },
          "404": { description: "Missing", content: json({ type: "string" }) },
          "5XX": { description: "Unavailable" },
        },
      },
    },
    "/pets": {
      get: {
        operationId: "listPets",
        responses: {
          "200": {
            description: "All",
            content: json({ type: "array", items: petRef }),
          },
        },
      },
    },
    "/import": {
      post: {
        operationId: "importPets",
        requestBody: {
          content: {
            ...json({ type: ["string", "null"] }),
            "text/plain": { schema: { type: "string" } },
          },
        },
        responses: { "204": { description: "Done" } },
      },
    },
  },
};

export const fetchModes = ["default", "zod"] as const;

export type FetchMode = (typeof fetchModes)[number];

// Leave validation unset to exercise the default a caller actually gets.
export async function generateForMode(
  source: Sta.Source,
  mode: FetchMode | "standalone"
) {
  return success(
    await Sta.generate({
      source,
      ...(mode === "zod" && { validation: mode }),
      ...(mode === "standalone" && { client: false }),
    })
  );
}

// Schema and conformance fixtures exercise the validation plugin. Use
// generateForMode or Sta.generate directly to exercise the default Fetch client.
export async function pets(options: Partial<Sta.GenerateOptions> = {}) {
  return success(
    await Sta.generate({
      source: doc(petApi),
      ...options,
      plugins: [...(options.plugins ?? []), Sta.zodValidation()],
    })
  );
}
