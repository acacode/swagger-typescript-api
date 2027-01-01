import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { assert, describe, expect, it } from "vitest";
import * as z from "zod";

import * as Sta from "../../src/index.ts";
import { writeClient } from "../consumer.ts";
import {
  invalidDocuments,
  pathRepairs,
  regressionDocuments,
} from "../corpus.ts";
import { checkProject } from "../diagnostics.ts";
import { schemaDocument } from "../schema.ts";
import {
  doc,
  fetchModes,
  generateForMode,
  petApi,
  pets,
  success,
} from "../support.ts";
import { temporaryClientDirectory, temporaryDirectory } from "../temporary.ts";
import { execute, runExample } from "./process.ts";

const compilerOptions = {
  target: "ES2022",
  module: "NodeNext",
  verbatimModuleSyntax: true,
  erasableSyntaxOnly: true,
  rewriteRelativeImportExtensions: true,
  allowUnreachableCode: false,
  allowUnusedLabels: false,
  exactOptionalPropertyTypes: true,
  noFallthroughCasesInSwitch: true,
  noImplicitOverride: true,
  noImplicitReturns: true,
  noPropertyAccessFromIndexSignature: true,
  noUncheckedIndexedAccess: true,
  noEmit: true,
};

async function check(
  cwd: string,
  overrides: Record<string, boolean | string | string[]> = {},
  negative?: string
) {
  await writeFile(join(cwd, "package.json"), '{"type":"module"}');
  await writeFile(
    join(cwd, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { ...compilerOptions, ...overrides } })
  );

  const tsc = resolve("node_modules/typescript/bin/tsc");

  const { stdout } = await execute(process.execPath, [
    tsc,
    "--pretty",
    "false",
    "-p",
    cwd,
  ]);

  expect(stdout).toBe("");

  if (negative !== undefined) {
    await checkProject(cwd, negative);
  }
}

const types = [
  'import type { UpdatePetInput, UpdatePetResult, Pet, ImportPetsInput } from "./index.ts";',
  'import { Status } from "./index.ts";',
  "declare const payload: Pet;",
  'const state: Status = "ok";',
  'const problem: "problem" = Status.Problem;',
  "const secret: undefined = payload.secret;",
  'const input: UpdatePetInput = {path:{id:1},body:{name:"A",secret:"s"}};',
  "const optional: UpdatePetInput = {path:{id:1}};",
  'const nullable: ImportPetsInput = {body:null,contentType:"application/json"};',
  "declare const result: UpdatePetResult;",
  'if(result.match==="200" && result.body.kind==="decoded"){',
  "  const status: 200 = result.status;",
  "  const data: Pet = result.body.data;",
  "}",
  'if(result.match==="404" && result.body.kind==="decoded"){',
  "  const message: string = result.body.data;",
  "}",
];

const invalidTypes = [
  'const /*TS2322*/unknownStatus/*end*/: Status = "unknown";',
  // Read-only fields must be rejected in literals and variables alike.
  'const bad: UpdatePetInput = {path:{id:1},body:{/*TS2322*/id/*end*/:0,name:"A",secret:"s"}};',
  'const saved = {id:0,name:"A",secret:"s"};',
  "const reused: UpdatePetInput = {path:{id:1},/*TS2322*/body/*end*/:saved};",
  "const /*TS2322*/invalid/*end*/: ImportPetsInput = {body:null};",
];

const methods = [
  'import { createClient } from "./index.ts";',
  "const client = createClient();",
  "const reply: Promise<UpdatePetResult> = client.pets.updatePet(input);",
  "client.pets.listPets();",
  "client.import.importPets();",
];

const invalidMethods = [
  "client.pets./*TS2554*/updatePet/*end*/();",
  'client.pets.updatePet({path:{/*TS2322*/id/*end*/:"1"}});',
];

