import { assert, describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { compileExample, writeClient } from "../consumer.ts";
import { modelSchemas } from "../schema.ts";
import { doc, pets, schemaVersions } from "../support.ts";
import { runExample } from "./process.ts";

const integer = { type: "integer" };
const exact = { ...integer, format: "int64" };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const branch = (key: "then" | "else", schema: Raw) => ({ [key]: schema });

const record = (properties: Raw) => ({
  type: "object",
  required: Object.keys(properties),
  properties,
});

const rows = (items: Raw) => record({ rows: { type: "array", items } });

const batch = () =>
  Array.from({ length: 500 }, (_, a) => ({ a, b: 2, c: 3, d: 4, e: 5 }));

const left = [
  record({ a: exact, b: integer, c: exact }),
  record({ a: integer, b: exact, c: integer }),
];

const right = [
  record({ a: exact, d: integer, e: exact }),
  record({ a: integer, d: exact, e: integer }),
];

const guard = record({ a: integer });
const content = { "application/json": { schema: ref("Row") } };

describe.each(schemaVersions)("OpenAPI %s integer alternatives", (openapi) => {
  it("uses bigint for literals that can only match an int64 alternative", async () => {
    const nil = { type: "null" };

    const measurements = [
      { type: ["integer", "number"], format: "int64" },
      nil,
    ];

    const schemas = {
      Id: exact,
      Count: { const: 1, anyOf: [exact, nil] },
      Conditional: {
        const: 1,
        if: { anyOf: [exact, { const: 2 }] },
        ...branch("then", integer),
      },
      Joined: { const: 1, anyOf: [exact, { const: 2 }], oneOf: [integer, nil] },
      Shared: { const: 1, anyOf: [exact, { ...ref("Id"), minimum: 1 }] },
      Selected: { const: 1, oneOf: [ref("Id"), { const: 2 }] },
      Choice: { enum: [2, 3, null], oneOf: [nil, ref("Id")] },
      Split: {
        enum: [1, 2],
        oneOf: [
          { ...exact, maximum: 1 },
          { ...integer, minimum: 2 },
        ],
      },
      Measured: { enum: [1, 1.5], anyOf: measurements },
      Fraction: { const: 1.5, oneOf: measurements },
      Ordinary: { const: 1, anyOf: [exact, integer] },
      Ambiguous: { const: 1, oneOf: [exact, integer] },
      Row: record({
        count: ref("Count"),
        choice: ref("Choice"),
        conditional: ref("Conditional"),
        joined: ref("Joined"),
      }),
    };

    const source = doc({
      openapi,
      components: { schemas },
      paths: {
        "/rows": {
          post: {
            operationId: "save",
            requestBody: { required: true, content },
            responses: { 200: { description: "Row", content } },
          },
        },
      },
    });

    const directory = await writeClient(await pets({ source }));

    const { stdout } = await runExample(
      directory,
      `
        import assert from "node:assert/strict";
        import { createClient, AmbiguousSchema, FractionSchema, MeasuredSchema, OrdinarySchema,
          SelectedSchema, SharedSchema, SplitSchema } from "./index.ts";
        const { rows } = createClient({
          baseUrl: "https://example.test",
          fetch: async (request) => {
            const data = await request.json();
            assert.deepEqual(data, { count: 1, choice: 2, conditional: 1, joined: 1 });
            return Response.json(data);
          },
        });
        const body = { count: 1n, choice: 2n, conditional: 1n, joined: 1n };
        assert.deepEqual((await rows.save({ body })).body.data, body);
        assert.equal(SelectedSchema.parse(1), 1n);
        assert.equal(SharedSchema.parse(1), 1n);
        assert.equal(SplitSchema.parse(1), 1n);
        assert.equal(SplitSchema.parse(2), 2);
        assert.equal(SplitSchema.safeParse(3).success, false);
        assert.equal(MeasuredSchema.parse(1.5), 1.5);
        assert.equal(FractionSchema.parse(1.5), 1.5);
        assert.equal(OrdinarySchema.parse(1), 1);
        assert.equal(AmbiguousSchema.safeParse(1).success, false);
      `
    );

    expect(stdout).toBe("");
    await compileExample(
      directory,
      `
        type Count = Assert<Equal<api.Count, 1n>>;
        type Conditional = Assert<Equal<api.Conditional, 1n>>;
        type Joined = Assert<Equal<api.Joined, 1n>>;
        type Shared = Assert<Equal<api.Shared, 1n>>;
        type Split = Assert<Equal<api.Split, 1n | 2>>;
        type Measured = Assert<Equal<api.Measured, 1n | 1.5>>;
        type Fraction = Assert<Equal<api.Fraction, 1.5>>;
        type Selected = Assert<Equal<api.Selected, 1n>>;
        type Choice = Assert<Equal<api.Choice, 2n | 3n | null>>;
        type Ordinary = Assert<Equal<api.Ordinary, 1>>;
        type Ambiguous = Assert<Equal<api.Ambiguous, never>>;
      `
    );
  });

  it("prefers a lossless wire representation across ambiguous groups", async () => {
    const schemas = {
      Single: { anyOf: left },
      Open: {
        anyOf: [
          record({ a: exact, b: integer }),
          record({ a: integer, b: exact, c: exact }),
        ],
      },
      Pair: { allOf: [{ anyOf: left }, { anyOf: right }] },
      Reversed: {
        allOf: [{ anyOf: right.toReversed() }, { anyOf: left.toReversed() }],
      },
      Partial: {
        allOf: [
          { anyOf: [record({ a: exact }), true] },
          {
            anyOf: [
              record({ a: integer, c: exact, d: integer }),
              record({ b: exact, c: integer, d: exact }),
            ],
          },
        ],
      },
    };

    const paths = Object.fromEntries(
      Object.keys(schemas).map((name) => {
        const media = { "application/json": { schema: ref(name) } };

        return [
          `/rows/${name}`,
          {
            get: {
              operationId: name.toLowerCase(),
              tags: ["rows"],
              responses: { 200: { description: "Row", content: media } },
            },
          },
        ];
      })
    );

    const source = doc({ openapi, components: { schemas }, paths });
    const directory = await writeClient(await pets({ source }));

    const { stdout } = await runExample(
      directory,
      `
      import assert from "node:assert/strict";
      import { createClient } from "./index.ts";
      let wire;
      const { rows } = createClient({
        baseUrl: "https://example.test",
        fetch: async () => new Response(wire, { headers: { "content-type": "application/json" } }),
      });
      for (const method of [rows.single, rows.pair, rows.reversed]) {
        const single = method === rows.single;
        for (const a of [1, 9007199254740992]) {
          wire = '{"a":' + a + ',"b":9007199254740993,"c":3,"d":4,"e":5}';
          const first = await method();
          assert.deepEqual(first.body.data, {
            a, b: 9007199254740993n, c: 3, d: single ? 4 : 4n, e: 5,
          }, "retain the original digits of b");
        }
        wire = '{"a":9007199254740993,"b":9007199254740993,"c":3,"d":4,"e":5}';
        assert.equal((await method()).body.kind, "invalid");
        wire = '{"a":-9.007199254740993e15,"b":2,"c":3,"d":4,"e":5}';
        const second = await method();
        assert.deepEqual(second.body.data, {
          a: -9007199254740993n, b: 2, c: 3n, d: 4, e: single ? 5 : 5n,
        });
      }
      wire = '{"a":1,"b":2,"c":9007199254740993}';
      const open = await rows.open();
      assert.deepEqual(open.body.data, { a: 1n, b: 2, c: 9007199254740993n });
      wire = '{"a":9007199254740993,"b":9007199254740995,"c":3,"d":4}';
      const partial = await rows.partial();
      assert.deepEqual(partial.body.data, {
        a: 9007199254740993n, b: 9007199254740995n, c: 3, d: 4n,
      });
    `
    );

    expect(stdout).toBe("");
  });

  it("keeps exact wire values when both choices must change together", async () => {
    const schemas = {
      Left: { anyOf: left },
      Right: { anyOf: right },
      Pair: { allOf: [ref("Left"), ref("Right")] },
      Row: { ...guard, allOf: [ref("Pair")], unevaluatedProperties: false },
      Single: { ...guard, anyOf: left },
      Reversed: { ...guard, anyOf: left.toReversed() },
    };

    const source = doc({
      openapi,
      info: { title: "Alternatives", version: "1" },
      components: { schemas },
      paths: {
        "/rows": {
          post: {
            operationId: "save",
            requestBody: { required: true, content },
            responses: { 200: { description: "Saved", content } },
          },
        },
      },
    });

    const directory = await writeClient(await pets({ source }));
    await compileExample(
      directory,
      `
        const ok: api.Row = { a: 1, b: 9007199254740993n, c: 3, d: -9223372036854775808n, e: 5 };
        const wrong = { a: 1, b: 9007199254740992, c: 3n, d: 4, e: 5n };
        const /*TS2322*/bad/*end*/: api.Row = wrong;
        api.createClient().rows.save({ body: ok });
      `
    );

    const { stdout } = await runExample(
      directory,
      `
        import assert from "node:assert/strict";
        import { createClient, RowSchema, SingleSchema, ReversedSchema } from "./index.ts";

        const expected = { a: 1, b: 9007199254740993n, c: 3, d: -9223372036854775808n, e: 5 };
        const wire = '{"a":1,"b":9007199254740993,"c":3,"d":-9223372036854775808,"e":5}';
        const client = createClient({
          baseUrl: "https://example.test",
          fetch: async request => {
            assert.equal(await request.text(), wire);
            return new Response(wire, { headers: { "content-type": "application/json" } });
          },
        });
        const reply = await client.rows.save({ body: expected });
        assert.equal(reply.body.kind, "decoded");
        assert.deepEqual(reply.body.data, expected);
        assert.deepEqual(RowSchema.parse(expected), expected);
        assert.equal(RowSchema.safeParse({ ...expected, extra: 0 }).success, false);

        const raw = Object.freeze({ a: 1, b: 2, c: 3 });
        for (const schema of [SingleSchema, ReversedSchema]) {
          assert.deepEqual(schema.parse(raw), { a: 1, b: 2n, c: 3 });
        }
      `
    );

    expect(stdout).toBe("");
  });

  it("resolves choices across fields and items without touching unrelated accessors", async () => {
    const choices = [rows({ anyOf: left }), rows({ anyOf: right })];

    const models = await modelSchemas(openapi, {
      First: { allOf: [...choices, rows(guard)] },
      Last: { allOf: [rows(guard), ...choices.toReversed()] },
    });

    for (const name of ["FirstSchema", "LastSchema"]) {
      const schema = models[name];
      assert.isDefined(schema);
      let reads = 0;

      const row = Object.freeze({
        a: 1,
        get b() {
          reads += 1;

          return 2;
        },
        c: 3,
        d: 4,
        e: 5,
        get unused() {
          throw new Error("read an unmatched property");
        },
      });

      const expected = { a: 1, b: 2n, c: 3, d: 4n, e: 5 };

      expect(schema.parse({ rows: [row, row] })).toMatchObject({
        rows: [expected, expected],
      });
      expect(reads).toBe(1);
    }
  });

  it("chooses representations by path when two fields share an object", async () => {
    const { PairSchema } = await modelSchemas(openapi, {
      Pair: {
        allOf: [
          record({ x: { anyOf: left }, y: { anyOf: left } }),
          record({ x: guard, y: record({ b: integer }) }),
        ],
      },
    });

    assert.isDefined(PairSchema);
    const row = Object.freeze({ a: 1, b: 2, c: 3 });
    expect(PairSchema.parse({ x: row, y: row })).toStrictEqual({
      x: { a: 1, b: 2n, c: 3 },
      y: { a: 1n, b: 2, c: 3n },
    });
  });

  it("solves repeated choices without revalidating the array per field", async () => {
    const nested = {
      anyOf: [{ anyOf: left }, record({ a: integer, b: integer, c: exact })],
    };

    const { BatchSchema, NestedSchema } = await modelSchemas(openapi, {
      Batch: {
        allOf: [rows({ anyOf: left }), rows({ anyOf: right }), rows(guard)],
      },
      Nested: {
        allOf: [rows(nested), rows(record({ a: integer, b: integer }))],
      },
    });

    assert.isDefined(BatchSchema);
    assert.isDefined(NestedSchema);

    const input = batch();

    expect(BatchSchema.parse({ rows: input })).toStrictEqual({
      rows: input.map((row) => ({ ...row, b: 2n, d: 4n })),
    });
    expect(NestedSchema.parse({ rows: input })).toStrictEqual({
      rows: input.map((row) => ({ ...row, c: 3n })),
    });
  });

  it("solves a choice over the whole array before independent item choices", async () => {
    const group = {
      anyOf: [
        rows(record({ a: integer, d: exact, e: integer })),
        rows(record({ a: integer, d: integer, e: exact })),
      ],
    };

    const items = rows({ anyOf: left });

    const models = await modelSchemas(openapi, {
      First: { allOf: [group, items] },
      Last: { allOf: [items, group] },
    });

    const input = batch();

    for (const name of ["FirstSchema", "LastSchema"]) {
      const schema = models[name];
      assert.isDefined(schema);
      expect(schema.parse({ rows: input })).toStrictEqual({
        rows: input.map((row) => ({ ...row, b: 2n, d: 4n })),
      });
    }
  });

  it("revises an enclosing choice when only the last row contradicts it", async () => {
    const group = {
      anyOf: [
        rows(record({ a: exact, d: integer })),
        rows(record({ a: integer, d: exact })),
      ],
    };

    const items = rows({
      anyOf: [
        record({ last: { const: false }, b: integer, c: exact }),
        record({ last: { const: false }, b: exact, c: integer }),
        record({ last: { const: true }, a: integer, b: integer, c: exact }),
        record({ last: { const: true }, a: integer, b: exact, c: integer }),
      ],
    });

    const { BatchSchema } = await modelSchemas(openapi, {
      Batch: { allOf: [group, items] },
    });

    assert.isDefined(BatchSchema);

    const input = batch().map((row, index, all) => ({
      ...row,
      last: index === all.length - 1,
    }));

    expect(BatchSchema.parse({ rows: input })).toStrictEqual({
      rows: input.map((row) => ({ ...row, c: 3n, d: 4n })),
    });
  });

  it("backtracks across three groups and retains an independent conversion", async () => {
    const first = {
      anyOf: [
        record({ a: exact, b: integer }),
        record({ a: integer, b: exact }),
      ],
    };

    const second = {
      anyOf: [
        record({ b: integer, c: exact }),
        record({ b: exact, c: integer }),
      ],
    };

    const third = {
      anyOf: [
        record({ c: integer, a: exact }),
        record({ c: integer, a: integer }),
      ],
    };

    const extra = { anyOf: [true, record({ extra: exact })] };

    const optional = {
      anyOf: [record({ extra: integer }), record({ extra: exact })],
    };

    const models = await modelSchemas(openapi, {
      Forward: { allOf: [first, second, third, extra] },
      Reverse: { allOf: [extra, third, second, first] },
      Independent: { allOf: [first, second, third, optional] },
      Nested: {
        allOf: [{ anyOf: [false, { allOf: [first, second] }] }, third, extra],
      },
    });

    for (const name of [
      "ForwardSchema",
      "ReverseSchema",
      "IndependentSchema",
      "NestedSchema",
    ]) {
      const schema = models[name];
      assert.isDefined(schema);
      const result = schema.safeParse({ a: 1, b: 2, c: 3, extra: 4 });
      assert.isTrue(result.success, `${name} has a compatible assignment`);
      expect(result.data).toStrictEqual({
        a: 1,
        b: 2n,
        c: 3,
        extra: 4n,
      });
    }
  });

  it("leaves the representation of a conditional literal to the selected arm", async () => {
    const { LiteralSchema } = await modelSchemas(openapi, {
      Literal: {
        ...guard,
        allOf: [{ anyOf: left }, { const: { a: 1, b: 2, c: 3 } }],
      },
    });

    assert.isDefined(LiteralSchema);
    const data = { a: 1, b: 2n, c: 3 };
    expect(LiteralSchema.parse({ ...data, b: 2 })).toStrictEqual(data);
    expect(LiteralSchema.parse(data)).toStrictEqual(data);
    expect(LiteralSchema.safeParse({ ...data, b: 3 }).success).toBeFalsy();
  });

  it("keeps annotations from every original match when choosing a representation", async () => {
    const text = { type: "string" };

    const object = {
      anyOf: [
        record({ a: exact, b: integer, note: text }),
        record({ a: integer, b: exact }),
      ],
      unevaluatedProperties: false,
    };

    const array = {
      anyOf: [
        { type: "array", prefixItems: [exact, integer, text] },
        { type: "array", prefixItems: [integer, exact] },
      ],
      unevaluatedItems: false,
    };

    const { ItemSchema, TupleSchema } = await modelSchemas(openapi, {
      Item: { allOf: [guard, object] },
      Tuple: { allOf: [{ type: "array", prefixItems: [integer] }, array] },
    });

    assert.isDefined(ItemSchema);
    assert.isDefined(TupleSchema);
    expect(ItemSchema.parse({ a: 1, b: 2, note: "ok" })).toStrictEqual({
      a: 1,
      b: 2n,
      note: "ok",
    });
    expect(TupleSchema.parse([1, 2, "ok"])).toStrictEqual([1, 2n, "ok"]);
    expect(ItemSchema.safeParse({ a: 1, b: 2, note: 0 }).success).toBeFalsy();
    expect(TupleSchema.safeParse([1, 2, 0]).success).toBeFalsy();
  });

  it("finds the unique common branch and rejects incompatible choices", async () => {
    const either = {
      anyOf: [
        record({ a: exact, b: integer }),
        record({ a: integer, b: exact }),
      ],
    };

    const models = await modelSchemas(openapi, {
      Common: {
        allOf: [
          either,
          {
            anyOf: [
              record({ a: exact, b: exact }),
              record({ a: integer, b: exact }),
            ],
          },
        ],
      },
      Impossible: {
        allOf: [
          either,
          {
            anyOf: [
              record({ a: exact, b: exact }),
              record({ a: integer, b: integer }),
            ],
          },
        ],
      },
    });

    const raw = Object.freeze({ a: 1, b: 2 });
    expect(models["CommonSchema"]?.parse(raw)).toStrictEqual({ a: 1, b: 2n });
    const impossible = models["ImpossibleSchema"];
    assert.isDefined(impossible);
    expect(impossible.safeParse(raw).success).toBeFalsy();
    expect(models["CommonSchema"]?.parse(raw)).toStrictEqual({ a: 1, b: 2n });
  });
});
