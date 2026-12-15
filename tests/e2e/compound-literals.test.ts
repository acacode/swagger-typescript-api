import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";
import type * as z from "zod/mini";

import { generateApi, writeFiles } from "../../src/index.ts";
import type { ClientOptions, HttpCase } from "../../src/runtime/fetch.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, pets, schemaVersions } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";

const integer = { type: "integer" };
const int64 = { ...integer, format: "int64" };
const exact = { properties: { n: int64 } };
const record = { type: "object", ...exact };
const constant = { const: { n: 1 } };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const content = { "application/json": { schema: ref("Choice") } };

const schemas = {
  Exact: record,
  Plain: constant,
  Direct: { ...record, ...constant },
  Inline: { ...exact, ...constant },
  Sibling: { ...ref("Plain"), ...record },
  ByRef: { allOf: [ref("Exact"), ref("Plain")] },
  Reverse: { allOf: [constant, ref("Exact")] },
  Keyed: { patternProperties: { "^n": int64 }, ...constant },
  Extra: { additionalProperties: int64, ...constant },
  Remaining: { ...constant, unevaluatedProperties: int64 },
  Tail: { type: "array", const: [1], unevaluatedItems: int64 },
  Inclusive: { ...record, anyOf: [ref("Plain"), { const: { n: 3 } }] },
  Exclusive: { ...record, oneOf: [constant, { const: { n: 3 } }] },
  Separate: {
    ...constant,
    anyOf: [
      { properties: { n: integer } },
      { properties: { n: { format: "int64" } } },
    ],
  },
  Bounded: {
    allOf: [constant, exact, { properties: { n: { ...integer, minimum: 2 } } }],
  },
  Split: {
    allOf: [
      constant,
      { properties: { n: integer } },
      { properties: { n: { format: "int64" } } },
    ],
  },
  Choice: { ...record, enum: [{ n: 1 }, { n: -2 }] },
  Ordinary: { ...constant, properties: { n: integer } },
  OrdinaryEnum: { enum: [{ n: 1 }, { n: -2 }] },
  Nested: {
    type: "array",
    prefixItems: [integer, ref("Exact")],
    items: int64,
    const: [1, { n: 2 }, -3],
  },
  Mixed: {
    properties: { id: integer },
    patternProperties: { "^n": int64 },
    additionalProperties: { items: int64 },
    const: { id: 1, n: 1, rest: [1] },
  },
  Ambiguous: { ...constant, oneOf: [record, { type: "object" }] },
  Conditional: {
    ...constant,
    anyOf: [{ ...record, required: ["missing"] }, { type: "object" }],
  },
  Selected: { ...constant, anyOf: [record, { type: "string" }] },
  Closed: { ...constant, unevaluatedProperties: false },
  ClosedArray: { const: [1], unevaluatedItems: false },
};

interface Client {
  values: {
    save: (input: {
      body: object;
    }) => Promise<HttpCase<string, number, unknown>>;
  };
}

