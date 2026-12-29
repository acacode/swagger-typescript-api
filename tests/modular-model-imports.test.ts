import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as ts from "typescript";
import { describe, expect, test } from "vitest";
import { generateApi } from "../src/index.js";
import { prepareGeneratedOutputForTypecheck } from "./typecheck-generated-output.js";

const model = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string" } },
};

const importedModuleNames = [
  "HttpClient",
  "RequestParams",
  "ContentType",
  "HttpResponse",
  "AxiosRequestConfig",
  "AxiosResponse",
];

function operation(name: string) {
  const schema = { $ref: `#/components/schemas/${name}` };
  return {
    post: {
      operationId: `save${name}`,
      requestBody: {
        required: true,
        content: { "application/json": { schema } },
      },
      responses: {
        "200": {
          description: "Saved",
          content: { "application/json": { schema } },
        },
      },
    },
  };
}

describe("modular model imports", () => {
  test.each([
    {
      httpClientType: "fetch",
      typeOnlyImports: false,
      singleHttpClient: false,
    },
    { httpClientType: "fetch", typeOnlyImports: true, singleHttpClient: true },
    { httpClientType: "axios", typeOnlyImports: false, singleHttpClient: true },
    { httpClientType: "axios", typeOnlyImports: true, singleHttpClient: false },
  ] as const)(
    "preserves model and module exports with $httpClientType, typeOnlyImports=$typeOnlyImports, singleHttpClient=$singleHttpClient",
    async (options) => {
      const output = await fs.mkdtemp(
        path.join(os.tmpdir(), "sta-modular-model-imports-"),
      );
      try {
        await fs.symlink(
          path.resolve("node_modules"),
          path.join(output, "node_modules"),
          "dir",
        );
        const { files } = await generateApi({
          ...options,
          output,
          modular: true,
          generateRouteTypes: true,
          unwrapResponseData: true,
          silent: true,
          spec: {
            openapi: "3.0.3",
            info: { title: "Model and module names", version: "1.0.0" },
            paths: {
              ...Object.fromEntries(
                importedModuleNames.map((name) => [
                  `/${name}`,
                  operation("Pet"),
                ]),
              ),
              "/pet": operation("Pet"),
              "/pet/api": operation("PetApi"),
              "/pet/api-api": operation("PetApiApi"),
              "/user": operation("User"),
              "/store": operation("Pet"),
              "/HttpClient/api": operation("HttpClientApi"),
            },
            components: {
              schemas: {
                Pet: model,
                PetApi: model,
                PetApiApi: model,
                User: model,
                HttpClientApi: model,
              },
            },
          },
        });
        for (const file of files) {
          await fs.writeFile(
            path.join(output, `${file.fileName}${file.fileExtension}`),
            prepareGeneratedOutputForTypecheck(file.fileContent),
          );
        }
        const store = await fs.readFile(path.join(output, "Store.ts"), "utf8");
        expect(store).toContain("export class Store<");
        const consumer = path.join(output, "consumer.ts");
        await fs.writeFile(
          consumer,
          `
          import type { Pet as PetModel, User as UserModel } from "./data-contracts";
          import { Pet } from "./Pet";
          import { User } from "./User";
          import type { Pet as PetRoutes } from "./PetRoute";
          import type { User as UserRoutes } from "./UserRoute";
          import { HttpClient } from "./http-client";
          ${importedModuleNames
            .map(
              (name) => `import { ${name} as ${name}Module } from "./${name}";`,
            )
            .join("\n")}

          const pet = new Pet(${options.singleHttpClient ? "new HttpClient()" : ""});
          const user = new User(${options.singleHttpClient ? "new HttpClient()" : ""});
          const petBody: PetRoutes.SavePet.RequestBody = { id: "pet" };
          const userBody: UserRoutes.SaveUser.RequestBody = { id: "user" };
          const petResponse: Promise<PetModel> = pet.savePet(petBody);
          const userResponse: Promise<UserModel> = user.saveUser(userBody);
          const petRouteResponse: Promise<PetRoutes.SavePet.ResponseBody> = petResponse;
          const userRouteResponse: Promise<UserRoutes.SaveUser.ResponseBody> = userResponse;
          pet.savePetApi({ id: "fallback" });
          pet.savePetApiApi({ id: "second fallback" });
          ${importedModuleNames
            .map(
              (name) => `
                const ${name}Response: Promise<PetModel> = new ${name}Module(${options.singleHttpClient ? "new HttpClient()" : ""}).savePet({ id: "import collision" });
              `,
            )
            .join("\n")}
        `,
        );
        const program = ts.createProgram([consumer], {
          target: ts.ScriptTarget.ES2020,
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          noEmit: true,
          strict: true,
          skipLibCheck: true,
          types: [],
          verbatimModuleSyntax: options.typeOnlyImports,
        });
        const diagnostics = ts
          .getPreEmitDiagnostics(program)
          .map((diagnostic) =>
            ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
          );
        expect(diagnostics).toEqual([]);
      } finally {
        await fs.rm(output, { recursive: true, force: true });
      }
    },
  );
});