async function corpusSource(path: string) {
  const file = join("tests", path);
  let source: Sta.Source = { kind: "file", path: file };
  const repairs = pathRepairs.get(path);

  if (!repairs) {
    return source;
  }

  const baseUri = pathToFileURL(file).href;

  const value = z
    .looseObject({ paths: z.record(z.string(), z.looseObject({})) })
    .parse(JSON.parse(await readFile(file, "utf-8")));

  for (const { route, method, message, correction } of repairs) {
    const result = await Sta.generate({ source });
    const pointer = `/paths/${route.replaceAll("/", "~1")}/${method}`;
    expect(result.ok).toBeFalsy();
    expect(
      result.diagnostics.filter((issue) => issue.severity === "error")
    ).toStrictEqual([
      {
        code: "INPUT_PARAMETER",
        severity: "error",
        message,
        source: { uri: baseUri, pointer },
      },
    ]);

    const { [route]: item, ...others } = value.paths;
    assert.isDefined(item);
    const target = "rename" in correction ? correction.rename : route;
    expect(others[target]).toBeUndefined();

    if ("parameters" in correction) {
      item["parameters"] = correction.parameters.map((name) => ({
        in: "path",
        name,
        required: true,
        type: "string",
      }));
    }

    value.paths = { ...others, [target]: item };
    source = { kind: "document", baseUri, value };
  }

  return source;
}

