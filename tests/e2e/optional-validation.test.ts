import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import * as Sta from "../../src/index.ts";
import { contents, doc, petApi, success } from "../support.ts";
import { temporaryClientDirectory, temporaryDirectory } from "../temporary.ts";
import { execute, runExample } from "./process.ts";

const source = doc(petApi);

const variant = (kind: string, id: { type: string }) => ({
  type: "object",
  required: ["kind", "id"],
  properties: { kind: { const: kind }, id },
});

describe("Optional client validation", () => {
  it("keeps the plain and Zod clients independent in one process", async () => {
    const plugins = [Sta.zodValidation()];

    const [plain, checked, disabled, standalone] = await Promise.all([
      Sta.generate({ source }),
      Sta.generate({ source, plugins }),
      Sta.generate({ source, plugins, validation: "none" }),
      Sta.generate({ source, plugins, client: false }),
    ]);

    expect(disabled).toStrictEqual(plain);
    expect(contents(success(checked))).toContain("PetSchema");
    expect(contents(success(checked), "runtime.ts")).toContain(
      'from "zod/mini"'
    );
    expect(contents(success(plain))).not.toContain("PetSchema");
    expect(success(standalone).files.map(({ path }) => path)).toStrictEqual([
      "index.ts",
    ]);

    for (const generation of [plain, standalone]) {
      for (const file of success(generation).files) {
        expect(file.content).not.toContain("zod");
      }
    }

    const cwd = await temporaryClientDirectory();
    await Sta.write(success(plain), { directory: join(cwd, "plain") });
    await Sta.write(success(checked), { directory: join(cwd, "checked") });
    await runExample(
      cwd,
      `
      import assert from "node:assert/strict";
      import { createClient as plain } from "./plain/index.ts";
      import { createClient as checked } from "./checked/index.ts";
      const calls = [];
      const options = {
        baseUrl: "https://example.test",
        fetch: async request => {
          calls.push(await request.text());
          return Response.json({ id: 1 });
        },
      };
      const input = { path: { id: 1 }, body: { name: 42 } };
      const reply = await plain(options).pets.updatePet(input);
      assert.equal(reply.body.kind, "decoded");
      assert.deepEqual(reply.body.data, { id: 1 });
      await assert.rejects(checked(options).pets.updatePet(input), TypeError);
      assert.deepEqual(calls, ['{"name":42}']);
      assert.equal((await checked(options).pets.updatePet({path:{id:1}})).body.kind, "invalid");
    `
    );
  });

  it("compiles and runs a plain client without node_modules, preserving wire values", async () => {
    const ref = { $ref: "#/components/schemas/Item" };
    const int64 = { type: "integer", format: "int64" };

    const result = success(
      await Sta.generate({
        source: doc({
          openapi: "3.1.0",
          info: { title: "Items", version: "1" },
          components: {
            schemas: {
              Item: {
                type: "object",
                properties: {
                  id: int64,
                  count: { type: "integer" },
                  children: { type: "array", items: ref },
                  entries: {
                    type: "array",
                    items: {
                      oneOf: [
                        variant("short", { type: "integer" }),
                        variant("long", int64),
                      ],
                    },
                  },
                },
              },
            },
          },
          paths: {
            "/items": {
              post: {
                operationId: "add",
                requestBody: {
                  content: { "application/json": { schema: ref } },
                },
                responses: {
                  200: {
                    description: "Item",
                    content: { "application/json": { schema: ref } },
                  },
                  201: {
                    description: "ID",
                    content: { "text/plain": { schema: int64 } },
                  },
                  202: {
                    description: "Ready",
                    content: { "text/plain": { schema: { type: "boolean" } } },
                  },
                },
              },
            },
          },
        }),
      })
    );

    expect(contents(result, "runtime.ts")).not.toContain("zod");
    const cwd = await temporaryDirectory();
    await Sta.write(result, { directory: cwd });
    await runExample(
      cwd,
      `
      import assert from "node:assert/strict";
      import {createClient} from "./index.ts";
      const payload = '{"id":9007199254740993,"count":2,"children":[{"id":7}],"entries":[{"id":3,"kind":"short"},{"id":4,"kind":"long"}]}';
      const responses = [
        new Response(payload, {headers:{"content-type":"application/json"}}),
        new Response("9007199254740993", {status:201}),
        new Response("false", {status:202}),
      ];
      const client = createClient({
        baseUrl:"https://example.test",
        fetch: async request => {
          assert.equal(await request.text(), '{"id":9007199254740993}');
          return responses.shift();
        },
      });
      const call = async () => (await client.items.add({body:{id:9007199254740993n}})).body.data;
      assert.deepEqual(await call(), {id:9007199254740993n,count:2,children:[{id:7n}],entries:[{id:3,kind:"short"},{id:4n,kind:"long"}]});
      assert.equal(await call(), 9007199254740993n);
      assert.equal(await call(), false);
    `
    );
    await execute(
      process.execPath,
      [
        resolve("node_modules/typescript/bin/tsc"),
        "--noEmit",
        "--allowImportingTsExtensions",
        "--noUnusedLocals",
        "--noUnusedParameters",
        "--noUncheckedIndexedAccess",
        "--exactOptionalPropertyTypes",
        "--target",
        "ES2022",
        "--lib",
        "ES2022,DOM",
        "index.ts",
      ],
      { cwd }
    );
  });
});
