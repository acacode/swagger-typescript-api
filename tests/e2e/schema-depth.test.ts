import { describe, expect, it } from "vitest";

import { generateApi, writeFiles } from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
import { runExample } from "./process.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

const sourceOf = (schemas: Raw) =>
  doc({ openapi: "3.1.0", components: { schemas } });

function chain(edges: number, last: Raw) {
  const schemas: Raw = {};

  for (let index = 0; index < edges; index += 1) {
    schemas[`Link${index}`] = ref(`Link${index + 1}`);
  }

  schemas[`Link${edges}`] = last;

  return schemas;
}

describe("schema depth", () => {
  it(
    "compiles and validates an 8,000-edge alias chain",
    { timeout: 60_000 },
    async () => {
      const source = sourceOf({
        ...chain(8000, { type: "integer", minimum: 1 }),
        Limited: { ...ref("Link0"), maximum: 2 },
        Composed: { allOf: [ref("Link0")] },
      });

      const result = await pets({ source });

      const diagnostics = await consumerDiagnostics(
        result,
        `
          const first: api.Link0 = 1;
          const middle: api.Link4000 = first;
          const last: api.Link8000 = middle;
          // @ts-expect-error An alias retains the leaf type.
          const bad: api.Link0 = "1";
          const value: number = api.Link0Schema.parse(last);
        `
      );

      expect(diagnostics).toStrictEqual([]);

      const directory = await temporaryClientDirectory();
      await writeFiles(result, { directory });
      await runExample(
        directory,
        `
          import assert from "node:assert/strict";

          import {
            Link0Schema,
            Link4000Schema,
            Link8000Schema,
            ComposedSchema,
            LimitedSchema,
          } from "./index.ts";
          for (const schema of [
            Link0Schema,
            Link4000Schema,
            Link8000Schema,
            ComposedSchema,
            LimitedSchema,
          ]) {
            assert.equal(schema.parse(1), 1);
            assert.equal(schema.safeParse(0).success, false);
            assert.equal(schema.safeParse("1").success, false);
          }
          assert.equal(Link0Schema.parse(3), 3);
          assert.equal(LimitedSchema.safeParse(3).success, false);
        `
      );
    }
  );

  it("bounds repeated expansion of one value through a diamond", async () => {
    const schemas: Raw = { Link0: { type: "integer" } };

    for (let index = 1; index <= 18; index += 1) {
      const child = ref(`Link${index - 1}`);
      schemas[`Link${index}`] = { oneOf: [child, child] };
    }

    const result = await generateApi({ source: sourceOf(schemas) });
    expect(result.ok).toBeFalsy();
    expect(result.diagnostics.at(-1)).toMatchObject({
      code: "SCHEMA_EXPANSION",
      source: { uri: "memory:/openapi", pointer: "/components/schemas/Link16" },
    });
  });

  it("rejects an exhausted schema graph at its source location", async () => {
    const schemas: Raw = { Link600: { type: "integer" } };

    for (let index = 0; index < 600; index += 1) {
      schemas[`Link${index}`] = {
        anyOf: [ref(`Link${index + 1}`), { type: "string" }],
      };
    }

    await expect(
      generateApi({ source: sourceOf(schemas) })
    ).resolves.toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: "SCHEMA_DEPTH",
          source: {
            uri: "memory:/openapi",
            pointer: "/components/schemas/Link87",
          },
        },
      ],
    });
  });

  it("limits multiplicative tuple expansion before printing the types", async () => {
    let matrix: Raw = { type: "integer" };

    for (let i = 0; i < 4; i += 1) {
      matrix = { type: "array", maxItems: 128, items: matrix };
    }

    const result = await generateApi({ source: sourceOf({ Matrix: matrix }) });
    expect(result.ok).toBeFalsy();
    expect(result.diagnostics.at(-1)).toMatchObject({
      code: "SCHEMA_EXPANSION",
      source: { uri: "memory:/openapi", pointer: "/components/schemas/Matrix" },
    });
  });

  it("keeps input and output aliases distinct under productive recursion", async () => {
    const source = sourceOf(
      chain(12, {
        type: "object",
        properties: {
          id: { type: "integer", readOnly: true },
          secret: { type: "string", writeOnly: true },
          child: ref("Link0"),
        },
        required: ["id", "secret"],
      })
    );

    const result = await pets({ source });

    const diagnostics = await consumerDiagnostics(
      result,
      `
        const request: api.Link0Input = { secret: "s", child: { secret: "t" } };
        const reply: api.Link0 = { id: 1, child: { id: 2 } };
        // @ts-expect-error An input alias must still require the write-only property.
        const missing: api.Link6Input = reply;
        // @ts-expect-error The read-only property is still required on output.
        const invalid: api.Link6 = request;
      `
    );

    expect(diagnostics).toStrictEqual([]);
    const directory = await temporaryClientDirectory();
    await writeFiles(result, { directory });
    await runExample(
      directory,
      `
        import assert from "node:assert/strict";

        import { Link0InputSchema, Link0Schema } from "./index.ts";
        const input = { secret: "s" };
        const output = { id: 1 };
        for (const [schema, valid, invalid] of [
          [Link0InputSchema, input, output],
          [Link0Schema, output, input],
        ]) {
          assert.equal(schema.safeParse({ ...valid, child: valid }).success, true);
          assert.equal(schema.safeParse({ ...valid, child: invalid }).success, false);
        }
      `
    );
  });

  it("loads long inline validators without overflowing the TypeScript parser", async () => {
    let tree: Raw = { type: "integer" };
    let matrix: Raw = { type: "integer" };

    for (let index = 0; index < 250; index += 1) {
      tree = { type: "object", properties: { child: tree } };
    }

    for (let index = 0; index < 508; index += 1) {
      matrix = { type: "array", items: matrix };
    }

    const directory = await temporaryClientDirectory();
    await writeFiles(
      await pets({ source: sourceOf({ Tree: tree, Matrix: matrix }) }),
      {
        directory,
      }
    );

    const { stdout } = await runExample(
      directory,
      `
        import assert from "node:assert/strict";

        import { TreeSchema, MatrixSchema } from "./index.ts";
        let good = 1;
        let bad = "wrong";
        for (let index = 0; index < 250; index += 1) {
          good = { child: good };
          bad = { child: bad };
        }
        assert.equal(TreeSchema.safeParse(good).success, true);
        assert.equal(TreeSchema.safeParse(bad).success, false);
        let matrix = 1;
        for (let index = 0; index < 508; index += 1) matrix = [matrix];
        assert.equal(MatrixSchema.safeParse(matrix).success, true);
      `
    );

    expect(stdout).toBe("");
  });

  it.each([false, true])(
    "rejects recursive inputs before hooks and resets the guard (int64 %s)",
    async (int64) => {
      const id = int64
        ? { type: "integer", format: "int64" }
        : { type: "integer" };

      const tree = ref("Tree");

      const schemas = {
        Tree: { type: "object", properties: { child: tree, other: tree, id } },
        Excluded: { not: tree },
      };

      const content = { "application/json": { schema: tree } };

      const post = {
        operationId: "submit",
        security: [{ apiKey: [] }],
        requestBody: { required: true, content },
        responses: { 200: { description: "Tree", content } },
      };

      const securitySchemes = {
        apiKey: { type: "apiKey", in: "header", name: "X-Key" },
      };

      const source = doc({
        openapi: "3.1.0",
        components: { schemas, securitySchemes },
        paths: { "/trees": { post } },
      });

      const directory = await temporaryClientDirectory();
      await writeFiles(await pets({ source }), { directory });

      const { stdout } = await runExample(
        directory,
        `
          import assert from "node:assert/strict";

          import { createClient, TreeSchema, ExcludedSchema } from "./index.ts";

          const calls = [];
          const deepResponse = '{"child":'.repeat(8000) + "{}" + "}".repeat(8000);
          const { submit } = createClient({
            baseUrl: "https://example.org",
            authorize() {
              calls.push("authorize");
              return { apiKey: { headers: { "X-Key": "k" } } };
            },
            fetch() {
              calls.push("fetch");
              return new Response(deepResponse, {
                headers: { "content-type": "application/json" },
              });
            },
          }).trees;
          function checkIssue(error) {
            assert.deepEqual(error.issues, [
              {
                code: "custom",
                path: [],
                message: "Validation exceeds the maximum nesting depth.",
              },
            ]);
          }
          const cycle = {};
          cycle.child = cycle;
          let deep = {};
          for (let index = 0; index < 8000; index += 1) deep = { child: deep };
          for (const body of [deep, cycle]) {
            checkIssue(TreeSchema.safeParse(body).error);
            checkIssue(ExcludedSchema.safeParse(body).error);
            await assert.rejects(submit({ body }), (error) => {
              assert.equal(error.constructor, TypeError);
              assert.equal(error.message, "Invalid request body");
              checkIssue(error.cause);
              return true;
            });
          }
          await assert.rejects(submit({ body: { undeclared: deep } }), {
            name: "TypeError",
            message: "Validation exceeds the maximum nesting depth.",
          });
          let sharedTree = {};
          for (let index = 0; index < 21; index += 1)
            sharedTree = [sharedTree, sharedTree];
          await assert.rejects(submit({ body: { undeclared: sharedTree } }), {
            name: "TypeError",
            message: "JSON exceeds the maximum number of repeated values.",
          });
          assert.deepEqual(calls, []);

          const failure = new RangeError("getter failed");
          assert.throws(
            () =>
              TreeSchema.safeParse({
                get id() {
                  throw failure;
                },
              }),
            (error) => error === failure
          );
          let reads = 0;
          TreeSchema.parse({
            get id() {
              reads += 1;
              return 1;
            },
          });
          assert.equal(reads, ${int64 ? 2 : 1});

          const shared = { id: 1 };
          const body = {
            child: shared,
            other: shared,
            text: String.fromCharCode(34, 92) + "[{".repeat(800),
          };
          assert.equal(TreeSchema.safeParse(body).success, true);
          const { body: reply } = await submit({ body });
          assert.equal(reply.kind, "invalid");
          assert.match(reply.cause.message, /maximum nesting depth/);
          assert.deepEqual(calls, ["authorize", "fetch"]);
        `
      );

      expect(stdout).toBe("");
    }
  );
});
