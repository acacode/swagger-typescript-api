import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { assert, describe, expect, it, vi } from "vitest";
import type * as z from "zod/mini";

import type { JsonValue, Raw } from "../../src/ir.ts";
import type { ClientOptions, HttpCase } from "../../src/runtime/types.ts";
import { consumerDiagnostics, writeClient } from "../consumer.ts";
import { mark } from "../diagnostics.ts";
import { pets } from "../support.ts";
import { temporaryDirectory } from "../temporary.ts";
import { useJsonSchemaRs, validateBatch } from "./jsonschema-rs.ts";

const text = { type: "string" };
const integer = { type: "integer" };
const baseUrl = "https://example.test";

type Echo = (input: {
  body: unknown;
}) => Promise<HttpCase<string, number, unknown>>;

async function generate(array: Raw, baseUri?: string) {
  const schema = { $ref: "#/definitions/AnotherArrayType1" };

  const post = {
    operationId: "echo",
    tags: ["example"],
    parameters: [{ in: "body", name: "value", schema, required: true }],
    responses: { 200: { description: "Echo", schema } },
  };

  const value = {
    swagger: "2.0",
    info: { title: "Array positions", version: "1.0" },
    consumes: ["application/json"],
    produces: ["application/json"],
    definitions: { AnotherArrayType1: array },
    paths: { "/echo": { post } },
  };

  const result = await pets({
    source: {
      kind: "document",
      value,
      ...(baseUri !== undefined && { baseUri }),
    },
  });

  const directory = await writeClient(result);

  const api = await vi.importActual<{
    AnotherArrayType1Schema: z.ZodMiniType;
    createClient: (options: ClientOptions) => { example: { echo: Echo } };
  }>(pathToFileURL(join(directory, "index.ts")).href);

  return { ...api, result };
}

async function check(
  api: Awaited<ReturnType<typeof generate>>,
  accepted: JsonValue[][],
  rejected: JsonValue[][],
  consumer = ""
) {
  const [good] = accepted;
  assert.isDefined(good);

  const examples = [consumer];

  for (const [index, body] of [...accepted, ...rejected].entries()) {
    const valid = index < accepted.length;
    const json = JSON.stringify(body);
    const name = `value${index}`;
    // A mutable tuple type puts each assignment error on the variable name.
    examples.push(
      `declare const input${index}: ${json};`,
      `const ${valid ? name : mark(2322, name)}: api.AnotherArrayType1 = input${index};`
    );

    assert.strictEqual(
      api.AnotherArrayType1Schema.safeParse(body).success,
      valid,
      json
    );

    const sent: string[] = [];

    const { echo } = api.createClient({
      baseUrl,
      fetch: async (request, init) => {
        sent.push(await new Request(request, init).text());

        return Response.json(body);
      },
    }).example;

    const [request] = await Promise.allSettled([echo({ body })]);
    assert.strictEqual(request.status, valid ? "fulfilled" : "rejected", json);
    assert.strictEqual(
      request.status === "rejected" && request.reason instanceof TypeError,
      !valid,
      json
    );
    assert.deepStrictEqual(sent, valid ? [json] : [], json);

    const reply = await echo({ body: good });
    expect(reply.body).toMatchObject(
      valid ? { kind: "decoded", data: body } : { kind: "invalid" }
    );
  }

  return await consumerDiagnostics(api.result, examples.join("\n"));
}

