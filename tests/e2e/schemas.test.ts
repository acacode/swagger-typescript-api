import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { writeFiles } from "../../src/index.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { contents, doc, petApi, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
import { execute, runExample } from "./process.ts";

describe("public Zod Mini schemas (#658)", () => {
  it("accepts structural interfaces and retains keys declared outside the object constraint", async () => {
    const schemas = {
      RecordValue: {
        type: "object",
        allOf: [{ properties: { name: { type: "string" } } }],
      },
    };

    const result = await pets({
      source: doc({ openapi: "3.1.2", components: { schemas } }),
    });

    const diagnostics = await consumerDiagnostics(
      result,
      `
      interface Row { name: string; extra: boolean }
      declare const row: Row;
      const item: api.RecordValue = row;
      // @ts-expect-error Only objects satisfy the explicit type.
      const scalar: api.RecordValue = "no";
    `
    );

    expect(diagnostics).toStrictEqual([]);
    const directory = await temporaryClientDirectory();
    await writeFiles(result, { directory });

    const { stdout } = await runExample(
      directory,
      `
      import assert from "node:assert/strict";
      import {RecordValueSchema} from "./index.ts";
      const value = {name:"Ada",extra:true};
      assert.deepEqual(RecordValueSchema.parse(value),value);
      assert.equal(RecordValueSchema.safeParse("no").success,false);
    `
    );

    expect(stdout).toBe("");
  });

  it("compiles length checks on named and inline string literals", async () => {
    const tag = { const: "ok", maxLength: 2 };

    const result = await pets({
      source: doc({
        openapi: "3.1.2",
        components: { schemas: { Tag: tag } },
        paths: {
          "/tags": {
            post: {
              operationId: "createTag",
              requestBody: {
                required: true,
                content: {
                  "application/json": {
                    schema: { type: "object", properties: { tag } },
                  },
                },
              },
              responses: { 204: { description: "Saved" } },
            },
          },
        },
      }),
    });

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const tag: "ok" = api.TagSchema.parse("ok");
      const input: api.CreateTagInput = {body:{tag}};
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("isolates contract enums from globals used by unrelated validators", async () => {
    const colours = { type: "string", enum: ["red", "green"] };

    const schemas = {
      Reflect: colours,
      SyntaxError: colours,
      ReadonlyMap: colours,
      Person: {
        type: "object",
        required: ["name"],
        properties: { name: { type: "string" } },
      },
    };

    const result = await pets({
      source: doc({ openapi: "3.2.1", components: { schemas } }),
    });

    const directory = await temporaryClientDirectory();
    await writeFiles(result, { directory });

    const { stdout } = await runExample(
      directory,
      `
      import assert from "node:assert/strict";
      import {PersonSchema,ReflectSchema,SyntaxErrorSchema,ReadonlyMapSchema} from "./index.ts";
      assert.deepEqual(PersonSchema.parse({name:"Ada"}),{name:"Ada"});
      for(const schema of [ReflectSchema,SyntaxErrorSchema,ReadonlyMapSchema]){
        assert.equal(schema.parse("green"),"green");
        assert.equal(schema.safeParse("blue").success,false);
      }
    `
    );

    expect(stdout).toBe("");

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const colour: api.Reflect = api.ReflectSchema.parse("green");
      const name: string = api.PersonSchema.parse({name:"Ada"}).name;
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("keeps directional catchall validators when a declared field widens the index to unknown", async () => {
    const schemas = {
      Entry: {
        required: ["id", "password"],
        properties: {
          id: { type: "integer", readOnly: true },
          password: { type: "string", writeOnly: true },
        },
      },
      Entries: {
        properties: { meta: true },
        additionalProperties: { $ref: "#/components/schemas/Entry" },
      },
    };

    const result = await pets({
      source: doc({ openapi: "3.1.0", components: { schemas } }),
    });

    const cwd = await temporaryClientDirectory();
    await writeFiles(result, { directory: cwd });

    const { stdout } = await runExample(
      cwd,
      `
        import assert from "node:assert/strict";
        import { EntriesSchema, EntriesInputSchema } from "./index.ts";
        const input = { first: { password: "p" } };
        const output = { first: { id: 1 } };
        assert.deepEqual(EntriesInputSchema.parse(input), input);
        assert.deepEqual(EntriesSchema.parse(output), output);
        assert.equal(EntriesInputSchema.safeParse(output).success, false);
        assert.equal(EntriesSchema.safeParse(input).success, false);
      `
    );

    expect(stdout).toBe("");
  });

  it("applies sibling length constraints only to arrays and preserves converted items (#652)", async () => {
    const payload = { $ref: "#/components/schemas/Payload" };
    const bounds = { minItems: 2, maxItems: 2 };

    const schemas = {
      Payload: {
        type: ["array", "null"],
        items: { type: "integer", format: "int64" },
      },
      Bounds: bounds,
      Pair: { ...payload, ...bounds },
      Nested: { ...payload, allOf: [{ minItems: 2 }, { maxItems: 2 }] },
      Linked: { allOf: [payload, { $ref: "#/components/schemas/Bounds" }] },
      Typed: { allOf: [payload, { type: ["array", "null"], ...bounds }] },
    };

    const source = doc({ openapi: "3.1.0", components: { schemas } });
    const cwd = await temporaryClientDirectory();
    await writeFiles(await pets({ source }), { directory: cwd });

    const { stdout } = await runExample(
      cwd,
      `
        import assert from "node:assert/strict";
        import { PairSchema, NestedSchema, LinkedSchema, TypedSchema } from "./index.ts";
        for (const schema of [PairSchema, NestedSchema, LinkedSchema, TypedSchema]) {
          assert.deepEqual(schema.parse([1, 2]), [1n, 2n]);
          assert.equal(schema.parse(null), null);
          assert.equal(schema.safeParse([1]).success, false);
          assert.equal(schema.safeParse([1, 2, 3]).success, false);
        }
      `
    );

    expect(stdout).toBe("");
  });

  it("bundles only schemas reachable from a recursive model (#695)", async () => {
    const source = doc({
      openapi: "3.1.0",
      paths: {},
      components: {
        schemas: {
          Team: {
            type: "object",
            properties: { owner: { $ref: "#/components/schemas/User" } },
          },
          User: {
            type: "object",
            required: ["id", "role"],
            properties: {
              id: { type: "integer", format: "int64" },
              role: { $ref: "#/components/schemas/Role" },
              team: { $ref: "#/components/schemas/Team" },
            },
          },
          Role: { type: "string", enum: ["admin", "guest"] },
          Other: { type: "string", enum: ["unrelated-model-value"] },
        },
      },
    });

    const result = await pets({
      source,
      plugins: [
        {
          apiVersion: 1,
          name: "short-enum-name",
          proposeName: ({ role, suggested }) =>
            role === "model" && suggested === "Role" ? "v0" : undefined,
        },
      ],
    });

    expect(contents(result)).toContain("OtherSchema");
    const cwd = await temporaryClientDirectory();
    await writeFiles(result, { directory: cwd });
    await writeFile(
      join(cwd, "consumer.ts"),
      `
        import { TeamSchema } from "./index.ts";
        const owner = { id: 42, role: "admin" };
        const team = TeamSchema.parse({owner: {...owner, team: {owner}}});
        console.log(team.owner.team.owner.id === 42n,
          TeamSchema.safeParse({owner: {...owner, role: "invalid"}}).success);
      `
    );
    await execute(
      "bun",
      [
        "build",
        "consumer.ts",
        "--target=browser",
        "--minify",
        "--outfile=app.mjs",
      ],
      { cwd }
    );
    const { stdout } = await execute(process.execPath, ["app.mjs"], { cwd });
    expect(stdout.trim()).toBe("true false");
    const bundle = await readFile(join(cwd, "app.mjs"), "utf-8");
    expect(bundle.includes("unrelated-model-value")).toBeFalsy();
  });

  it("exports recursive input and output schemas with the corresponding contract types", async () => {
    const result = await pets();

    const diagnostics = await consumerDiagnostics(
      result,
      `
      declare const raw: unknown;
      const pet = api.PetSchema.parse(raw);
      const input = api.PetInputSchema.parse(raw);
      const status = api.StatusSchema.parse(raw);
      type Output = Assert<Equal<typeof pet, api.Pet>>;
      type Input = Assert<Equal<typeof input, api.PetInput>>;
      type Status = Assert<Equal<typeof status, api.Status>>;
      // @ts-expect-error Output data has no write-only property.
      void pet.secret;
      // @ts-expect-error Input data has no read-only property.
      void input.id;
    `
    );

    expect(diagnostics).toStrictEqual([]);
    const directory = await temporaryClientDirectory();
    await writeFiles(result, { directory });

    const { stdout } = await runExample(
      directory,
      `
      import { PetSchema, PetInputSchema, StatusSchema } from "./index.ts";
      const input = { name:"Bob", secret:"s" };
      const output = { name:"Bob", id:1 };
      console.log(JSON.stringify([
        PetInputSchema.safeParse({...input,friend:input}).success,
        PetInputSchema.safeParse({...input,friend:output}).success,
        PetSchema.safeParse({...output,friend:output}).success,
        PetSchema.safeParse({...output,friend:input}).success,
        StatusSchema.safeParse("ok").success,StatusSchema.safeParse("missing").success
      ]));
    `
    );

    expect(JSON.parse(stdout)).toStrictEqual([
      true,
      false,
      true,
      false,
      true,
      false,
    ]);
  });

  it("handles unused models and collisions even without operations", async () => {
    const source = doc({
      openapi: "3.1.0",
      paths: {},
      components: {
        schemas: {
          ...petApi.components.schemas,
          Dictionary: { type: "object", additionalProperties: true },
          ParameterDescriptor: { const: "parameter" },
          MultipartDescriptor: { const: "multipart" },
          OperationDescriptor: { const: "operation" },
          Special: {
            type: "object",
            required: ["__proto__"],
            properties: { ["__proto__"]: { type: "string" } },
          },
          PetSchema: {
            type: "object",
            required: ["constructor"],
            properties: { constructor: { type: "string" } },
          },
        },
      },
    });

    const result = await pets({ source });

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const pet:api.Pet=api.PetSchema1.parse({});
      const named:api.PetSchema=api.PetSchemaSchema.parse({});
      type Parameter = Assert<Equal<api.ParameterDescriptor1, "parameter">>;
      type Multipart = Assert<Equal<api.MultipartDescriptor1, "multipart">>;
      type Operation = Assert<Equal<api.OperationDescriptor1, "operation">>;
      // @ts-expect-error ParameterDescriptor is internal to the runtime.
      type InternalParameter = api.ParameterDescriptor;
      // @ts-expect-error MultipartDescriptor is internal to the runtime.
      type InternalMultipart = api.MultipartDescriptor;
      // @ts-expect-error OperationDescriptor is internal to the runtime.
      type InternalOperation = api.OperationDescriptor;
    `
    );

    expect(diagnostics).toStrictEqual([]);
    const directory = await temporaryClientDirectory();
    await writeFiles(result, { directory });

    const { stdout } = await runExample(
      directory,
      `
      import assert from "node:assert/strict";
      import {PetSchemaSchema,DictionarySchema,SpecialSchema} from "./index.ts";
      const properties = {colour:"blue",["__proto__"]:"field"};
      assert.deepEqual(DictionarySchema.parse(properties), properties);
      const parsed = SpecialSchema.parse(properties);
      assert.ok(Object.hasOwn(parsed, "__proto__"));
      assert.equal(parsed.__proto__, "field");
      assert.equal(SpecialSchema.safeParse({["__proto__"]:42}).success, false);
      console.log(PetSchemaSchema.safeParse({}).success,PetSchemaSchema.safeParse({constructor:"ok"}).success);
    `
    );

    expect(stdout.trim()).toBe("false true");
    const contracts = await pets({ source, client: false });
    expect(contracts.files).toHaveLength(1);
    expect(contents(contracts)).not.toMatch(/zod|PetSchemaSchema/u);
  });
});

describe("validation across representations", () => {
  it("keeps int64 exact across model validation, JSON queries and streamed responses", async () => {
    const integer = { type: "integer", format: "int64" };
    const schema = { $ref: "#/components/schemas/Entry" };

    const get = {
      operationId: "watch",
      parameters: [
        {
          name: "filter",
          required: true,
          in: "query",
          content: { "application/json": { schema } },
        },
      ],
      responses: {
        "200": {
          description: "Updates",
          content: { "text/event-stream": { schema } },
        },
      },
    };

    const source = doc({
      openapi: "3.1.0",
      components: {
        schemas: {
          Entity: { type: "object", properties: { id: integer } },
          Entry: {
            allOf: [
              { $ref: "#/components/schemas/Entity" },
              { type: "object", required: ["id"] },
            ],
          },
        },
      },
      paths: { "/entries": { get } },
    });

    const result = await pets({ source });
    const directory = await temporaryClientDirectory();
    await writeFiles(result, { directory });

    const { stdout } = await runExample(
      directory,
      `
      import {createClient, EntrySchema} from "./index.ts";
      const client=createClient({baseUrl:"https://example.test",fetch:async request=>{
        const json = new URL(request.url).searchParams.get("filter");
        console.log(json);
        return new Response("data: "+json+"\\n\\n",{headers:{"Content-Type":"text/event-stream"}});
      }});
      const filter=EntrySchema.parse({id:9223372036854775807n});
      const result=await client.entries.watch({query:{filter}});
      for await (const event of result.body.data) {
        console.log(typeof event.data.id, event.data.id.toString());
      }
    `
    );

    expect(stdout.trim().split("\n")).toStrictEqual([
      '{"id":9223372036854775807}',
      "bigint 9223372036854775807",
    ]);
  });
});