describe("Generated TypeScript", () => {
  it.each(fetchModes)(
    "emits callable declarations for exported dictionary methods (%s)",
    async (mode) => {
      const schema = {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
        additionalProperties: { type: "integer" },
      };

      const source = doc({
        openapi: "3.1.2",
        paths: {
          "/items": {
            post: {
              operationId: "save",
              requestBody: { content: { "application/json": { schema } } },
              responses: { 204: { description: "Saved" } },
            },
          },
        },
      });

      const cwd = await writeClient(await generateForMode(source, mode));

      await writeFile(
        join(cwd, "consumer.ts"),
        `
        import { createClient } from "./index.ts";
        export const items = createClient().items;
        export const save = items.save;
        `
      );

      await check(cwd, {
        noEmit: false,
        declaration: true,
        emitDeclarationOnly: true,
        outDir: "types",
      });

      await expect(
        check(
          join(cwd, "types"),
          {},
          `
        import { items, save } from "./consumer.ts";
        import type { SaveInput } from "./index.ts";
        declare const input: SaveInput;
        const request: Parameters<typeof save>[0] = input;
        items.save();
        save(request);
        save({ body: { name: "stock", count: 3 } });
        save({ /*TS2322*/body/*end*/: { name: "stock", count: 1.5 } });
        items.save({ body: { name: "stock", /*TS2322*/count/*end*/: "bad" } });
        `
        )
      ).resolves.toBeUndefined();
    }
  );

  it("emits declarations for exported copies of closed objects", async () => {
    const source = schemaDocument("3.1.0", {
      Item: {
        type: "object",
        additionalProperties: false,
        properties: { id: { type: "integer" }, toString: { type: "string" } },
      },
    });

    const cwd = await writeClient(
      success(await Sta.generate({ source, client: false }))
    );

    await writeFile(
      join(cwd, "consumer.ts"),
      `
      import type { Item } from "./index.ts";
      export const copy = (item: Item) => ({ ...item });
      export function clone(item: Item) { return { ...item }; }
      `
    );
    await check(cwd, {
      noEmit: false,
      declaration: true,
      emitDeclarationOnly: true,
    });

    const declarations = await readFile(join(cwd, "consumer.d.ts"), "utf-8");
    expect(declarations).toContain("[Symbol.iterator]");
  });

  it.each([true, false])(
    "compiles standalone dictionaries without DOM types (exactOptionalPropertyTypes=%s)",
    async (exact) => {
      const source = doc({
        openapi: "3.1.0",
        paths: {},
        components: {
          schemas: {
            Bag: {
              type: "object",
              properties: { label: { type: "string" } },
              additionalProperties: { type: "integer" },
            },
          },
        },
      });

      const result = success(await Sta.generate({ source, client: false }));
      expect(result.files.map((file) => file.path)).toStrictEqual(["index.ts"]);

      const cwd = await temporaryDirectory();
      await Sta.write(result, { directory: cwd });
      await writeFile(
        join(cwd, "consumer.ts"),
        `
      import type { Bag } from "./index.ts";
      const named: Bag = {label: "stock", count: 2};
      const unnamed: Bag = {count: 2};
    `
      );
      await check(
        cwd,
        { lib: ["ES2022"], types: [], exactOptionalPropertyTypes: exact },
        `import type { Bag } from "./index.ts";
         const wrongLabel: Bag = {/*TS2322*/label/*end*/: 3};
         const missingValue: Bag = {/*TS2322*/count/*end*/: undefined};`
      );
    }
  );

  it("sends a required tenant header and exploded query fields (#315, #464)", async () => {
    const parameters = [
      {
        name: "X-Tenant-ID",
        in: "header",
        required: true,
        schema: { type: "string" },
      },
      {
        name: "pageParams",
        in: "query",
        explode: true,
        schema: {
          type: "object",
          properties: {
            limit: { type: "integer" },
            cursor: { type: "string" },
            returnCount: { type: "boolean" },
          },
        },
      },
    ];

    const source = doc({
      ...petApi,
      paths: { "/pets": { get: { ...petApi.paths["/pets"].get, parameters } } },
    });

    const cwd = await temporaryClientDirectory();
    await Sta.write(await pets({ source }), { directory: cwd });

    const { stdout } = await runExample(
      cwd,
      `
      import { createClient, type ListPetsInput } from "./index.ts";
      const client = createClient({
        baseUrl: "https://example.test",
        fetch: async (input, init) => {
          const request = new Request(input, init);
          const query = [...new URL(request.url).searchParams];
          console.log(JSON.stringify({ tenant: request.headers.get("X-Tenant-ID"), query }));
          return Response.json([]);
        }
      });
      const input: ListPetsInput = {
        headers: { "X-Tenant-ID": "tenant1" },
        query: { pageParams: { limit: 10, cursor: "a+b=", returnCount: false } }
      };
      input.headers["X-Tenant-ID"] satisfies string;
      await client.pets.listPets(input);
    `
    );

    expect(JSON.parse(stdout)).toStrictEqual({
      tenant: "tenant1",
      query: [
        ["limit", "10"],
        ["cursor", "a+b="],
        ["returnCount", "false"],
      ],
    });
    await check(cwd);
  });

  it("narrows request bodies by media type and responses by status (#314, #318)", async () => {
    const cat = { schema: { $ref: "#/components/schemas/Cat" } };
    const dog = { schema: { $ref: "#/components/schemas/Dog" } };

    const source = doc({
      ...petApi,
      components: {
        schemas: {
          Cat: {
            type: "object",
            required: ["lives"],
            properties: { lives: { type: "integer" } },
          },
          Dog: {
            type: "object",
            required: ["breed"],
            properties: { breed: { type: "string" } },
          },
        },
      },
      paths: {
        "/pets": {
          post: {
            operationId: "addPet",
            requestBody: {
              content: {
                "application/json": cat,
                "application/foo.bar+json": dog,
              },
            },
            responses: {
              "200": {
                description: "Found",
                content: { "application/json": cat },
              },
              "201": {
                description: "Created",
                content: { "application/json": dog },
              },
              "400": {
                description: "Invalid",
                content: { "application/json": { schema: { type: "string" } } },
              },
            },
          },
        },
      },
    });

    const cwd = await temporaryClientDirectory();
    await Sta.write(await pets({ source }), { directory: cwd });

    const { stdout } = await runExample(
      cwd,
      `
      import { createClient, type AddPetInput, type Cat, type Dog } from "./index.ts";
      const client = createClient({
        baseUrl: "https://example.test",
        fetch: async (input, init) => {
          const request = new Request(input, init);
          switch (request.headers.get("content-type")) {
            case "application/json": return Response.json(await request.json());
            case "application/foo.bar+json": return Response.json(await request.json(), { status: 201 });
            default: return Response.json("missing", { status: 400 });
          }
        }
      });
      async function add(input: AddPetInput) {
        if (input.contentType === "application/json") input.body satisfies Cat;
        if (input.contentType === "application/foo.bar+json") input.body satisfies Dog;
        const result = await client.pets.addPet(input);
        if (result.body.kind !== "decoded") throw new Error("Expected decoded body");
        switch (result.match) {
          case "200": return result.body.data.lives;
          case "201": return result.body.data.breed;
          case "400": return result.body.data.toUpperCase();
          default: throw new Error("Unexpected status");
        }
      }
      console.log(JSON.stringify([
        await add({ contentType: "application/json", body: { lives: 9 } }),
        await add({ contentType: "application/foo.bar+json", body: { breed: "Akita" } }),
        await add({})
      ]));
    `
    );

    expect(JSON.parse(stdout)).toStrictEqual([9, "Akita", "MISSING"]);
    await check(cwd);
  });

  it(
    "strict consumers type-check with and without a client in NodeNext and Bundler modes",
    { timeout: 60_000 },
    async () => {
      const projects = [
        { client: true, cwd: await temporaryClientDirectory() },
        { client: false, cwd: await temporaryDirectory() },
      ];

      for (const { client, cwd } of projects) {
        const result = await pets({ client });

        for (const file of result.files) {
          expect(file.path).toMatch(/\.ts$/u);
          expect(file.path).not.toMatch(/\.d\.ts$/u);
          expect(file.content).not.toContain("@ts-nocheck");
        }

        await Sta.write(result, { directory: cwd });
        const valid = [...types, ...(client ? methods : [])].join("\n");

        const rejected = client
          ? invalidMethods
          : ['import { /*TS2305*/createClient/*end*/ } from "./index.ts";'];

        const negative = [valid, ...invalidTypes, ...rejected].join("\n");
        await writeFile(join(cwd, "consumer.ts"), valid);
        await check(cwd, {}, negative);
        await check(
          cwd,
          { module: "ESNext", moduleResolution: "Bundler" },
          negative
        );
      }
    }
  );

  it.each([...invalidDocuments])(
    "reports the expected diagnostic for %s",
    async (path, code) => {
      const result = await Sta.generate({
        source: { kind: "file", path: join("tests", path) },
      });

      expect(result).toMatchObject({ ok: false });
      expect(result.diagnostics.find((d) => d.severity === "error")?.code).toBe(
        code
      );
    }
  );

  const documents = regressionDocuments.filter(
    (path) => !invalidDocuments.has(path)
  );

  it(
    "generated clients for the regression corpus compile with unused checks",
    { timeout: 90_000 },
    async () => {
      const cwd = await temporaryClientDirectory();
      expect(
        documents.some((path) => path.startsWith("fixtures/schemas/"))
      ).toBeTruthy();
      expect(documents).toContain("spec/enumNamesAsValues/inline-schema.json");

      for (const [index, path] of documents.entries()) {
        const source = await corpusSource(path);
        const directory = join(cwd, `client-${index}`);
        await Sta.write(success(await Sta.generate({ source })), { directory });
        await writeFile(
          join(cwd, `consumer-${index}.ts`),
          `import {createClient} from "./client-${index}/index.ts"; createClient();`
        );

        if (path.startsWith("fixtures/")) {
          await Sta.write(
            success(await Sta.generate({ source, client: false })),
            {
              directory: join(cwd, `contracts-${index}`),
            }
          );
        }
      }

      await check(cwd, { noUnusedLocals: true, noUnusedParameters: true });
    }
  );

  it("keeps only the tuple helpers used by matching union arms", async () => {
    const allOf = [0, 1, 2].map((start) => ({
      anyOf: Array.from({ length: 41 }, (_, index) => ({
        type: "object",
        required: ["kind"],
        properties: {
          kind: { const: start + index },
          ...(start === 0 && {
            rows: {
              type: "array",
              minItems: 2,
              items: {
                type: "object",
                required: ["id"],
                properties: { id: { const: index } },
              },
            },
          }),
        },
      })),
    }));

    const source = schemaDocument("3.1.2", { Batch: { allOf } });

    const cwd = await writeClient(await pets({ source, client: false }));

    await expect(
      check(
        cwd,
        { strict: true, noUnusedLocals: true },
        `import type { Batch } from "./index.ts";
         export const valid: Batch = { kind: 2, rows: [{ id: 2 }, { id: 2 }] };
         export const invalid: Batch = { /*TS2322*/kind/*end*/: 0 };`
      )
    ).resolves.toBeUndefined();
  });

  it("imports only mapped scalars referenced by final models and operations", async () => {
    const schemas = {
      Id: { type: "string", format: "Id" },
      Empty: {
        allOf: [
          { type: "array", items: { type: "string", format: "Unused" } },
          { type: "array", maxItems: 0 },
        ],
      },
    };

    const mail = {
      schema: { type: "array", items: { type: "string" } },
      itemEncoding: {
        contentType: "text/html",
        headers: {
          "Content-ID": { schema: { type: "string", format: "Header" } },
        },
      },
    };

    const get = {
      operationId: "read",
      parameters: [
        {
          name: "filter",
          in: "query",
          required: true,
          schema: { type: "string", format: "Filter" },
        },
      ],
      responses: {
        200: { description: "Mail", content: { "multipart/mixed": mail } },
      },
    };

    const source = doc({
      openapi: "3.2.1",
      components: { schemas },
      paths: { "/mail": { get } },
    });

    const result = await pets({
      source,
      plugins: [
        {
          name: "ids",
          mapScalar: ({ format }) =>
            format === undefined
              ? undefined
              : { name: format, from: "./ids.ts" },
        },
      ],
    });

    const cwd = await writeClient(result);
    await writeFile(
      join(cwd, "ids.ts"),
      `
      export type Id = "id";
      export type Filter = "filter";
      export type Unused = string;
      export type Header = string;
    `
    );
    await writeFile(
      join(cwd, "consumer.ts"),
      `
      import type { Id, Empty, ReadInput } from "./index.ts";
      declare const id: Id, input: ReadInput, empty: Empty;
      export const values: ["id", "filter", []] = [id, input.query.filter, empty];
    `
    );
    await expect(
      check(cwd, { strict: true, noUnusedLocals: true })
    ).resolves.toBeUndefined();
  });

  it("keeps numeric paths, distinct fallback names and Unicode models usable (#25, #319, #373, #661)", async () => {
    const get = {
      parameters: [{ $ref: "#/parameters/limit" }],
      responses: {
        200: { description: "User", schema: { $ref: "#/definitions/用户-2" } },
      },
    };

    const source = doc({
      swagger: "2.0",
      parameters: {
        limit: { in: "query", name: "limit", type: "integer", minimum: 1 },
      },
      paths: {
        "/api/3/users": { get },
        "/api/4/users": { get },
        "/api/retry": { get: { ...get, operationId: "2ndChance" } },
      },
      definitions: {
        "用户-2": { type: "object", properties: { name: { type: "string" } } },
      },
    });

    const cwd = await temporaryClientDirectory();
    await Sta.write(await pets({ source }), { directory: cwd });

    const { stdout } = await runExample(
      cwd,
      `
        import { createClient } from "./index.ts";
        import type { 用户2 } from "./contracts.ts";
        const { api } = createClient({
          baseUrl: "https://example.test",
          fetch: async input => Response.json({ name: new URL(new Request(input).url).pathname })
        });
        for (const read of [api.getApi3Users, api.getApi4Users, api.operation2ndChance]) {
          const {body} = await read();
          if (body.kind !== "decoded") throw new Error(body.kind);
          const user: 用户2 = body.data;
          console.log(user.name);
        }
      `
    );

    expect(stdout.trim().split("\n")).toStrictEqual([
      "/api/3/users",
      "/api/4/users",
      "/api/retry",
    ]);
    await check(cwd, { noUnusedLocals: true });
  });

  it("decodes declared failures independently of the success body (#95, #536, #652, #1237)", async () => {
    const failure = {
      description: "Problem",
      schema: { $ref: "#/definitions/Problem" },
    };

    const source = doc({
      swagger: "2.0",
      produces: ["application/json"],
      definitions: {
        Problem: {
          type: "object",
          required: ["error"],
          properties: { error: { type: "string" } },
        },
      },
      paths: {
        "/contracts": {
          get: {
            operationId: "list",
            responses: {
              200: {
                description: "Contracts",
                schema: {
                  type: "array",
                  items: { type: "integer" },
                  maxItems: 1000,
                },
              },
              400: failure,
            },
          },
          delete: {
            operationId: "clear",
            responses: { 204: { description: "Cleared" }, default: failure },
          },
        },
      },
    });

    const cwd = await temporaryClientDirectory();
    await Sta.write(await pets({ source }), { directory: cwd });

    const { stdout } = await runExample(
      cwd,
      `
        import { createClient, type Problem } from "./index.ts";
        const client = (status: number) => createClient({
          baseUrl: "https://example.test",
          fetch: async () => Response.json(status === 200 ? [42] : {error: "bad"}, {status})
        }).contracts;
        const ok = await client(200).list();
        if (ok.match !== "200" || ok.body.kind !== "decoded") throw new Error("Expected list");
        console.log(ok.body.data[0] satisfies number | undefined);
        for (const reply of [await client(400).list(), await client(409).clear()]) {
          if (reply.match === "200" || reply.body.kind !== "decoded") throw new Error("Expected problem");
          const problem: Problem = reply.body.data;
          console.log(reply.match, problem.error);
        }
      `
    );

    expect(stdout.trim().split("\n")).toStrictEqual([
      "42",
      "400 bad",
      "default bad",
    ]);
    await check(cwd);
  });
});
