import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import * as z from "zod";

import type { generate } from "../../src/index.ts";
import type { Result, Route } from "./surface.ts";
import { surface } from "./surface.ts";

const parameter = z
  .object({
    in: z.unknown(),
    name: z.unknown(),
    required: z.unknown(),
    style: z.unknown(),
    explode: z.unknown(),
    collectionFormat: z.unknown(),
    allowReserved: z.unknown(),
  })
  .partial();

const legacyRoutes = z.array(
  z.object({
    namespace: z.string().nullish(),
    routeName: z.object({ usage: z.string() }),
    raw: z.object({
      method: z.string(),
      route: z.string(),
      parameters: z.array(parameter).nullish(),
    }),
  })
);

const output = z.object({
  configuration: z.object({
    routes: z.object({
      outOfModule: legacyRoutes.nullish(),
      combined: z.array(z.object({ routes: legacyRoutes })).nullish(),
    }),
  }),
  files: z.array(z.object({ fileName: z.string(), fileContent: z.string() })),
});

type Legacy = (options: {
  input: string;
  output: string;
  generateClient: true;
  silent: true;
}) => Promise<z.infer<typeof output>>;

type Run = (input: string) => Promise<Result>;

function legacy(generateApi: Legacy, directory: string): Run {
  return async (input) => {
    const result = output.parse(
      await generateApi({
        input,
        output: directory,
        generateClient: true,
        silent: true,
      })
    );

    const { outOfModule, combined } = result.configuration.routes;

    const routes = [
      ...(outOfModule ?? []),
      ...(combined ?? []).flatMap((group) => group.routes),
    ].map(({ raw, namespace, routeName }) => ({
      key: `${raw.method.toUpperCase()} ${raw.route}`,
      group: namespace ?? "Api",
      name: routeName.usage,
      parameters: raw.parameters ?? [],
    }));

    return await surface(
      result.files.map(({ fileName, fileContent }) => ({
        path: `${fileName}.ts`,
        content: fileContent,
      })),
      routes,
      true
    );
  };
}

export function current(build: typeof generate, validation?: "zod"): Run {
  return async (input) => {
    const routes: Route[] = [];

    const result = await build({
      source: { kind: "file", path: input },
      ...(validation && { validation }),
      plugins: [
        {
          name: "api-report",
          emitExtra(program) {
            for (const op of program.operations) {
              routes.push({
                key: `${op.wireMethod} ${op.path}`,
                group: op.groupName,
                name: op.methodName,
                parameters: op.parameters.map(
                  ({ in: location, name, required, serialization }) => ({
                    in: location,
                    name,
                    required,
                    ...serialization,
                  })
                ),
              });
            }

            return [];
          },
        },
      ],
    });

    if (!result.ok) {
      const errors = result.diagnostics.filter(
        (entry) => entry.severity === "error"
      );

      return {
        code: errors[0]?.code ?? "ERROR",
        detail: errors
          .map(
            (entry) =>
              `${entry.code} ${entry.source?.pointer ?? ""} ${entry.message}`
          )
          .join("\n"),
      };
    }

    return await surface(result.files, routes, false);
  };
}

export async function generator(root: string, directory: string) {
  const modern = resolve(root, "dist/src/index.js");
  const path = existsSync(modern) ? modern : resolve(root, "dist/index.mjs");
  const api: unknown = await import(pathToFileURL(path).href);

  const callable = z.function();

  const module = z
    .object({
      generate: z
        .custom<typeof generate>((fn) => callable.validate(fn))
        .optional(),
      generateApi: z.custom<Legacy>((fn) => callable.validate(fn)).optional(),
    })
    .parse(api);

  if (module.generate) {
    return current(module.generate);
  }

  if (module.generateApi) {
    return legacy(module.generateApi, directory);
  }

  throw new Error(`No generator found in ${path}`);
}

// One legacy fixture references two files on the moving main branch. Serve
// them from the same checkout as the input for every generator.
export function fixtureFetch(): typeof globalThis.fetch {
  const prefix =
    "https://raw.githubusercontent.com/acacode/swagger-typescript-api/refs/heads/main/tests/spec/";

  const files = new Map(
    ["defaultResponse", "object-types"].map((name) => [
      `${prefix}${name}/schema.json`,
      resolve("tests/spec", name, "schema.json"),
    ])
  );

  return async (input) => {
    const { url } = new Request(input);
    const path = files.get(url);

    if (path === undefined) {
      throw new Error(`Unexpected remote fixture ${url}`);
    }

    return new Response(await readFile(path, "utf-8"), {
      headers: { "Content-Type": "application/json" },
    });
  };
}