describe.each(schemaVersions)("Compound literals in OpenAPI %s", (openapi) => {
  const source = doc({
    openapi,
    paths: {
      "/values": {
        put: {
          operationId: "save",
          requestBody: { required: true, content },
          responses: { 200: { description: "Saved", content } },
        },
      },
    },
    components: { schemas },
  });

  it("keeps exact leaves in generated models and Fetch calls", async () => {
    const models = `
      type Direct = Assert<Equal<api.Direct["n"], 1n>>;
      type Sibling = Assert<Equal<api.Sibling["n"], 1n>>;
      type ByRef = Assert<Equal<api.ByRef["n"], 1n>>;
      type Plain = Assert<Equal<api.Plain["n"], 1>>;
      type Choice = Assert<Equal<api.Choice["n"], 1n | -2n>>;
      const tuple: api.Nested = [1, { n: 2n }, -3n];
      const mixed: api.Mixed = { id: 1, n: 1n, rest: [1n] };
      type Tail = Assert<Equal<api.Tail[0], 1n>>;
      type Exclusive = Assert<Equal<api.Exclusive["n"], 1n | 3n>>;
      type Remaining = Assert<Equal<api.Remaining["n"], 1n>>;
    `;

    const contracts = await pets({
      source: doc({ openapi, components: { schemas } }),
      client: false,
    });

    await expect(consumerDiagnostics(contracts, models)).resolves.toStrictEqual(
      []
    );

    const diagnostics = await consumerDiagnostics(
      await pets({ source }),
      `${models}
      const save = api.createClient().values.save;
      const reply = await save({ body: { n: -2n } });
      if (reply.match === "200" && reply.body.kind === "decoded") {
        reply.body.data.n satisfies 1n | -2n;
      }
      // @ts-expect-error Only the enumerated values are allowed.
      save({ body: { n: 3n } });
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  async function generate() {
    const directory = await temporaryClientDirectory();
    await writeFiles(await pets({ source }), { directory });

    return await vi.importActual<
      {
        [K in keyof typeof schemas as `${K}Schema`]: z.ZodMiniType;
      } & { createClient: (options: ClientOptions) => Client }
    >(pathToFileURL(join(directory, "index.ts")).href);
  }

  it("converts only leaves with an applicable int64 constraint", async () => {
    const api = await generate();

    const cases: [z.ZodMiniType, bigint[]][] = [
      [api.DirectSchema, [1n]],
      [api.InlineSchema, [1n]],
      [api.SiblingSchema, [1n]],
      [api.ByRefSchema, [1n]],
      [api.ReverseSchema, [1n]],
      [api.KeyedSchema, [1n]],
      [api.ExtraSchema, [1n]],
      [api.SplitSchema, [1n]],
      [api.SelectedSchema, [1n]],
      [api.RemainingSchema, [1n]],
      [api.InclusiveSchema, [1n, 3n]],
      [api.ExclusiveSchema, [1n, 3n]],
      [api.ChoiceSchema, [1n, -2n]],
    ];

    for (const [schema, allowed] of cases) {
      for (const n of [1, 1n, -2, -2n, 0, 3, 3n]) {
        const result = schema.safeParse({ n });

        const expected = allowed.includes(BigInt(n))
          ? { n: BigInt(n) }
          : undefined;

        expect(result.success ? result.data : undefined).toStrictEqual(
          expected
        );
      }
    }

    for (const schema of [
      api.PlainSchema,
      api.OrdinarySchema,
      api.OrdinaryEnumSchema,
      api.ConditionalSchema,
      api.SeparateSchema,
    ]) {
      expect(schema.parse({ n: 1 })).toStrictEqual({ n: 1 });
      expect(schema.safeParse({ n: 1n }).success).toBeFalsy();
    }
  });

  it("preserves adjacent constraints and evaluated locations", async () => {
    const api = await generate();

    for (const schema of [
      api.ClosedSchema,
      api.BoundedSchema,
      api.AmbiguousSchema,
    ]) {
      expect(schema.safeParse({ n: 1 }).success).toBeFalsy();
    }

    expect(api.ClosedArraySchema.safeParse([1]).success).toBeFalsy();
    expect(api.TailSchema.parse([1n])).toStrictEqual([1n]);
    expect(api.NestedSchema.parse([1, { n: 2 }, -3])).toStrictEqual([
      1,
      { n: 2n },
      -3n,
    ]);
    expect(api.MixedSchema.parse({ id: 1, n: 1, rest: [1] })).toStrictEqual({
      id: 1,
      n: 1n,
      rest: [1n],
    });
  });

  it("checks requests before sending and decodes exact replies", async () => {
    const api = await generate();
    const sent: string[] = [];

    const fetch = vi.fn<typeof globalThis.fetch>(async (request) => {
      sent.push(await new Request(request).text());

      return Response.json({ n: -2 });
    });

    const { save } = api.createClient({
      baseUrl: "https://api.example",
      fetch,
    }).values;

    await expect(save({ body: { n: 3n } })).rejects.toThrow(
      "Invalid request body"
    );
    expect(fetch).not.toHaveBeenCalled();
    await expect(save({ body: { n: -2n } })).resolves.toMatchObject({
      body: { kind: "decoded", data: { n: -2n } },
    });
    expect(sent).toStrictEqual(['{"n":-2}']);
  });

  it("diagnoses unsafe int64 leaves through references", async () => {
    const result = await generateApi({
      source: doc({
        openapi,
        paths: {},
        components: {
          schemas: {
            Exact: record,
            Unsafe: { ...ref("Exact"), enum: [{ n: 2 ** 53 }] },
          },
        },
      }),
    });

    expect(result.ok).toBeFalsy();
    expect(result.diagnostics.at(-1)).toMatchObject({
      code: "INPUT_SCHEMA",
      source: { pointer: "/components/schemas/Unsafe" },
    });
  });
});