describe("Swagger 2 positional items", () => {
  it("checks the first string and leaves later positions open", async () => {
    const api = await generate({ type: "array", items: [text] });
    assert.isFalse(
      api.AnotherArrayType1Schema.safeParse([0]).success,
      "Swagger 2 items[0] must reject [0]"
    );

    const issues = await check(
      api,
      [[], ["a"], ["a", 0], ["a", false, null]],
      [[0], [false, "a"]],
      `
      const { echo } = api.createClient().example;
      await echo({ body: ["a", 0] });
      await echo({ body: [/*TS2322*/0/*end*/] });
      type Data = Extract<api.EchoResult["body"], { kind: "decoded" }>["data"];
      type Received = Assert<Equal<Data, [string?, ...unknown[]]>>;
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("requires exactly two positions when both bounds are two", async () => {
    const api = await generate({
      type: "array",
      items: [text, integer],
      minItems: 2,
      maxItems: 2,
    });

    const issues = await check(
      api,
      [["a", 1]],
      [["a"], ["a", 1, true], [0, 1], ["a", false]]
    );

    expect(issues).toStrictEqual([]);
  });

  it("infers the array when the type is omitted", async () => {
    const api = await generate({ items: [text, integer] });

    const issues = await check(
      api,
      [[], ["a"], ["a", 1, false]],
      [[0], ["a", "b"]]
    );

    expect(issues).toStrictEqual([]);
  });

  it("applies a single items schema to every element", async () => {
    const api = await generate({ type: "array", items: text });
    const issues = await check(api, [[], ["a", "b"]], [[0], ["a", 0]]);
    expect(issues).toStrictEqual([]);
  });

  it("resolves nested references through the original items pointers", async () => {
    const directory = await temporaryDirectory();
    const file = join(directory, "pair.json");
    await writeFile(
      file,
      JSON.stringify({
        type: "array",
        items: [{ ...text, minLength: 1 }, integer],
      })
    );

    const api = await generate(
      {
        type: "array",
        items: [{ $ref: "./pair.json" }, { $ref: "./pair.json#/items/1" }],
        example: [{ $ref: "./missing.json" }],
      },
      pathToFileURL(join(directory, "api.json")).href
    );

    expect(api.result.diagnostics).toMatchObject([
      {
        code: "SCHEMA_APPROXIMATION",
        source: { uri: pathToFileURL(file).href, pointer: "/items/0" },
      },
    ]);

    const issues = await check(
      api,
      [[["a", 1], 2]],
      [
        [[1, 1], 2],
        [["a"], false],
      ]
    );

    expect(issues).toStrictEqual([]);
  });

  it("shares int64 across allOf only where the tuple overlaps an integer array", async () => {
    const api = await generate({
      allOf: [
        { type: "array", items: [{ ...integer, format: "int64" }] },
        { type: "array", items: integer },
        { enum: [[1, 2]] },
      ],
    });

    expect(api.AnotherArrayType1Schema.parse([1, 2])).toStrictEqual([1n, 2]);

    const issues = await consumerDiagnostics(
      api.result,
      `
      const value: api.AnotherArrayType1 = [1n, 2];
      const wrong: api.AnotherArrayType1 = [/*TS2322*/1/*end*/, 2];
      const tail: api.AnotherArrayType1 = [1n, /*TS2322*/2n/*end*/];
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it(
    "checks each occupied position, arbitrary tails and length bounds",
    { timeout: 30_000 },
    async () => {
      const positions = gs.sampledFrom([
        { schema: text, good: "x", bad: false },
        { schema: integer, good: 7, bad: "x" },
        { schema: { type: "boolean" }, good: false, bad: 7 },
      ]);

      const tails = gs.sampledFrom<JsonValue>([
        null,
        0,
        "y",
        true,
        [],
        { x: 1 },
      ]);

      await new Hegel(async (tc) => {
        const slots = tc.draw(gs.arrays(positions, { minSize: 1, maxSize: 4 }));
        const tail = tc.draw(gs.arrays(tails, { minSize: 1, maxSize: 3 }));

        const full = [...slots.map(({ good }) => good), ...tail];
        const bounded = tc.draw(gs.booleans());

        const length = bounded
          ? tc.draw(gs.integers({ minValue: 0, maxValue: full.length }))
          : full.length;

        const body = full.slice(0, length);

        const minItems = tc.draw(
          gs.integers({ minValue: 0, maxValue: length })
        );

        const array = {
          type: "array",
          items: slots.map(({ schema }) => schema),
          minItems,
          ...(bounded && { maxItems: length }),
        };

        const accepted =
          minItems === length ? [body] : [body, body.slice(0, minItems)];

        const rejected = slots
          .slice(0, length)
          .map(({ bad }, index) => body.with(index, bad));

        if (minItems > 0) {
          rejected.push(body.slice(0, minItems - 1));
        }

        if (bounded) {
          rejected.push([...body, null]);
        }

        if (useJsonSchemaRs) {
          const samples = [...accepted, ...rejected];
          assert.deepStrictEqual(
            await validateBatch(array, samples, "4"),
            samples.map((_, index) => index < accepted.length)
          );
        }

        const issues = await check(await generate(array), accepted, rejected);
        expect(issues).toStrictEqual([]);
      })
        .settings({ testCases: 16, seed: 1879 })
        .databaseKey("sta.swagger-array-positions")
        .run();
    }
  );
});
