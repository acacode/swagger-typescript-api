import { pathToFileURL } from "node:url";

import { assert, describe, expect, it, vi } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { compileExample, writeClient } from "../consumer.ts";
import { importSchemas, modelSchemas } from "../schema.ts";
import type { FetchMode } from "../support.ts";
import {
  doc,
  fetchModes,
  generateForMode,
  pets,
  schemaVersions,
} from "../support.ts";
import { runExample } from "./process.ts";

const integer = { type: "integer" };
const exact = { ...integer, format: "int64" };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const branch = (key: "then" | "else", schema: Raw) => ({ [key]: schema });

const bySign = (yes: Raw, no: Raw) => ({
  if: { minimum: 0 },
  ...branch("then", yes),
  else: no,
});

const record = (properties: Raw) => ({
  type: "object",
  required: Object.keys(properties),
  properties,
});

const listOf = (items: Raw) => ({ type: "array", items });
const tuple = (first: Raw) => ({ type: "array", prefixItems: [first] });
const idField = (id: Raw) => ({ properties: { id } });

const patternId = (id: Raw) => ({
  type: "object",
  patternProperties: { "^id$": id },
});

const rows = (items: Raw) => record({ rows: listOf(items) });

function nestedDependencies(name: string, width: number, depth: number): Raw {
  const properties = { [name]: exact };

  if (!depth) {
    return { properties };
  }

  return {
    properties,
    dependentSchemas: Object.fromEntries(
      Array.from({ length: width }, (_, index) => [
        `${name}Flag${index}`,
        nestedDependencies(`${name}Id${index}`, width, depth - 1),
      ])
    ),
  };
}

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

async function rowClient(
  openapi: string,
  schemas: Raw,
  mode: FetchMode = "zod"
) {
  return await generateForMode(
    doc({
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
    }),
    mode
  );
}

describe.each(fetchModes)("%s integer projections", (mode) => {
  type Value =
    | bigint
    | boolean
    | null
    | number
    | string
    | Value[]
    | { [key: string]: Value };

  type Save = (
    body: Value,
    token?: string
  ) => Promise<{ sent: string; data: Value }>;

  async function client(Row: Raw, checks = "", models: Raw = {}) {
    const directory = await writeClient(
      await rowClient("3.1.2", { Row, ...models }, mode)
    );

    const path = await compileExample(
      directory,
      `
      ${checks}
      export let requests = 0;
      export async function save(body: api.SaveInput["body"], token?: string) {
        let sent = "";
        const { rows } = api.createClient({
          baseUrl: "https://example.test",
          fetch: async request => {
            requests++;
            sent = await new Request(request).text();
            return new Response(token ?? sent, { headers: { "content-type": "application/json" } });
          },
        });
        const reply = await rows.save({ body });
        if (reply.body.kind !== "decoded") throw new Error(reply.body.kind);
        return { sent, data: reply.body.data };
      }
    `
    );

    return await vi.importActual<{ save: Save; requests: number }>(
      pathToFileURL(path).href
    );
  }

  it("keeps the digits when both conditional branches require int64", async () => {
    const { save } = await client(
      {
        if: { minimum: 0 },
        ...branch("then", { ...exact, minimum: 0 }),
        else: { ...exact, maximum: -1 },
      },
      "type Row = Assert<Equal<api.Row, bigint>>;"
    );

    const id = 9_007_199_254_740_993n;
    await expect(save(id, "9.007199254740993e15")).resolves.toStrictEqual({
      sent: String(id),
      data: id,
    });
    await expect(save(-id)).resolves.toStrictEqual({
      sent: String(-id),
      data: -id,
    });
  });

  it("converts only the selected result of an integer condition", async () => {
    const { save } = await client(
      record({
        signed: { if: { minimum: 0 }, ...branch("then", exact), else: integer },
        even: {
          if: { multipleOf: 2 },
          ...branch("then", exact),
          else: integer,
        },
        fallback: { if: { type: "string" }, else: exact },
        tested: { if: exact, else: { type: "string" } },
        conditional: { if: { const: 42 }, ...branch("then", exact) },
        excluded: { if: integer, ...branch("then", integer), else: false },
      })
    );

    for (const body of [
      {
        signed: -7,
        even: 6n,
        fallback: "ok",
        tested: 1,
        conditional: 5,
        excluded: 2,
      },
      {
        signed: 7n,
        even: 3,
        fallback: 3n,
        tested: 1,
        conditional: 42n,
        excluded: 2,
      },
    ]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it.each([
    ["integer", exact],
    ["number", exact],
    ["integer", { ...exact, minimum: 2 }],
    ["number", { ...exact, minimum: 2 }],
  ] as const)(
    "uses the matching integer representation in a conditional %s branch with %j",
    async (type, wide) => {
      const { save } = await client(
        {
          ...integer,
          if: { anyOf: [wide, { const: 1 }] },
          ...branch("then", { type }),
        },
        "const values: api.Row[] = [1, 2n];"
      );

      for (const [wire, expected] of [
        ["1", 1],
        ["2", 2n],
        ["9007199254740993", 9_007_199_254_740_993n],
        ["9.007199254740993e15", 9_007_199_254_740_993n],
      ] as const) {
        const { data } = await save(1, wire);
        expect(data).toBe(expected);
      }
    }
  );

  it.each(["integer", "number"])(
    "preserves exact digits in %s when a broad integer predicate matches",
    async (type) => {
      const negative = { ...exact, maximum: 0 };
      const positive = { ...integer, minimum: 1 };

      const guarded = (...anyOf: Raw[]) => ({
        ...integer,
        if: { anyOf },
        ...branch("then", { type }),
      });

      const { save } = await client(
        record({
          plain: guarded(negative, integer),
          bounded: guarded(negative, positive),
          literal: guarded(negative, positive, { const: 1 }),
        })
      );

      const id = 9_007_199_254_740_993n;
      const body = { plain: id, bounded: id, literal: id };

      for (const token of ["9007199254740993", "9.007199254740993e15"]) {
        const wire = `{"plain":${token},"bounded":${token},"literal":${token}}`;
        const { data } = await save(body, wire);
        expect(data).toStrictEqual(body);
      }

      for (const literal of [1, 2n]) {
        const row = { plain: 1n, bounded: 1n, literal };
        const { data } = await save(row);
        expect(data).toStrictEqual(row);
      }
    }
  );

  it("allows a literal in then to select its own integer representation", async () => {
    const { save } = await client({
      ...integer,
      if: { anyOf: [exact, integer] },
      ...branch("then", { anyOf: [exact, { const: 1 }] }),
    });

    for (const body of [1, 2n]) {
      const { data } = await save(body);
      expect(data).toBe(body);
    }
  });

  it("lets sibling properties constrain a conditional integer choice", async () => {
    const id = {
      if: { anyOf: [exact, { const: 1 }] },
      ...branch("then", integer),
    };

    const { save } = await client({
      type: "object",
      patternProperties: { "^id": { type: "number" } },
      dependentSchemas: { id: { properties: { id } } },
    });

    const { data } = await save({ id: 2 });
    expect(data).toStrictEqual({ id: 2 });
  });

  it("preserves int64 digits when a dependency also accepts ordinary integers", async () => {
    const { save } = await client({
      ...record({ id: integer }),
      dependentSchemas: { legacy: idField({ anyOf: [exact, integer] }) },
    });

    for (const token of ["9007199254740993", "9.007199254740993e15"]) {
      const { data } = await save(
        { id: 1, legacy: true },
        `{"id":${token},"legacy":true}`
      );

      expect(data).toStrictEqual({ id: 9_007_199_254_740_993n, legacy: true });
    }
  });

  it("keeps a matching literal ordinary when the guard accepts int64", async () => {
    const { save } = await client({
      ...record({ id: integer }),
      if: idField({ anyOf: [exact, integer] }),
      ...branch("then", record({ id: { anyOf: [exact, { const: 1 }] } })),
    });

    const { data } = await save({ id: 1 });
    expect(data).toStrictEqual({ id: 1 });
  });

  it.each(["integer", "number"])(
    "keeps literal and int64 choices through nested %s conditions",
    async (type) => {
      const test = { anyOf: [exact, { const: 1 }] };
      const choices = [{ type }, { type: "null" }];

      const guarded = (arm: Raw) => ({
        ...integer,
        if: test,
        ...branch("then", arm),
      });

      const { save } = await client(
        record({
          nullable: guarded({ type: [type, "null"] }),
          inclusive: guarded({ anyOf: choices }),
          exclusive: guarded({ oneOf: choices }),
          excluded: guarded({ type, not: { const: 3 } }),
          object: {
            ...record({ id: integer }),
            if: { properties: { id: test } },
            ...branch("then", { properties: { id: { type } } }),
          },
          array: {
            ...listOf(integer),
            if: { items: test },
            ...branch("then", { items: { type } }),
          },
        })
      );

      const large = 9_007_199_254_740_993n;

      for (const [token, id] of [
        ["9007199254740993", large],
        ["9.007199254740993e15", large],
        ["1", 1],
        ["2", 2n],
      ] as const) {
        const body = {
          nullable: id,
          inclusive: id,
          exclusive: id,
          excluded: id,
          object: { id },
          array: [id, 1],
        };

        const wire = `{"nullable":${token},"inclusive":${token},"exclusive":${token},"excluded":${token},"object":{"id":${token}},"array":[${token},1]}`;
        const { data } = await save(body, wire);
        expect(data).toStrictEqual(body);
      }
    }
  );

  it("prefers a nested guard literal only when it is the sole inner match", async () => {
    const one = ref("One");

    const guarded = (keyword: "anyOf" | "oneOf", other: Raw) => ({
      ...integer,
      if: { anyOf: [exact, { [keyword]: [one, other] }] },
      ...branch("then", integer),
    });

    const { save } = await client(
      record({
        only: guarded("anyOf", { ...integer, minimum: 2 }),
        both: guarded("anyOf", integer),
        exclusive: guarded("oneOf", { ...exact, minimum: 2 }),
        ambiguous: guarded("oneOf", exact),
      }),
      "",
      { One: { const: 1 } }
    );

    const body = { only: 1, both: 1n, exclusive: 1, ambiguous: 1n };
    const { data } = await save(body);
    expect(data).toStrictEqual(body);
  });

  it("finds the matching numeric arm inside a selected then or else", async () => {
    const wide = { ...exact, minimum: 2 };
    const one = { const: 1 };

    const { save } = await client(
      record({
        positive: {
          ...integer,
          if: { anyOf: [{ if: true, ...branch("then", wide) }, one] },
          ...branch("then", integer),
        },
        negative: {
          ...integer,
          if: { anyOf: [exact, { if: false, else: one }] },
          ...branch("then", integer),
        },
        nested: {
          ...integer,
          if: {
            anyOf: [{ if: wide, ...branch("then", integer), else: false }, one],
          },
          ...branch("then", integer),
        },
      })
    );

    for (const value of [1, 2n, 9_007_199_254_740_993n]) {
      const body = { positive: value, negative: value, nested: value };
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("shares the numeric type with the selected conditional arm", async () => {
    const number = { type: "number" };
    const format = { format: "int64" };

    const { save } = await client(
      record({
        plain: { ...number, ...bySign(exact, number) },
        joined: { allOf: [bySign(exact, integer), number] },
        fixed: { ...number, ...bySign(exact, exact) },
        split: { ...integer, ...bySign(format, integer) },
        nested: { allOf: [integer, bySign({ allOf: [format] }, format)] },
      }),
      `
      type Plain = Assert<Equal<api.Row["plain"], number | bigint>>;
      type Joined = Assert<Equal<api.Row["joined"], number | bigint>>;
      type Fixed = Assert<Equal<api.Row["fixed"], bigint>>;
      type Split = Assert<Equal<api.Row["split"], number | bigint>>;
      type Nested = Assert<Equal<api.Row["nested"], bigint>>;
    `
    );

    const id = 9_007_199_254_740_993n;
    const body = { plain: id, joined: id, fixed: id, split: id, nested: id };

    const sent = `{"plain":${id},"joined":${id},"fixed":${id},"split":${id},"nested":${id}}`;
    const token = sent.replaceAll(String(id), "9.007199254740993e15");

    await expect(save(body, token)).resolves.toStrictEqual({
      sent,
      data: body,
    });

    const negative = {
      plain: -0.5,
      joined: -1,
      fixed: -1n,
      split: -1,
      nested: -1n,
    };

    const { data } = await save(negative);
    expect(data).toStrictEqual(negative);
  });

  it("converts split int64 declarations only when both guards match", async () => {
    const number = { type: "number" };
    const typed = bySign(integer, number);
    const mixed = bySign({ type: ["integer", "number"] }, number);
    const formatted = bySign({ format: "int64" }, number);
    const bounded = { ...formatted, if: { maximum: 3 } };

    const { save } = await client(
      {
        ...record({
          direct: { allOf: [typed, formatted] },
          reverse: ref("Bounded"),
        }),
        allOf: [{ properties: { reverse: mixed } }],
      },
      `
      const body: api.SaveInput["body"] = { direct: 9007199254740993n, reverse: 2n };
      const plain: api.Row = { direct: -1.5, reverse: 4 };
    `,
      { Bounded: bounded }
    );

    for (const body of [
      { direct: 9_007_199_254_740_993n, reverse: 2n },
      { direct: 2n, reverse: 2.5 },
      { direct: 2n, reverse: 4 },
      { direct: -1, reverse: -1 },
      { direct: -1.5, reverse: -1.5 },
    ]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }

    const inactive = await Promise.allSettled([
      save({ direct: -1n, reverse: 2n }),
      save({ direct: 2n, reverse: 4n }),
      save({ direct: 2n, reverse: -1n }),
    ]);

    for (const result of inactive) {
      expect(result).toMatchObject(
        mode === "zod"
          ? { status: "rejected", reason: { message: "Invalid request body" } }
          : { status: "fulfilled" }
      );
    }
  });

  it("projects only shared conditional fields as int64", async () => {
    const number = { type: "number" };

    const conditional = (otherwise: Raw) => ({
      if: { required: ["tag"] },
      ...branch("then", record({ id: exact })),
      else: record({ id: otherwise }),
    });

    const { save } = await client(
      record({
        direct: {
          ...record({ id: integer, count: number }),
          ...conditional(integer),
        },
        joined: { allOf: [ref("Base"), conditional(number)] },
        fixed: { ...record({ id: number }), ...conditional(exact) },
        shared: {
          ...record({ id: number }),
          if: record({ id: exact }),
          ...branch("then", record({ id: integer })),
          else: record({ id: number }),
        },
      }),
      `
      type Direct = Assert<Equal<api.Row["direct"]["id"], number | bigint>>;
      type Count = Assert<Equal<api.Row["direct"]["count"], number>>;
      type Joined = Assert<Equal<api.Row["joined"]["id"], number | bigint>>;
      type Fixed = Assert<Equal<api.Row["fixed"]["id"], bigint>>;
      type Base = Assert<Equal<api.Base["id"], number>>;
      type Shared = Assert<Equal<api.Row["shared"]["id"], number | bigint>>;
    `,
      { Base: record({ id: number }) }
    );

    for (const selected of [
      { tag: "on", id: 9_007_199_254_740_993n },
      { id: 42 },
    ]) {
      const body = {
        direct: { ...selected, count: 7 },
        joined: selected,
        fixed: { id: 42n },
        shared: { id: 42n },
      };

      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("shares a guard format only at array positions projected by then", async () => {
    const head = { type: "array", prefixItems: [exact] };
    const rest = { ...listOf(integer), prefixItems: [{}] };

    const guarded = (test: Raw, result: Raw) => ({
      ...listOf(integer),
      if: test,
      ...branch("then", result),
      else: listOf({ type: "number" }),
    });

    const { save } = await client(
      record({
        all: guarded(listOf(exact), listOf(integer)),
        head: guarded(head, listOf(integer)),
        rest: guarded(listOf(exact), rest),
        disjoint: guarded(head, rest),
        probe: guarded(listOf(exact), { type: "array" }),
        bound: guarded(listOf(exact), listOf({ minimum: 0 })),
      }),
      `
      const row: api.Row = {
        all: [42n], head: [42n, 7], rest: [7, 42n], disjoint: [7, 8], probe: [7], bound: [7],
      };
      type Probe = Assert<Equal<api.Row["probe"][number], number>>;
      type Bound = Assert<Equal<api.Row["bound"][number], number>>;
      type Disjoint = Assert<Equal<api.Row["disjoint"][number], number>>;
    `
    );

    const body = {
      all: [9_007_199_254_740_993n],
      head: [42n, 7],
      rest: [7, 42n],
      disjoint: [7, 8],
      probe: [7],
      bound: [7],
    };

    const { data } = await save(body);
    expect(data).toStrictEqual(body);
  });

  it("keeps non-object int64 results through conditional required fields", async () => {
    const required = { required: ["id"], if: { required: ["flag"] } };
    const hidden = { properties: { id: { writeOnly: true } } };
    const mixed = { type: ["object", "integer"] };
    const selected = { ...mixed, format: "int64" };

    const { save } = await client(
      record({
        positive: {
          ...required,
          ...branch("then", { ...selected, ...hidden }),
        },
        negative: { ...required, ...branch("then", selected), else: hidden },
        nested: {
          ...required,
          ...mixed,
          ...branch("then", { anyOf: [{ type: "object" }, exact] }),
          else: hidden,
        },
      }),
      `
      const row: api.Row = { positive: 42n, negative: 42n, nested: 42n };
      type Numeric = Assert<Equal<Extract<number | bigint, api.Row[keyof api.Row]>, bigint>>;
    `
    );

    const id = 9_007_199_254_740_993n;
    const body = { positive: id, negative: id, nested: id };
    const token = '{"positive":9.007199254740993e15,"negative":42,"nested":42}';
    const { data } = await save(body, token);
    expect(data).toStrictEqual({ positive: id, negative: 42n, nested: 42n });
  });

  it("checks untyped numeric bounds without choosing the representation", async () => {
    const { save } = await client({
      required: ["id"],
      maximum: 42,
      ...bySign(exact, integer),
    });

    for (const body of [42n, -42]) {
      const { data } = await save(body);
      expect(data).toBe(body);
    }

    const over = await save(42n, "43").catch(String);

    expect(over).toStrictEqual(
      mode === "zod" ? "Error: invalid" : { sent: "42", data: 43n }
    );
  });

  it("preserves the ordinary value outside a conditional int64 arm", async () => {
    const format = { format: "int64" };

    const { save } = await client(
      record({
        scalar: { ...integer, if: { minimum: 0 }, ...branch("then", format) },
        item: {
          ...record({ id: integer }),
          if: { required: ["tag"] },
          ...branch("then", record({ id: format })),
        },
        list: {
          type: "array",
          items: { type: "number" },
          minItems: 1,
          if: { minItems: 2 },
          ...branch("then", { prefixItems: [exact] }),
        },
      }),
      `
      type Item = Assert<Equal<api.Row["item"]["id"], number | bigint>>;
      type Entry = Assert<Equal<api.Row["list"][0], number | bigint>>;
      type Tail = Assert<Equal<api.Row["list"][1], number>>;
    `
    );

    for (const body of [
      { scalar: -1, item: { id: 42 }, list: [42] },
      { scalar: 42n, item: { tag: "on", id: 42n }, list: [42n, 7] },
    ]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("does not convert fields used only to select a branch", async () => {
    const { save } = await client({
      if: record({ n: exact }),
      ...branch("then", record({ x: exact })),
      else: record({ n: { type: "number" } }),
      unevaluatedProperties: false,
    });

    const body = { n: 42, x: 4n };
    const { data } = await save(body);
    expect(data).toStrictEqual(body);
  });

  it("prefers int64 for matching numeric alternatives in either order", async () => {
    const number = { type: "number" };
    const positive = { ...integer, minimum: 1 };

    const { save } = await client(
      record({
        direct: listOf({ anyOf: [exact, number] }),
        reverse: listOf({ anyOf: [number, exact] }),
        positive: listOf({ anyOf: [{ ...exact, minimum: 1 }, number] }),
        constrained: { ...positive, anyOf: [positive, ref("Id")] },
        reversed: { ...positive, anyOf: [ref("Id"), positive] },
        split: {
          ...listOf({ anyOf: [integer, number] }),
          anyOf: [listOf({ format: "int64" }), listOf({ type: "boolean" })],
        },
        tested: { anyOf: [{ if: exact }, number] },
        count: integer,
      }),
      `
      type Direct = Assert<Equal<api.Row["direct"][number], bigint | number>>;
      type Split = Assert<Equal<api.Row["split"][number], bigint | number>>;
      type Constrained = Assert<Equal<api.Row["constrained"], bigint | number>>;
      type Count = Assert<Equal<api.Row["count"], number>>;
    `,
      { Id: exact }
    );

    const values = [3.5, 4n, 9_007_199_254_740_993n];

    const body = {
      direct: values,
      reverse: values,
      positive: [-4, 4n],
      constrained: 42n,
      reversed: 42n,
      split: [3.5, 4n],
      tested: 4,
      count: 4,
    };

    const { data } = await save(body);
    expect(data).toStrictEqual(body);
  });

  it("keeps matching numeric literals distinct from broad alternatives", async () => {
    const split = { ...integer, anyOf: [{ format: "int64" }, { const: 2 }] };
    const literal = { anyOf: [integer, { const: 2 }] };
    const number = { type: "number" };
    const format = { anyOf: [{ ...number, format: "int64" }, number] };

    const { save } = await client(
      record({
        split: listOf(split),
        reverse: listOf({ anyOf: [ref("Two"), exact] }),
        listed: listOf({ anyOf: [exact, ref("Small"), integer] }),
        mixed: listOf({ anyOf: [exact, { enum: [2, true] }] }),
        overlapping: {
          anyOf: [{ ...exact, enum: [1, 2] }, ref("Two"), integer],
        },
        nested: { anyOf: [{ anyOf: [integer, ref("Two")] }, exact] },
        named: listOf({ anyOf: [ref("Choice"), exact] }),
        ranged: listOf({
          anyOf: [exact, { anyOf: [{ const: 2 }, { ...integer, minimum: 3 }] }],
        }),
        guarded: { anyOf: [exact, bySign(ref("Two"), integer)] },
        joined: { allOf: [literal, format] },
        swapped: { allOf: [format, literal] },
        forced: { allOf: [exact, split] },
        ordinary: { const: 1, anyOf: [exact, integer] },
      }),
      `
      type Split = Assert<Equal<api.Row["split"][number], bigint | 2>>;
      type Ordinary = Assert<Equal<api.Row["ordinary"], 1>>;
    `,
      {
        Two: { const: 2 },
        Small: { enum: [1, 2, "3"] },
        Choice: { anyOf: [ref("Small"), { type: "boolean" }] },
      }
    );

    const body = {
      split: [2, 3n],
      reverse: [2, 3n],
      listed: [1, 2, 3n, "3"],
      mixed: [2, 3n, true],
      overlapping: 2,
      nested: 2n,
      named: [1, 2, 3n, "3", true],
      ranged: [2, 3n, 9_007_199_254_740_993n],
      guarded: 2n,
      joined: 2n,
      swapped: 2n,
      forced: 2n,
      ordinary: 1,
    };

    const { data } = await save(body);
    expect(data).toStrictEqual(body);
  });

  it("uses only matching intersections to select nested numeric literals", async () => {
    const positive = { ...integer, minimum: 1 };
    const two = ref("Two");

    const small = {
      allOf: [{ anyOf: [{ const: 4 }, positive] }, { maximum: 1 }],
    };

    const excluded = { allOf: [two, { minimum: 3 }] };

    const { save } = await client(
      record({
        literal: listOf({ anyOf: [exact, { anyOf: [two, small] }] }),
        excludedLiteral: listOf({
          anyOf: [{ anyOf: [excluded, positive] }, exact],
        }),
      }),
      `const row: api.Row = { literal: [1n, 2, 3n], excludedLiteral: [1n, 2n, 3n] };`,
      { Two: { const: 2 } }
    );

    const body = { literal: [1n, 2, 3n], excludedLiteral: [1n, 2n, 3n] };
    const { data } = await save(body);
    expect(data).toStrictEqual(body);
  });

  it("allows an ordinary integer only through the alternative that omits the field", async () => {
    const legacy = { required: ["legacy"] };
    const base = record({ id: integer, count: integer });

    const { save } = await client(
      record({
        direct: { ...base, anyOf: [{ properties: { id: exact } }, legacy] },
        joined: { allOf: [ref("Base"), { anyOf: [legacy, ref("Positive")] }] },
        repeated: {
          ...base,
          anyOf: [ref("Positive"), { properties: { id: exact } }],
        },
      }),
      `
      type Direct = Assert<Equal<api.Row["direct"]["id"], number | bigint>>;
      type Joined = Assert<Equal<api.Row["joined"]["id"], number | bigint>>;
      type Repeated = Assert<Equal<api.Row["repeated"]["id"], bigint>>;
      type Count = Assert<Equal<api.Row["direct"]["count"], number>>;
      type Base = Assert<Equal<api.Base["id"], number>>;
      const row = { id: 9007199254740993n, count: 2 };
      const legacy = { id: -1, count: 2, legacy: true };
      const body: api.SaveInput["body"] = { direct: row, joined: legacy, repeated: row };
      const /*TS2322*/missing/*end*/: api.Row["direct"] = { id: 1, count: 2 };
    `,
      {
        Base: base,
        Positive: { properties: { id: { ...exact, minimum: 0 } } },
      }
    );

    const body = {
      direct: { id: 9_007_199_254_740_993n, count: 2 },
      joined: { id: -1, count: 2, legacy: true },
      repeated: { id: 1n, count: 2 },
    };

    const { data } = await save(body);
    expect(data).toStrictEqual(body);
  });

  it("respects literal choices inside matching object and array alternatives", async () => {
    const id = { anyOf: [exact, { const: 1 }] };

    const { save } = await client(
      record({
        row: {
          ...record({ id: integer }),
          anyOf: [{ properties: { id } }, { required: ["legacy"] }],
        },
        values: { ...listOf(integer), anyOf: [{ maxItems: 1 }, { items: id }] },
      }),
      `
      function check(rows: api.Client["rows"]) {
        const values: [1] = [1];
        const project = {toJSON:()=>undefined};
        const callback = ()=>true;
        rows.save({body:{row:{id:1}, values}});
        rows.save({body:{row:{id:2, legacy:null}, values}});
        rows.save({body:{/*TS2322*/row/*end*/:{id:2}, values}});
        rows.save({body:{/*TS2322*/row/*end*/:{id:2, legacy:undefined}, values}});
        rows.save({body:{/*TS2322*/row/*end*/:{id:2, legacy:Symbol()}, values}});
        rows.save({body:{/*TS2322*/row/*end*/:{id:2, legacy:callback}, values}});
        rows.save({body:{/*TS2322*/row/*end*/:{id:2, legacy:project}, values}});
      }
      `
    );

    for (const value of [1, 2n]) {
      const body = { row: { id: value, legacy: true }, values: [value] };
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("keeps a matching literal ahead of an optional numeric fallback", async () => {
    const id = { anyOf: [exact, { const: 1 }] };
    const format = { format: "int64" };

    const { save } = await client(
      record({
        row: {
          ...record({ id }),
          anyOf: [
            { properties: { id: format }, required: ["legacy"] },
            { properties: { id: integer } },
          ],
        },
        list: {
          ...listOf(id),
          anyOf: [
            { items: { allOf: [format] } },
            { maxItems: 1, items: integer },
          ],
        },
      })
    );

    for (const value of [1, 2n]) {
      const body = { row: { id: value, legacy: true }, list: [value] };
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("retains independent conversions when one alternative is unrestricted", async () => {
    const b = { anyOf: [exact, { const: 1 }] };
    const ordinary = { properties: { a: integer, b } };
    const pair = { properties: { a: exact, b } };
    const base = { type: "object", required: ["a", "b"] };

    const { save } = await client(
      record({
        first: { ...base, anyOf: [{}, ordinary, pair] },
        last: { ...base, anyOf: [ordinary, { properties: { a: exact } }, {}] },
      })
    );

    const row = { a: 2n, b: 1 };
    const body = { first: row, last: row };
    const { data } = await save(body);
    expect(data).toStrictEqual(body);
  });

  it.each(["first", "last"])(
    "keeps an independent int64 choice when the wider arm comes %s",
    async (order) => {
      const id = { anyOf: [exact, { const: 1 }] };
      const mixed = { anyOf: [integer, exact] };

      const either = (wide: Raw, other: Raw) => ({
        anyOf: order === "first" ? [wide, other] : [other, wide],
      });

      const { save } = await client(
        record({
          row: {
            ...record({ id }),
            ...either(idField(exact), { required: ["legacy"] }),
          },
          optional: {
            ...record({ id }),
            ...either(
              { ...idField(mixed), required: ["legacy"] },
              { required: ["id"] }
            ),
          },
          list: {
            ...listOf(id),
            ...either({ items: mixed }, { maxItems: 1 }),
          },
          split: {
            ...listOf({ format: "int64" }),
            ...either({ items: integer, maxItems: 1 }, { items: id }),
          },
          guarded: {
            ...record({ id: integer }),
            if: idField(mixed),
            ...branch("then", either(idField(integer), idField(id))),
          },
          repeated: {
            ...record({ id }),
            anyOf: [
              ...either(idField({ anyOf: [exact, exact] }), idField(id)).anyOf,
              {},
            ],
          },
        })
      );

      for (const legacy of [true, false]) {
        const body = {
          row: legacy ? { id: 1n, legacy } : { id: 1n },
          optional: legacy ? { id: 1n, legacy } : { id: 1 },
          list: [1n],
          split: [1n],
          guarded: { id: 1n },
          repeated: { id: 1n },
        };

        const { data } = await save(body);
        expect(data).toStrictEqual(body);
      }
    }
  );

  it("distinguishes a literal field from a wider integer branch", async () => {
    const { save } = await client(
      {
        ...record({ id: integer }),
        anyOf: [
          { properties: { id: exact } },
          { properties: { id: { const: 1 } } },
        ],
      },
      `
      type Id = Assert<Equal<api.Row["id"], bigint | 1>>;
      const body: api.SaveInput["body"] = { id: 42n };
      const wrong: api.SaveInput["body"] = { /*TS2322*/id/*end*/: 42 };
    `
    );

    const { data } = await save({ id: 2n });
    expect(data).toStrictEqual({ id: 2n });
  });

  it.each(["anyOf", "oneOf"])(
    "uses a sibling tag to choose an int64 field in %s",
    async (keyword) => {
      const { save } = await client(
        {
          ...record({ kind: integer, id: integer }),
          [keyword]: [
            record({ kind: { const: 1 }, id: exact }),
            record({ kind: { const: 0 }, id: integer }),
          ],
        },
        `
        type Wide = Extract<api.Row, { kind: 1 }>;
        type Plain = Extract<api.Row, { kind: 0 }>;
        type WideId = Assert<Equal<Wide["id"], bigint>>;
        type PlainId = Assert<Equal<Plain["id"], number>>;
        const wide: api.SaveInput["body"] = { kind: 1, id: 2n };
        const plain: api.SaveInput["body"] = { kind: 0, id: 2 };
      `
      );

      for (const body of [
        { kind: 1, id: 2n },
        { kind: 0, id: 2 },
      ]) {
        const { data } = await save(body);
        expect(data).toStrictEqual(body);
      }
    }
  );

  it("checks sibling types and negated requirements before choosing an integer", async () => {
    const parent = record({ id: integer });
    const flag = { required: ["flag"] };

    const { save } = await client(
      record({
        typed: {
          ...parent,
          anyOf: [
            record({ kind: { type: "string" }, id: exact }),
            record({ kind: integer, id: integer }),
          ],
        },
        negated: {
          ...parent,
          oneOf: [
            { ...flag, ...idField(exact) },
            { not: flag, ...idField(integer) },
          ],
        },
      })
    );

    for (const body of [
      { typed: { kind: "wide", id: 2n }, negated: { flag: true, id: 2n } },
      { typed: { kind: 0, id: 2 }, negated: { id: 2 } },
    ]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("shares an integer across independent branches of open objects", async () => {
    const choice = (id: Raw) => ({
      anyOf: [
        record({ kind: { const: 1 }, id }),
        record({ kind: { const: 0 } }),
      ],
    });

    const { save } = await client(
      record({
        implicit: { type: "object", allOf: [choice(integer), choice(exact)] },
        explicit: {
          type: "object",
          additionalProperties: true,
          allOf: [integer, exact].map((id) => ({
            dependentSchemas: { flag: idField(id) },
          })),
        },
        peers: {
          type: "object",
          dependentSchemas: { left: idField(integer), right: idField(exact) },
        },
      }),
      `
      const row: api.Row["implicit"] = { kind: 1, id: 2n };
      const plain: api.Row["implicit"] = { kind: 0 };
    `
    );

    for (const body of [
      {
        implicit: { kind: 1, id: 2n },
        explicit: { flag: true, id: 2n },
        peers: { left: true, right: true, id: 2n },
      },
      {
        implicit: { kind: 0 },
        explicit: { id: 2 },
        peers: { left: true, id: 2 },
      },
    ]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("shares a typed dictionary with a nested integer declared by a branch", async () => {
    const dictionary = {
      type: "object",
      properties: { flag: { type: "boolean" } },
      additionalProperties: record({ id: integer }),
    };

    const field = { properties: { row: record({ id: exact }) } };

    const { save } = await client(
      record({
        conditional: {
          ...dictionary,
          if: { required: ["flag"] },
          ...branch("then", field),
        },
        dependent: { ...dictionary, dependentSchemas: { flag: field } },
        pattern: {
          type: "object",
          patternProperties: { "^row": record({ id: integer }) },
          if: { required: ["flag"] },
          ...branch("then", {
            patternProperties: {
              "^row": { anyOf: [record({ id: exact }), { type: "null" }] },
            },
          }),
        },
        choice: {
          ...dictionary,
          anyOf: [
            { ...field, required: ["flag"] },
            { not: { required: ["flag"] } },
          ],
        },
      }),
      `
      const row = { flag: true, row: { id: 2n }, other: { id: 3 } };
      const body: api.SaveInput["body"] = { conditional: row, dependent: row, choice: row, pattern: row };
      const plain: api.Row["conditional"] = { row: { id: 2 } };
    `
    );

    for (const value of [
      { flag: true, row: { id: 9_007_199_254_740_993n }, other: { id: 3 } },
      { row: { id: 2 } },
    ]) {
      const body = {
        conditional: value,
        dependent: value,
        choice: value,
        pattern: value,
      };

      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("converts only dictionary entries matched by a selected branch", async () => {
    const pattern = { patternProperties: { "^item": exact } };
    const flag = { type: "boolean" };

    const { save } = await client(
      record({
        named: {
          ...record({ item: integer, other: integer }),
          dependentSchemas: { flag: pattern },
        },
        dynamic: {
          type: "object",
          properties: { flag },
          additionalProperties: integer,
          if: { required: ["flag"] },
          ...branch("then", pattern),
        },
        referenced: {
          type: "object",
          ...ref("Items"),
          dependentSchemas: { flag: pattern },
        },
        split: {
          type: "object",
          properties: { flag },
          patternProperties: { "^item": integer, "^other": integer },
          dependentSchemas: {
            flag: { patternProperties: { "^item": { format: "int64" } } },
          },
        },
        patterned: {
          type: "object",
          properties: { flag },
          patternProperties: { "^item": integer },
          additionalProperties: false,
          oneOf: [
            {
              required: ["flag"],
              properties: { flag },
              additionalProperties: exact,
            },
            { not: { required: ["flag"] } },
          ],
        },
      }),
      `
      type Item = Assert<Equal<api.Row["named"]["item"], number | bigint>>;
      type Other = Assert<Equal<api.Row["named"]["other"], number>>;
      const wide: api.Row["dynamic"] = { flag: true, item: 1n, other: 2 };
      const plain: api.Row["patterned"] = { item: 1 };
    `,
      { Items: { patternProperties: { "^item": integer } } }
    );

    for (const row of [{ flag: true, item: 7n }, { item: 7 }]) {
      const value = { ...row, other: 3 };

      const body = {
        named: value,
        dynamic: value,
        patterned: row,
        split: value,
        referenced: value,
      };

      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("keeps nested numeric alternatives ordinary outside an int64 pattern", async () => {
    const literal = { const: 1 };

    const { save } = await client(
      {
        ...record({
          id: { anyOf: [ref("Amount"), literal] },
          index: { anyOf: [{ allOf: [integer] }, literal] },
        }),
        if: { required: ["wide"] },
        ...branch("then", { patternProperties: { "^i": exact } }),
      },
      `
      type Id = Assert<Equal<api.Row["id"], number | bigint>>;
      type Index = Assert<Equal<api.Row["index"], number | bigint>>;
    `,
      { Amount: ref("Value"), Value: { type: "number" } }
    );

    for (const body of [
      { id: 1.5, index: 1 },
      { wide: true, id: 9_007_199_254_740_993n, index: 1n },
    ]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }

    const inactive = await Promise.allSettled([
      save({ id: 1n, index: 1 }),
      save({ id: 1, index: 1n }),
    ]);

    for (const result of inactive) {
      expect(result).toMatchObject(
        mode === "zod"
          ? { status: "rejected", reason: { message: "Invalid request body" } }
          : { status: "fulfilled", value: { data: { id: 1, index: 1 } } }
      );
    }
  });

  it("keeps independent integer choices outside conditional dictionary keys", async () => {
    const id = { anyOf: [ref("Positive"), ref("NonPositive")] };
    const condition = { required: ["wide"] };
    const pattern = { patternProperties: { d$: exact } };

    const { save } = await client(
      record({
        named: {
          ...record({ id, idx: id }),
          if: condition,
          ...branch("then", pattern),
        },
        dictionary: {
          type: "object",
          patternProperties: { "^id": id },
          if: condition,
          ...branch("then", idField(exact)),
        },
      }),
      `
      type Id = Assert<Equal<api.Row["named"]["id"], number | bigint>>;
      type Other = Assert<Equal<api.Row["named"]["idx"], number | bigint>>;
    `,
      {
        Positive: { ...exact, minimum: 1 },
        NonPositive: { ...integer, maximum: 0 },
      }
    );

    const idx = 9_007_199_254_740_993n;

    for (const row of [
      { id: -1, idx },
      { id: -1n, idx, wide: true },
    ]) {
      const body = { named: row, dictionary: row };
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("combines integer and int64 only on keys covered by both dictionaries", async () => {
    const flag = { type: "boolean" };
    const format = { format: "int64" };
    const base = { type: "object", properties: { flag } };
    const suffix = { patternProperties: { d$: format } };

    const { save } = await client(
      record({
        overlap: {
          ...base,
          patternProperties: {
            "^i": integer,
            "^n": { type: ["integer", "null"] },
          },
          if: { required: ["flag"] },
          ...branch("then", suffix),
        },
        fallback: {
          ...base,
          patternProperties: { "^i": integer },
          dependentSchemas: {
            flag: {
              properties: { flag, item: integer },
              patternProperties: { x$: integer },
              additionalProperties: { ...format, minimum: 0 },
            },
          },
        },
        excluded: {
          type: "object",
          properties: { flag, named: { type: "string" } },
          patternProperties: { "^z": { type: "number" } },
          additionalProperties: integer,
          anyOf: [
            { required: ["flag"], ...suffix },
            { not: { required: ["flag"] } },
          ],
        },
      }),
      `
      const active: api.Row["excluded"] = { flag: true, named: "a", id: 2n, zd: 1.5 };
      const inactive: api.Row["excluded"] = { named: "a", id: 2, zd: 1.5 };
    `
    );

    for (const row of [
      { id: 2 },
      { id: 2n, flag: false },
      { id: 9_007_199_254_740_993n, flag: true },
    ]) {
      const body = {
        overlap: { ...row, idx: 3, zd: 1.5, named: null, other: 4 },
        fallback: { ...row, idx: 3, item: 4, other: "ok" },
        excluded: { ...row, idx: 3, named: "ok", zd: 1.5 },
      };

      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }

    const empty = { overlap: {}, fallback: {}, excluded: {} };

    const token = JSON.stringify({
      ...empty,
      fallback: { id: -1, flag: true },
    });

    const [check] = await Promise.allSettled([save(empty, token)]);

    expect(check).toMatchObject(
      mode === "zod"
        ? { status: "rejected", reason: { message: "invalid" } }
        : { status: "fulfilled" }
    );
  });

  it("combines only independently selected key declarations", async () => {
    const typed = { patternProperties: { "^i": integer } };
    const format = { patternProperties: { d$: { format: "int64" } } };
    const wide = { patternProperties: { d$: exact } };
    const enabled = { required: ["on"] };

    const when = (schema: Raw) => ({
      if: enabled,
      ...branch("then", schema),
    });

    const object = { type: "object" };

    const { save } = await client(
      record({
        reverse: { ...object, ...format, ...when(typed) },
        parent: { ...object, ...typed, ...when(wide) },
        pair: {
          ...object,
          allOf: [when(typed), { dependentSchemas: { flag: format } }],
        },
        named: {
          ...object,
          dependentSchemas: { flag: idField(integer), on: format },
        },
        same: {
          ...object,
          ...when({ patternProperties: { "^i": integer, d$: exact } }),
        },
        all: { ...object, ...when({ allOf: [typed, wide] }) },
      }),
      `
      const active: api.Row["pair"] = { flag: true, on: true, id: 2n, idx: 3 };
      const inactive: api.Row["pair"] = { flag: true, id: "ok", zd: 1.5 };
    `
    );

    for (const row of [
      { id: 2 },
      { on: true, id: 2 },
      { flag: true, id: 2 },
      { on: true, flag: true, id: 2n },
      { on: true, flag: true, id: 9_007_199_254_740_993n },
    ]) {
      const selected = {
        ...row,
        id: row.on === true ? BigInt(row.id) : row.id,
        idx: 3,
      };

      const body = {
        reverse: { ...selected, zd: "ok" },
        parent: selected,
        pair: { ...row, idx: 3, zd: 1.5 },
        named: { ...row, zd: 4 },
        same: selected,
        all: selected,
      };

      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }

    const rest = {
      reverse: {},
      parent: {},
      pair: {},
      named: {},
      same: {},
      all: {},
    };

    const unsafe = 9_007_199_254_740_993n;

    for (const input of [
      { pair: { on: true, id: unsafe } },
      { pair: { on: true, flag: true, idx: unsafe } },
      { parent: { id: unsafe } },
      { parent: { on: true, id: 2n, idx: unsafe } },
    ]) {
      const [check] = await Promise.allSettled([
        save({ ...rest, ...input }, JSON.stringify(rest)),
      ]);

      expect(check).toMatchObject(
        mode === "zod"
          ? { status: "rejected", reason: { message: "Invalid request body" } }
          : { status: "fulfilled" }
      );
    }
  });

  it("shares int64 across projected pattern and dictionary keys", async () => {
    const typed = { type: "object", additionalProperties: integer };
    const wide = { type: "object", additionalProperties: exact };
    const format = { format: "int64" };

    const pattern = { ...patternId(integer), additionalProperties: false };
    const prefix = { ...pattern, patternProperties: { "^x": integer } };

    const { save } = await client(
      record({
        closed: { allOf: [ref("Key"), ref("Wide")] },
        open: { allOf: [typed, patternId(exact)] },
        choice: { allOf: [pattern, { oneOf: [wide, { type: "null" }] }] },
        prefix: {
          allOf: [
            prefix,
            { type: "object", patternProperties: { "^xId$": exact } },
          ],
        },
        dynamic: { allOf: [prefix, wide] },
        exception: {
          allOf: [prefix, { ...wide, properties: { xCount: integer } }],
        },
        ordinary: {
          allOf: [
            pattern,
            { additionalProperties: format },
            { oneOf: [{ type: "object" }, { type: "null" }] },
          ],
        },
        split: {
          allOf: [
            pattern,
            {
              oneOf: [
                { type: "object", additionalProperties: format },
                { type: "null" },
              ],
            },
          ],
        },
        nested: {
          allOf: [
            {
              ...prefix,
              patternProperties: {
                "^i": record({ count: integer, tag: integer }),
              },
            },
            patternId(
              record({ count: { ...format, enum: [1, 2] }, tag: exact })
            ),
          ],
        },
        required: {
          allOf: [typed, { ...patternId(format), required: ["id"] }],
        },
        limited: { allOf: [wide, patternId({ enum: [1, 2] })] },
      }),
      `
      type Request = api.SaveInput["body"];
      type Reply = Extract<api.SaveResult["body"], { kind: "decoded" }>["data"];
      type Closed = Assert<Equal<Request["closed"]["id"], bigint | undefined>>;
      type Open = Assert<Equal<Reply["open"]["id"], bigint | undefined>>;
      type Choice = Assert<Equal<Reply["choice"]["id"], bigint | undefined>>;
      type Prefix = Assert<Equal<Request["prefix"]["xId"], bigint | undefined>>;
      type Dynamic = Assert<Equal<Reply["dynamic"]["xId"], bigint>>;
      type Ordinary = Assert<Equal<Reply["ordinary"]["id"], number | undefined>>;
      type Split = Assert<Equal<Request["split"]["id"], bigint | undefined>>;
      type Row = NonNullable<Reply["nested"]["id"]>;
      type Count = Assert<Equal<Row["count"], 1 | 2>>;
      type Tag = Assert<Equal<Row["tag"], bigint>>;
      type RequiredId = Assert<Equal<Reply["required"]["id"], number>>;
      type Limited = Assert<Equal<Request["limited"]["id"], 1n | 2n | undefined>>;
      const valid: Request["open"] = { id: 1n, other: 2 };
      const mixed: Request["exception"] = { xCount: 2, xId: 1n };
      const nested: Reply["nested"] = { id: { count: 2, tag: 1n } };
      const empty: Reply["closed"] = {};
      const ordinary: api.Key = { id: 1 };
      const wrong: Request["closed"] = { /*TS2322*/id/*end*/: 1 };
      const invalid: Reply["limited"] = { /*TS2322*/id/*end*/: 3n };
    `,
      { Key: pattern, Wide: wide }
    );

    const id = 9_007_199_254_740_993n;

    const body = {
      closed: { id },
      open: { id, other: 2 },
      choice: { id },
      prefix: { xId: id, xCount: 3 },
      dynamic: { xId: id },
      exception: { xId: id, xCount: 2 },
      ordinary: { id: 2 },
      split: { id },
      nested: { id: { count: 2, tag: id } },
      required: { id: 3 },
      limited: { id: 1n },
    };

    const { data } = await save(body);
    expect(data).toStrictEqual(body);
  });

  it("preserves required dictionary keys in either branch order", async () => {
    const required = { type: "object", required: ["id"] };

    const dictionary = {
      ...required,
      patternProperties: { "^id$": integer },
      additionalProperties: false,
    };

    const arms = [idField(exact), idField(integer)];

    const { save } = await client(
      record({
        first: { ...dictionary, anyOf: arms },
        last: { ...dictionary, anyOf: arms.toReversed() },
        unrelated: {
          ...required,
          propertyNames: { minLength: 1 },
          patternProperties: { "^other": integer },
          if: { required: ["flag"] },
          ...branch("then", idField(exact)),
        },
      }),
      `
      type First = Assert<Equal<api.Row["first"]["id"], number>>;
      type Last = Assert<Equal<api.Row["last"]["id"], number>>;
      type Required = Assert<api.Row["unrelated"] extends {id: unknown} ? true : false>;
    `
    );

    const body = { first: { id: 2 }, last: { id: 2 }, unrelated: { id: 2 } };
    const { data } = await save(body);
    expect(data).toStrictEqual(body);

    const missing = Object.keys(body).map(
      async (key) => await save(body, JSON.stringify({ ...body, [key]: {} }))
    );

    const outcomes = await Promise.allSettled(missing);

    const expected =
      mode === "zod"
        ? { status: "rejected", reason: { message: "invalid" } }
        : { status: "fulfilled" };

    for (const outcome of outcomes) {
      expect(outcome).toMatchObject(expected);
    }
  });

  it("uses distinct required keys to select an integer representation", async () => {
    const { save } = await client(
      {
        ...record({ id: integer }),
        anyOf: [
          { required: ["wide"], properties: { id: exact } },
          { required: ["plain"], properties: { id: integer } },
        ],
      },
      `
      type Id = Assert<Equal<api.Row["id"], number | bigint>>;
      const wide: api.SaveInput["body"] = { id: 9007199254740993n, wide: true };
      const plain: api.SaveInput["body"] = { id: 1, plain: true };
      const /*TS2322*/wrong/*end*/: api.SaveInput["body"] = { id: 1, wide: true };
    `
    );

    for (const body of [
      { id: 9_007_199_254_740_993n, wide: true },
      { id: 1, plain: true },
    ]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("keeps ordinary items within a shorter array alternative", async () => {
    const { save } = await client(
      {
        ...listOf(integer),
        anyOf: [{ items: { ...exact, minimum: 0 } }, { maxItems: 1 }],
      },
      `
      type Item = Assert<Equal<api.Row[number], number | bigint>>;
      const ids: api.SaveInput["body"] = [9007199254740993n, 1n];
      const short: api.SaveInput["body"] = [-1];
      const /*TS2322*/wrong/*end*/: api.SaveInput["body"] = [1, 2];
    `
    );

    for (const ids of [[-1], [9_007_199_254_740_993n, 1n]]) {
      const { data } = await save(ids);
      expect(data).toStrictEqual(ids);
    }
  });

  it("uses int64 beyond a shorter integer array alternative", async () => {
    const format = { format: "int64" };

    const { save } = await client(
      record({
        typed: {
          ...listOf(integer),
          anyOf: [{ items: exact }, { items: integer, maxItems: 1 }],
        },
        split: {
          ...listOf(integer),
          anyOf: [{ maxItems: 1 }, { items: format }],
        },
        exclusive: {
          ...listOf(integer),
          oneOf: [{ items: { allOf: [format], minimum: 0 } }, { maxItems: 1 }],
        },
      }),
      `
      const ids: [bigint, bigint] = [9007199254740993n, 1n];
      const values: bigint[] = ids;
      const /*TS2322*/empty/*end*/: api.Row["exclusive"] = [];
      const /*TS2322*/unbounded/*end*/: api.SaveInput["body"]["exclusive"] = values;
      const long: api.SaveInput["body"] = { typed: ids, split: ids, exclusive: ids };
      const short: api.SaveInput["body"] = { typed: [1], split: [1], exclusive: [-1] };
      const /*TS2322*/wrong/*end*/: api.Row["typed"] = [1, 2];
      const /*TS2322*/mixed/*end*/: api.Row["split"] = [1, 2n];
      const plain: api.Row["exclusive"] = [1, /*TS2322*/2/*end*/];
    `
    );

    const [empty] = await Promise.allSettled([
      save({ typed: [1], split: [1], exclusive: [] }),
    ]);

    expect(empty).toMatchObject(
      mode === "zod"
        ? { status: "rejected", reason: { message: "Invalid request body" } }
        : { status: "fulfilled" }
    );

    for (const ids of [
      [1n, 1n],
      [9_007_199_254_740_993n, 1n],
    ]) {
      const body = { typed: ids, split: ids, exclusive: ids };
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }

    const { data } = await save({ typed: [1], split: [1], exclusive: [-1] });
    expect(data).toStrictEqual({ typed: [1n], split: [1n], exclusive: [-1] });
  });

  it("shares int64 with every item when the other arm allows only empty arrays", async () => {
    const { save } = await client(
      {
        ...listOf(integer),
        anyOf: [{ items: exact }, { maxItems: 0 }],
      },
      `
      type Item = Assert<Equal<api.Row[number], bigint>>;
      const ids: api.SaveInput["body"] = [9007199254740993n];
      const empty: api.SaveInput["body"] = [];
      const wrong: api.SaveInput["body"] = [/*TS2322*/1/*end*/];
    `
    );

    for (const ids of [[], [9_007_199_254_740_993n]]) {
      const { data } = await save(ids);
      expect(data).toStrictEqual(ids);
    }
  });

  it("keeps conditional fields when entering a nullable object arm", async () => {
    const nullable = (id: Raw) => ({
      anyOf: [record({ id, ordinary: integer }), { type: "null" }],
    });

    const { save } = await client(
      {
        ...record({ row: nullable(integer) }),
        if: { required: ["flag"] },
        ...branch("then", { properties: { row: nullable(exact) } }),
      },
      `
      type Entry = Exclude<api.Row["row"], null>;
      type Id = Assert<Equal<Entry["id"], bigint | number>>;
      type Ordinary = Assert<Equal<Entry["ordinary"], number>>;
      const wide: api.SaveInput["body"] = { flag: false, row: { id: 2n, ordinary: 3 } };
      const plain: api.SaveInput["body"] = { row: { id: 2, ordinary: 3 } };
      const empty: api.SaveInput["body"] = { row: null };
    `
    );

    for (const body of [
      { flag: false, row: { id: 9_007_199_254_740_993n, ordinary: 3 } },
      { row: { id: 2, ordinary: 3 } },
      { flag: false, row: null },
      { row: null },
    ]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it.each([exact, { format: "int64" }])(
    "matches reordered object arms by a required tag with %j",
    async (id) => {
      const arm = (kind: string, field: Raw) =>
        record({ kind: { const: kind }, id: field });

      const plain = arm("plain", integer);

      const nullable = (field: Raw, reverse: boolean) => {
        const wide = arm("wide", field);
        const oneOf = reverse ? [plain, wide] : [wide, plain];

        return { anyOf: [{ oneOf }, { type: "null" }] };
      };

      const { save } = await client(
        {
          ...record({ row: nullable(integer, false) }),
          if: { required: ["flag"] },
          ...branch("then", {
            properties: { row: nullable(id, true) },
          }),
        },
        `
      type Wide = Extract<api.Row["row"], { kind: "wide" }>;
      type Plain = Extract<api.Row["row"], { kind: "plain" }>;
      type WideId = Assert<Equal<Wide["id"], number | bigint>>;
      type PlainId = Assert<Equal<Plain["id"], number>>;
      const wide: api.SaveInput["body"] = { flag: false, row: { kind: "wide", id: 2n } };
      const wrong: api.SaveInput["body"] = { row: { kind: "plain", /*TS2322*/id/*end*/: 2n } };
    `
      );

      for (const body of [
        { flag: false, row: { kind: "wide", id: 9_007_199_254_740_993n } },
        { flag: true, row: { kind: "plain", id: 3 } },
        { row: { kind: "wide", id: 4 } },
        { flag: false, row: null },
        { row: null },
      ]) {
        const { data } = await save(body);
        expect(data).toStrictEqual(body);
      }
    }
  );

  it("distinguishes required scalar tags from their string forms", async () => {
    const plain = record({
      kind: { enum: ["1", "true", "null"] },
      id: integer,
    });

    const wide = (id: Raw) => record({ kind: { enum: [1, true, null] }, id });

    const { save } = await client(
      {
        ...record({ row: { oneOf: [wide(integer), plain] } }),
        if: { required: ["flag"] },
        ...branch("then", {
          properties: { row: { oneOf: [plain, wide(exact)] } },
        }),
      },
      `
      type Row = api.Row["row"];
      type Wide = Assert<Equal<Extract<Row, { kind: 1 | true | null }>["id"], number | bigint>>;
      type Plain = Assert<Equal<Extract<Row, { kind: string }>["id"], number>>;
      `
    );

    for (const kind of [1, true, null]) {
      for (const body of [
        { flag: true, row: { kind, id: 9_007_199_254_740_993n } },
        { flag: true, row: { kind: String(kind), id: 2 } },
        { row: { kind, id: 3 } },
      ]) {
        const { data } = await save(body);
        expect(data).toStrictEqual(body);
      }
    }
  });

  it("shares split int64 declarations across matching tagged arms", async () => {
    const arm = (kind: string, id: Raw) =>
      record({ kind: { const: kind }, id });

    const format = { format: "int64" };
    const plain = arm("b", integer);
    const ordinary = { oneOf: [arm("a", integer), plain] };

    const { save } = await client({
      ...record({
        across: {
          oneOf: [arm("a", integer), plain, arm("c", { type: "number" })],
        },
        reverse: { oneOf: [arm("a", format), plain] },
      }),
      dependentSchemas: {
        flag: {
          properties: {
            across: {
              anyOf: [
                arm("other", integer),
                record({ kind: { enum: ["a", "b", "c"] }, id: format }),
              ],
            },
            reverse: ordinary,
          },
        },
      },
    });

    const id = 9_007_199_254_740_993n;

    for (const body of [
      { flag: true, across: { kind: "a", id }, reverse: { kind: "a", id } },
      {
        flag: true,
        across: { kind: "b", id: 2n },
        reverse: { kind: "b", id: 3 },
      },
      {
        flag: true,
        across: { kind: "c", id: 2 },
        reverse: { kind: "a", id: 3n },
      },
      { across: { kind: "a", id: 2 }, reverse: { kind: "a", id: 3 } },
    ]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("keeps integers ordinary when every int64 trigger is inactive", async () => {
    const base = { type: "object", ...idField(integer) };
    const flag = { required: ["flag"] };
    const rule = idField(ref("Wide"));
    const dependency = { dependentSchemas: { flag: rule } };

    const { save } = await client(
      record({
        direct: { ...base, ...dependency },
        positive: { ...base, if: ref("Guard"), ...branch("then", rule) },
        negative: { ...base, if: flag, else: rule },
        either: {
          ...base,
          dependentSchemas: { flag: ref("Rule"), other: ref("Rule") },
        },
        dictionary: {
          type: "object",
          additionalProperties: integer,
          properties: { flag: { type: "boolean" } },
          ...dependency,
        },
      }),
      `
      const plain = { id: 1 };
      const wide = { id: 1n };
      const selected = { ...wide, flag: false };
      const direct: api.Row["direct"] = plain;
      const positive: api.Row["positive"] = selected;
      const negative: api.Row["negative"] = wide;
      const other: api.Row["either"] = { ...wide, other: 0 };
      const both: api.Row["either"] = { ...selected, other: 0 };
      const /*TS2322*/missing/*end*/: api.Row["direct"] = wide;
      const /*TS2322*/inactive/*end*/: api.Row["positive"] = wide;
      const /*TS2322*/present/*end*/: api.Row["negative"] = selected;
      const /*TS2322*/neither/*end*/: api.Row["either"] = wide;
      const /*TS2322*/unselected/*end*/: api.Row["dictionary"] = wide;
    `,
      { Guard: flag, Rule: rule, Wide: exact }
    );

    const plain = { id: 1 };
    const wide = { id: 9_007_199_254_740_993n };
    const selected = { ...wide, flag: false };

    for (const body of [
      {
        direct: plain,
        positive: plain,
        negative: wide,
        either: plain,
        dictionary: plain,
      },
      {
        direct: selected,
        positive: selected,
        negative: { ...plain, flag: false },
        either: { ...wide, other: 0 },
        dictionary: selected,
      },
    ]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("selects int64 only when the trigger survives JSON encoding", async () => {
    const base = {
      type: "object",
      properties: { id: integer, flag: { type: "boolean" } },
    };

    const rule = idField(exact);
    const when = { if: { required: ["flag"] } };
    const dependent = { ...base, dependentSchemas: { flag: rule } };

    const { save } = await client(
      {
        ...base,
        properties: { ...base.properties, child: dependent },
        ...when,
        ...branch("then", rule),
      },
      `
      function check(rows: api.Client["rows"]) {
        const wide = { id: 9007199254740993n, flag: undefined };
        const plain = { id: 2, flag: undefined };
        const active = { ...wide, flag: false };
        const selected: api.Row = active;
        const /*TS2375*/inactive/*end*/: api.SaveInput["body"] = wide;
        rows.save({ body: active });
        rows.save({ body: plain });
        rows.save({ body: { child: {} } });
        rows.save({ /*TS2322*/body/*end*/: wide });
        const /*TS2375*/dependent/*end*/: api.Dependent = wide;
        const /*TS2375*/negative/*end*/: api.Negative = plain;
        const /*TS2375*/nested/*end*/: api.Nested = { ...active, other: undefined };
        const omitted = { flag: undefined };
        const /*TS2375*/hidden/*end*/: api.HiddenInput = omitted;
        const open: api.Open = { ...wide, flag: { other: { key: 1 } } };
        const inert: api.Open = { ...wide, flag: { toJSON: "metadata" } };
        const nullable: api.Open = { ...wide, flag: null };
        const dropped = { ...wide, flag: { toJSON: () => undefined } };
        const /*TS2322*/missing/*end*/: api.Open = dropped;
        const callable = { ...wide, flag: () => 1 };
        const /*TS2322*/ignored/*end*/: api.Open = callable;
      }
    `,
      {
        Dependent: dependent,
        Negative: { ...base, ...when, else: rule },
        Nested: {
          ...base,
          properties: { ...base.properties, other: { type: "boolean" } },
          dependentSchemas: { flag: { dependentSchemas: { other: rule } } },
        },
        Hidden: {
          ...base,
          ...when,
          required: ["id"],
          ...branch("then", idField({ readOnly: true })),
        },
        Open: {
          type: "object",
          ...idField(integer),
          ...when,
          ...branch("then", rule),
        },
      }
    );

    for (const body of [
      { id: 2 },
      { id: 9_007_199_254_740_993n, flag: false },
    ]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("omits undefined flags in a nested integer dependency", async () => {
    const flag = { type: "boolean" };

    const { save } = await client(
      {
        type: "object",
        properties: { id: integer, flag, other: flag },
        dependentSchemas: {
          flag: { dependentSchemas: { other: idField(exact) } },
        },
      },
      `
      function check(rows: api.Client["rows"]) {
        const outer = { flag: undefined, other: false };
        const inner = { flag: false, other: undefined };
        rows.save({ body: { id: 2, ...outer } });
        rows.save({ body: { id: 2, ...inner } });
        rows.save({ /*TS2322*/body/*end*/: { id: 2n, ...outer } });
        rows.save({ /*TS2322*/body/*end*/: { id: 2n, ...inner } });
      }
    `
    );

    const body = { id: 2, other: false };
    const { data } = await save(body);
    expect(data).toStrictEqual(body);
  });

  it("requires a visible source for a conditional bigint", async () => {
    const base = { type: "object", ...idField(integer) };
    const flag = { type: "boolean" };

    const dependent = (field: Raw) => ({
      ...base,
      dependentSchemas: { flag: field },
    });

    const split = idField({ format: "int64" });
    const rule = idField(exact);

    const { save } = await client(
      record({
        split: {
          ...base,
          if: { required: ["flag"] },
          ...branch("then", split),
        },
        nested: dependent({ dependentSchemas: { other: rule } }),
        fallback: {
          ...dependent(rule),
          if: { required: ["other"] },
          ...branch("then", {
            properties: { flag, other: flag },
            additionalProperties: exact,
          }),
        },
        read: dependent(idField({ ...exact, readOnly: true })),
        write: dependent(idField({ ...exact, writeOnly: true })),
      }),
      `
      type Input = api.SaveInput["body"];
      const wide = { id: 1n };
      const selected = { ...wide, flag: false };
      const other = { ...wide, other: false };
      const split: Input["split"] = { flag: false, id: 1 };
      const nested: api.Row["nested"] = { ...selected, other: false };
      const dictionary: api.Row["fallback"] = other;
      const read: api.Row["read"] = selected;
      const write: Input["write"] = selected;
      const /*TS2322*/plain/*end*/: Input["split"] = wide;
      const /*TS2322*/outer/*end*/: api.Row["nested"] = selected;
      const /*TS2322*/inner/*end*/: Input["nested"] = other;
      const /*TS2322*/neither/*end*/: api.Row["fallback"] = wide;
      const /*TS2322*/hiddenInput/*end*/: Input["read"] = selected;
      const /*TS2322*/hiddenOutput/*end*/: api.Row["write"] = wide;
    `
    );

    const plain = { id: 1 };
    const wide = { id: 9_007_199_254_740_993n };
    const selected = { ...wide, flag: false };

    const body = {
      split: selected,
      nested: { ...selected, other: false },
      fallback: { ...wide, other: false },
      read: plain,
      write: plain,
    };

    const { data } = await save(body);
    expect(data).toStrictEqual(body);
  });

  it("widens only the numeric arm when a dependency can require int64", async () => {
    const { save } = await client(
      {
        ...record({
          nullable: { anyOf: [integer, { type: "null" }] },
          labelled: { oneOf: [integer, { type: "string" }] },
        }),
        dependentSchemas: {
          flag: { properties: { nullable: exact, labelled: exact } },
        },
      },
      `
      type Nullable = Assert<Equal<api.Row["nullable"], number | bigint | null>>;
      type Labelled = Assert<Equal<api.Row["labelled"], number | bigint | string>>;
      const ordinary: api.Row = { nullable: null, labelled: "x" };
      const plain = { nullable: 1n, labelled: "x" };
      const labelled = { nullable: null, labelled: 2n };
      const /*TS2322*/absent/*end*/: api.Row = plain;
      const /*TS2322*/missing/*end*/: api.Row = labelled;
      const body: api.SaveInput["body"] = { nullable: 2n, labelled: 1n, flag: true };
    `
    );

    const id = 9_007_199_254_740_993n;

    for (const body of [
      { nullable: 1, labelled: 2 },
      { nullable: null, labelled: "x" },
      { nullable: id, labelled: id, flag: true },
    ]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it.each([
    [8, 1],
    [2, 3],
  ])(
    "keeps active int64 fields across large nested dependencies (%i by %i)",
    async (width, depth) => {
      const { save } = await client(
        {
          type: "object",
          properties: { left: integer, right: integer },
          dependentSchemas: {
            a: nestedDependencies("left", width, depth),
            b: nestedDependencies("right", width, depth),
          },
        },
        `
          const ordinary: api.Row = { left: 1, right: 2 };
          const active = { a: false, left: 1n, leftFlag0: true };
          const selected: api.SaveInput["body"] = { ...active, leftId0: 2n, right: 3 };
          const plain = { a: false, left: 1 };
          const nested = { ...active, leftId0: 2 };
          const sibling = { b: false, rightFlag0: true, rightId0: 2 };
          const wide = { right: 1n };
          const /*TS2322*/wrongOuter/*end*/: api.Row = plain;
          const /*TS2322*/wrongInner/*end*/: api.SaveInput["body"] = nested;
          const /*TS2322*/wrongSibling/*end*/: api.Row = sibling;
          const /*TS2322*/inactive/*end*/: api.Row = wide;
        `
      );

      const id = 9_007_199_254_740_993n;
      const last = width - 1;

      const body = {
        a: false,
        left: id,
        [`leftFlag${last}`]: true,
        [`leftId${last}`]: id,
        right: 2,
      };

      await expect(save(body)).resolves.toStrictEqual({
        sent: `{"a":false,"left":${id},"leftFlag${last}":true,"leftId${last}":${id},"right":2}`,
        data: body,
      });
    }
  );

  it("keeps nested integer choices conditional when their trigger is required", async () => {
    const trigger = { required: ["flag"] };

    const { save } = await client(
      record({
        dependent: {
          ...record({ flag: { type: "boolean" }, id: integer, count: integer }),
          dependentSchemas: {
            flag: {
              properties: { count: { format: "int64" } },
              oneOf: [
                record({ kind: { const: "wide" }, id: { format: "int64" } }),
                record({ kind: { const: "plain" }, id: integer }),
              ],
            },
          },
        },
        conditional: {
          ...record({ id: integer }),
          oneOf: [
            { ...trigger, if: trigger, ...branch("then", idField(exact)) },
            { not: trigger },
          ],
        },
      }),
      `
      type Dependent = api.Row["dependent"];
      type Wide = Extract<Dependent, { kind: "wide" }>;
      type Plain = Extract<Dependent, { kind: "plain" }>;
      type WideId = Assert<Equal<Wide["id"], bigint>>;
      type PlainId = Assert<Equal<Plain["id"], number>>;
      type Count = Assert<Equal<Dependent["count"], bigint>>;
      const /*TS2322*/missing/*end*/: Dependent = { kind: "wide", id: 2n, count: 1n };
      const body: api.SaveInput["body"] = {
        dependent: { flag: false, kind: "wide", id: 2n, count: 1n },
        conditional: { flag: false, id: 2n },
      };
    `
    );

    const id = 9_007_199_254_740_993n;

    const wide = {
      dependent: { flag: false, kind: "wide", id, count: 1n },
      conditional: { flag: false, id },
    };

    await expect(save(wide)).resolves.toStrictEqual({
      sent: '{"dependent":{"flag":false,"kind":"wide","id":9007199254740993,"count":1},"conditional":{"flag":false,"id":9007199254740993}}',
      data: wide,
    });

    const plain = {
      dependent: { flag: true, kind: "plain", id: 2, count: 1n },
      conditional: { id: 2 },
    };

    const { data } = await save(plain);
    expect(data).toStrictEqual(plain);
  });

  it("shares a tagged int64 choice with nested integer guards", async () => {
    const arm = (kind: string, id: Raw) =>
      record({ kind: { const: kind }, id });

    const plain = arm("plain", integer);
    const tagged = { oneOf: [arm("wide", integer), plain] };
    const choice = { oneOf: [plain, arm("wide", exact)] };

    const { save } = await client(
      {
        ...record({
          direct: tagged,
          referenced: { type: "object", ...ref("Tagged") },
          conditional: {
            ...tagged,
            if: { properties: { kind: { const: "wide" } } },
            ...branch("then", idField(integer)),
          },
          dependent: {
            ...record({ id: integer }),
            dependentSchemas: { kind: idField(integer) },
          },
          guarded: {
            oneOf: [
              { required: ["kind"], ...idField(integer) },
              { not: { required: ["kind"] } },
            ],
          },
        }),
        if: { required: ["flag"] },
        ...branch("then", {
          properties: {
            direct: idField(exact),
            referenced: choice,
            conditional: choice,
            dependent: choice,
            guarded: choice,
          },
        }),
      },
      `
      type Plain = Extract<api.Row["conditional"], { kind: "plain" }>;
      type PlainId = Assert<Equal<Plain["id"], number>>;
      type Referenced = Extract<api.Row["referenced"], { kind: "plain" }>;
      type ReferencedId = Assert<Equal<Referenced["id"], number>>;
      const row = { kind: "wide", id: 2n } as const;
      const body: api.SaveInput["body"] = {
        flag: true, conditional: row, dependent: row, guarded: row, direct: row, referenced: row,
      };
      function check(rows: api.Client["rows"]) {
        const attached = Object.assign([], row);
        rows.save({ body: { ...body, conditional: row } });
        rows.save({ body: { ...body, /*TS2322*/conditional/*end*/: attached } });
      }
    `,
      { Tagged: { ...tagged, additionalProperties: true } }
    );

    const ordinary = { kind: "plain", id: 3 };
    const inactive = { kind: "wide", id: 4 };

    for (const body of [
      ...[2n, 9_007_199_254_740_993n].map((id) => {
        const row = { kind: "wide", id };

        return {
          flag: true,
          conditional: row,
          dependent: row,
          guarded: row,
          direct: row,
          referenced: row,
        };
      }),
      {
        flag: true,
        conditional: ordinary,
        dependent: ordinary,
        guarded: ordinary,
        direct: { kind: "plain", id: 3n },
        referenced: ordinary,
      },
      {
        conditional: inactive,
        dependent: inactive,
        guarded: {},
        direct: inactive,
        referenced: inactive,
      },
    ]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("applies an int64 dependency when its trigger is required", async () => {
    const { save } = await client(
      {
        ...record({ id: integer }),
        dependentSchemas: { id: { properties: { id: { format: "int64" } } } },
      },
      `
      type Id = Assert<Equal<api.Row["id"], bigint>>;
      const body: api.SaveInput["body"] = { id: 9007199254740993n };
      const wrong: api.SaveInput["body"] = { /*TS2322*/id/*end*/: 1 };
    `
    );

    const body = { id: 9_007_199_254_740_993n };
    await expect(save(body)).resolves.toStrictEqual({
      sent: '{"id":9007199254740993}',
      data: body,
    });
  });

  it("preserves numeric literals when a container branch selects int64", async () => {
    const listed = { enum: [1, 2] };
    const fixed = { const: 1 };
    const wide = { properties: { id: exact } };

    const { save } = await client(
      record({
        dependent: {
          ...record({ id: fixed, count: listed }),
          dependentSchemas: {
            legacy: {
              properties: { id: exact, count: { ...exact, minimum: 2 } },
            },
          },
        },
        choice: {
          ...record({ id: ref("Listed") }),
          anyOf: [wide, { required: ["legacy"] }],
        },
        values: {
          ...listOf(listed),
          anyOf: [{ items: exact }, { maxItems: 0 }],
        },
        plain: ref("Listed"),
      }),
      `
      type Id = Assert<Equal<api.Row["dependent"]["id"], 1 | 1n>>;
      type Count = Assert<Equal<api.Row["dependent"]["count"], 1 | 2 | 2n>>;
      type Choice = Assert<Equal<api.Row["choice"]["id"], 1 | 1n | 2 | 2n>>;
      type Item = Assert<Equal<api.Row["values"][number], 1n | 2n>>;
      type Plain = Assert<Equal<api.Row["plain"], 1 | 2>>;
      const body: api.SaveInput["body"] = {
        dependent: { id: 1n, count: 2n, legacy: true },
        choice: { id: 1n }, values: [1n, 2n], plain: 1,
      };
      const wrong: api.Row["dependent"] = { /*TS2322*/id/*end*/: 2n, count: 2 };
      const /*TS2322*/missing/*end*/: api.Row["choice"] = { id: 1 };
      const other: api.Row["values"] = [/*TS2322*/3n/*end*/];
    `,
      { Listed: listed }
    );

    for (const body of [
      {
        dependent: { id: 1n, count: 2n, legacy: true },
        choice: { id: 1n },
        values: [1n, 2n],
        plain: 1,
      },
      {
        dependent: { id: 1, count: 1 },
        choice: { id: 2n, legacy: true },
        values: [],
        plain: 2,
      },
    ]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("shares int64 between a single array choice and sibling items", async () => {
    const plain = listOf(integer);
    const text = listOf({ type: "string" });
    const choice = { anyOf: [listOf(exact), text] };

    const { save } = await client(
      record({
        parent: { ...plain, ...choice },
        joined: { allOf: [choice, plain] },
        implicit: { items: integer, anyOf: [listOf(exact), integer] },
        words: { ...text, ...choice },
      }),
      `
      const ids = [9007199254740993n, 1n];
      const body: api.SaveInput["body"] = { parent: ids, joined: ids, implicit: ids, words: ["ok"] };
      const scalar: api.SaveInput["body"] = { ...body, implicit: 7 };
    `
    );

    const ids = [9_007_199_254_740_993n, 1n];
    const body = { parent: ids, joined: ids, implicit: ids, words: ["ok"] };
    await expect(save(body)).resolves.toStrictEqual({
      sent: '{"parent":[9007199254740993,1],"joined":[9007199254740993,1],"implicit":[9007199254740993,1],"words":["ok"]}',
      data: body,
    });

    const scalar = { ...body, implicit: 7 };
    const { data } = await save(scalar);
    expect(data).toStrictEqual(scalar);
  });

  it("applies the parent integer type to a named array's int64 format", async () => {
    const format = { format: "int64" };
    const numeric = { type: "number" };
    const text = { type: "string" };
    const mixed = (item: Raw) => ({ anyOf: [item, text] });

    const choice = (name: string) => ({
      ...listOf(integer),
      anyOf: [ref(name), listOf(text)],
    });

    const { save } = await client(
      record({
        direct: choice("Direct"),
        split: choice("Split"),
        mixed: {
          ...listOf(mixed(integer)),
          anyOf: [ref("Mixed"), listOf({ type: "boolean" })],
        },
      }),
      `
      const ids = [9007199254740993n];
      const body: api.SaveInput["body"] = { direct: ids, split: ids, mixed: ["ok", ...ids] };
      type Direct = Assert<Equal<api.Row["direct"][number], bigint>>;
      type Split = Assert<Equal<api.Row["split"][number], bigint>>;
      type Mixed = Assert<Equal<api.Row["mixed"][number], bigint | string>>;
      type Ordinary = Assert<Equal<api.Direct[number], number>>;
    `,
      {
        Direct: listOf({ ...numeric, ...format }),
        Split: listOf({ allOf: [numeric, format] }),
        Mixed: listOf({ allOf: [mixed(numeric), format] }),
      }
    );

    const ids = [9_007_199_254_740_993n];
    const body = { direct: ids, split: ids, mixed: ["ok", ...ids] };
    await expect(save(body)).resolves.toStrictEqual({
      sent: '{"direct":[9007199254740993],"split":[9007199254740993],"mixed":["ok",9007199254740993]}',
      data: body,
    });
  });

  it("shares int64 when every numeric alternative requires an integer", async () => {
    const counts = { anyOf: [integer, { ...integer, minimum: 1 }] };
    const formatted = { type: "number", format: "int64" };
    const text = { type: "string" };
    const mixed = { anyOf: [formatted, text] };

    const { save } = await client(
      record({
        arrays: { allOf: [listOf(counts), listOf(formatted)] },
        joined: listOf({ allOf: [formatted, counts] }),
        chosen: {
          ...listOf(counts),
          anyOf: [listOf(mixed), listOf({ type: "boolean" })],
        },
        words: listOf({ allOf: [{ anyOf: [integer, text] }, mixed] }),
      }),
      `
      const ids = [9007199254740993n, 4n];
      const body: api.SaveInput["body"] = { arrays: ids, joined: ids, chosen: ids, words: [...ids, "ok"] };
      type Arrays = Assert<Equal<api.Row["arrays"][number], bigint>>;
      type Joined = Assert<Equal<api.Row["joined"][number], bigint>>;
      type Chosen = Assert<Equal<api.Row["chosen"][number], bigint>>;
      type Words = Assert<Equal<api.Row["words"][number], bigint | string>>;
    `
    );

    const ids = [9_007_199_254_740_993n, 4n];

    const body = {
      arrays: ids,
      joined: ids,
      chosen: ids,
      words: [...ids, "ok"],
    };

    const { data } = await save(body);
    expect(data).toStrictEqual(body);
  });

  it("keeps fractions and exact integers when numeric alternatives overlap", async () => {
    const numeric = { type: "number" };

    const { save } = await client(
      {
        ...listOf({ anyOf: [integer, numeric] }),
        anyOf: [
          listOf({ ...numeric, format: "int64" }),
          listOf({ type: "boolean" }),
        ],
      },
      `
      const ordinary: api.SaveInput["body"] = [3.5, 4];
      const exact: api.SaveInput["body"] = [3.5, 9007199254740993n];
      type Item = Assert<Equal<api.Row[number], number | bigint>>;
    `
    );

    const body = [3.5, 9_007_199_254_740_993n];
    await expect(save(body)).resolves.toStrictEqual({
      sent: "[3.5,9007199254740993]",
      data: body,
    });
  });

  it("keeps ordinary numbers outside the matching integer branch", async () => {
    const numeric = { type: "number" };
    const counts = { anyOf: [{ ...integer, minimum: 1 }, numeric] };
    const formats = { anyOf: [{ ...numeric, format: "int64" }, numeric] };

    const { save } = await client(
      {
        ...listOf(formats),
        anyOf: [listOf(counts), listOf({ type: "boolean" })],
      },
      `
      const values: api.SaveInput["body"] = [-4, 3.5, 9007199254740993n];
      type Item = Assert<Equal<api.Row[number], number | bigint>>;
    `
    );

    const body = [-4, 3.5, 9_007_199_254_740_993n];
    await expect(save(body)).resolves.toStrictEqual({
      sent: "[-4,3.5,9007199254740993]",
      data: body,
    });
    await expect(save(body, "[-9007199254740993]")).rejects.toThrow("invalid");
  });

  it("keeps fractions in a numeric type list or choice under a formatted array alternative", async () => {
    const numeric = { type: "number" };

    const choice = (items: Raw, type: Raw) => ({
      allOf: [
        { anyOf: [listOf(items), listOf({ type: "boolean" })] },
        {
          anyOf: [
            listOf({ ...type, format: "int64", minimum: 1 }),
            listOf({ ...numeric, maximum: 0 }),
          ],
        },
      ],
    });

    const { save } = await client(
      record({
        listed: choice({ type: ["integer", "number"] }, {}),
        chosen: choice({ anyOf: [integer, numeric] }, numeric),
        explicit: choice({ anyOf: [integer, numeric] }, integer),
      }),
      `
      const fraction: api.SaveInput["body"] = { listed: [1.5], chosen: [1.5], explicit: [-1] };
      const ids = [1.5, 9007199254740993n];
      const row: api.Row = { listed: ids, chosen: ids, explicit: [1n] };
    `
    );

    const ids = [1.5, 9_007_199_254_740_993n];

    for (const body of [
      { listed: [1.5], chosen: [1.5], explicit: [-1] },
      { listed: ids, chosen: ids, explicit: [1n] },
      { listed: [true], chosen: [-1], explicit: [-1.5] },
    ]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("requires a matching integer for each formatted array item", async () => {
    const numeric = { type: "number" };
    const formatted = { ...numeric, format: "int64" };

    const counts = (bounds: Raw) =>
      listOf({ anyOf: [{ ...integer, ...bounds }, numeric] });

    const api = await client(
      record({
        inactive: {
          allOf: [
            counts({ maximum: 0 }),
            {
              anyOf: [
                listOf({ ...formatted, minimum: 1 }),
                listOf({ ...numeric, maximum: 0 }),
              ],
            },
          ],
        },
        conditional: {
          allOf: [
            counts({ minimum: 1 }),
            { anyOf: [listOf(formatted), listOf(numeric)] },
          ],
        },
      }),
      `
      const mixed: api.SaveInput["body"] = { inactive: [1], conditional: [-1, 9007199254740993n] };
      const fractions: api.Row = { inactive: [1.5], conditional: [1.5, 9007199254740993n] };
    `
    );

    const id = 9_007_199_254_740_993n;

    const invalid = mode === "zod" ? [1n, id] : [];

    for (const bad of invalid) {
      await expect(
        api.save({ inactive: [bad], conditional: [-1] })
      ).rejects.toThrow("Invalid request body");
      await expect(
        api.save({ inactive: [1], conditional: [-bad, id] })
      ).rejects.toThrow("Invalid request body");
    }

    expect(api.requests).toBe(0);

    const body = { inactive: [1], conditional: [-1, id] };
    await expect(api.save(body)).resolves.toStrictEqual({
      sent: '{"inactive":[1],"conditional":[-1,9007199254740993]}',
      data: body,
    });

    const fractions = { inactive: [1.5], conditional: [1.5, id] };
    const { data } = await api.save(fractions);
    expect(data).toStrictEqual(fractions);

    for (const token of [
      '{"inactive":[9007199254740993],"conditional":[-1]}',
      '{"inactive":[1],"conditional":[-9007199254740993,9007199254740993]}',
    ]) {
      await expect(api.save(body, token)).rejects.toThrow("invalid");
    }
  });

  it("applies the parent int64 format to integer array alternatives", async () => {
    const numeric = { type: "number", format: "int64" };
    const text = { type: "string" };
    const flags = listOf({ type: "boolean" });
    const counts = listOf(integer);

    const { save } = await client(
      record({
        direct: { ...listOf(numeric), anyOf: [counts, flags] },
        named: {
          ...listOf({ anyOf: [numeric, text] }),
          oneOf: [ref("Counts"), listOf(text)],
        },
        fractions: {
          ...listOf(numeric),
          anyOf: [listOf({ type: ["number", "integer"] }), flags],
        },
        ordinary: {
          ...listOf(numeric),
          anyOf: [listOf({ type: "number" }), flags],
        },
      }),
      `
      const ids: [bigint, bigint] = [9007199254740993n, 4n];
      const values: bigint[] = ids;
      const /*TS2322*/empty/*end*/: api.Row["named"] = [];
      const /*TS2322*/unbounded/*end*/: api.SaveInput["body"]["named"] = values;
      const body: api.SaveInput["body"] = { direct: ids, named: ids, fractions: [3.5, ...ids], ordinary: [3.5, 4] };
      type Direct = Assert<Equal<api.Row["direct"][number], bigint>>;
      type Named = Assert<Equal<api.Row["named"][number], bigint | string>>;
      type Fractions = Assert<Equal<api.Row["fractions"][number], bigint | number>>;
      type Ordinary = Assert<Equal<api.Row["ordinary"][number], number>>;
      type Counts = Assert<Equal<api.Counts[number], number>>;
    `,
      { Counts: counts }
    );

    const ids = [9_007_199_254_740_993n, 4n];

    const body = {
      direct: ids,
      named: ids,
      fractions: [3.5, ...ids],
      ordinary: [3.5, 4],
    };

    const [empty] = await Promise.allSettled([save({ ...body, named: [] })]);
    expect(empty).toMatchObject(
      mode === "zod"
        ? { status: "rejected", reason: { message: "Invalid request body" } }
        : { status: "fulfilled" }
    );

    await expect(save(body)).resolves.toStrictEqual({
      sent: '{"direct":[9007199254740993,4],"named":[9007199254740993,4],"fractions":[3.5,9007199254740993,4],"ordinary":[3.5,4]}',
      data: body,
    });

    const words = { ...body, named: ["ok"] };
    const { data } = await save(words);
    expect(data).toStrictEqual(words);
  });

  it("shares the parent int64 format across repeated array references", async () => {
    const counts = ref("Counts");
    const flags = listOf({ type: "boolean" });
    const items = listOf({ type: "number", format: "int64" });

    const { save } = await client(
      { ...items, anyOf: [counts, flags, counts] },
      "type Item = Assert<Equal<api.Row[number], bigint>>;",
      { Counts: listOf(integer) }
    );

    const ids = [9_007_199_254_740_993n, 4n];
    await expect(save(ids)).resolves.toStrictEqual({
      sent: "[9007199254740993,4]",
      data: ids,
    });
  });

  it("rejects incompatible integer representations across matched groups", async () => {
    const either = {
      anyOf: [
        record({ a: exact, b: integer }),
        record({ a: integer, b: exact }),
      ],
    };

    const plain = record({ a: integer, b: integer });
    const both = record({ a: exact, b: exact });

    for (const sibling of [plain, { anyOf: [plain, both] }]) {
      const { save } = await client({
        anyOf: [{ type: "string" }, { allOf: [either, sibling] }],
      });

      await expect(save("ok", '{"a":1,"b":2}')).rejects.toThrow("invalid");
    }
  });

  it("rejects a dependency that conflicts with the only matching integer branch", async () => {
    const first = { properties: { a: exact, b: integer, kind: { const: 1 } } };
    const second = { properties: { a: integer, b: exact, kind: { const: 0 } } };

    const dependency = {
      dependentSchemas: { flag: { properties: { a: exact } } },
    };

    const conditional = {
      if: { properties: { kind: { const: 1 } } },
      ...branch("then", first),
      else: second,
    };

    for (const allOf of [
      [{ anyOf: [first, second] }, dependency],
      [dependency, conditional],
      [ref("Dependency"), { anyOf: [second, first] }],
      [
        { anyOf: [first, second] },
        {
          if: { required: ["flag"] },
          ...branch("then", dependency.dependentSchemas.flag),
        },
      ],
    ]) {
      const { save } = await client(
        { type: "object", required: ["a", "b"], allOf },
        `
        const wrong = { a: 2n, b: 3n, kind: 0, flag: true } as const;
        const /*TS2322*/invalid/*end*/: api.Row = wrong;
        const plain = { a: 2, b: 3n, kind: 0 } as const;
        const valid: api.Row = plain;
        const selected: api.SaveInput["body"] = { a: 2n, b: 3, kind: 1, flag: false };
        const conflict = { ...plain, flag: true };
        const /*TS2322*/rejected/*end*/: api.SaveInput["body"] = conflict;
      `,
        { Dependency: dependency }
      );

      const plain = { a: 2, b: 3n, kind: 0 };
      const flagged = { a: 2n, b: 3, kind: 1, flag: true };

      for (const body of [plain, flagged]) {
        const { data } = await save(body);
        expect(data).toStrictEqual(body);
      }

      await expect(
        save(plain, '{"a":2,"b":3,"kind":0,"flag":true}')
      ).rejects.toThrow("invalid");
    }
  });

  it("uses the positive branch when its only tag is absent", async () => {
    const guarded = {
      if: { properties: { kind: { const: 1 } } },
      ...branch("then", {
        properties: { a: exact, b: integer, kind: { const: 1 } },
      }),
      else: { properties: { a: integer, b: exact, kind: { const: 0 } } },
    };

    const dependency = {
      dependentSchemas: { flag: { properties: { b: exact } } },
    };

    const { save } = await client(
      { type: "object", required: ["a", "b"], allOf: [guarded, dependency] },
      `
      const absent: api.Row = { a: 2n, b: 3 };
      const other: api.Row = { a: 2, b: 3n, kind: 0, flag: false };
      const conflict = { a: 2, b: 3n, flag: false };
      const /*TS2322*/invalid/*end*/: api.Row = conflict;
    `
    );

    const plain = { a: 2n, b: 3 };
    const flagged = { a: 2, b: 3n, kind: 0, flag: false };

    for (const body of [plain, flagged]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }

    await expect(save(plain, '{"a":2,"b":3,"flag":false}')).rejects.toThrow(
      "invalid"
    );
  });

  const wideRow = (tag: Value) => ({ tag, id: 9_007_199_254_740_993n });
  const plainRow = (tag: Value) => ({ tag, id: 42 });

  it("tests the whole condition before converting a sibling integer", async () => {
    const guarded = (tag: Raw) => ({
      ...record({ tag: true, id: true }),
      if: { properties: { tag } },
      ...branch("then", { properties: { id: exact } }),
      else: { properties: { id: integer } },
    });

    const { save } = await client(
      record({
        pattern: guarded({ pattern: "^\\p{L}+$" }),
        length: guarded({ minLength: 2, maxLength: 2 }),
        exclusive: guarded({ oneOf: [integer, { type: "number" }] }),
        unique: guarded({ uniqueItems: true }),
        count: guarded({ contains: integer, minContains: 2, maxContains: 2 }),
        names: guarded({ propertyNames: { pattern: "^x" }, minProperties: 1 }),
        required: guarded({ dependentRequired: { x: ["y"] } }),
        dependency: guarded({ dependentSchemas: { x: { required: ["y"] } } }),
        fields: guarded({
          allOf: [{ properties: { x: true } }],
          unevaluatedProperties: false,
        }),
        items: guarded({
          allOf: [{ prefixItems: [true] }],
          unevaluatedItems: false,
        }),
        choice: {
          anyOf: [
            record({ tag: { not: { const: "plain" } }, id: exact }),
            record({ tag: { const: "plain" }, id: integer }),
          ],
        },
      })
    );

    for (const body of [
      {
        pattern: plainRow("123"),
        length: plainRow("𐐀"),
        exclusive: plainRow(1),
        unique: plainRow([
          { x: 1, y: 2 },
          { y: 2, x: 1 },
        ]),
        count: plainRow([1, "x"]),
        names: plainRow({ y: 1 }),
        required: plainRow({ x: 1 }),
        dependency: plainRow({ x: 1 }),
        fields: plainRow({ y: 1 }),
        items: plainRow([1, 2]),
        choice: plainRow("plain"),
      },
      {
        pattern: wideRow("日本語"),
        length: wideRow("𐐀a"),
        exclusive: wideRow(1.5),
        unique: wideRow([{ x: 1 }, { x: 2 }]),
        count: wideRow([1, "x", 2]),
        names: wideRow({ x: 1 }),
        required: wideRow({ x: 1, y: 2 }),
        dependency: wideRow({ x: 1, y: 2 }),
        fields: wideRow({ x: 1 }),
        items: wideRow([1]),
        choice: wideRow("exact"),
      },
    ]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("combines a parent integer item with a named array's int64 format", async () => {
    const format = { format: "int64" };
    const text = { type: "string" };
    const mixed = (item: Raw) => listOf({ anyOf: [item, text] });

    const flags = listOf({ type: "boolean" });
    const choice = (name: string) => ({ anyOf: [ref(name), flags] });

    const { save } = await client(
      record({
        plain: { ...listOf(integer), ...choice("Formatted") },
        mixed: { ...mixed(integer), ...choice("Formatted") },
        nested: { ...mixed(integer), ...choice("FormattedOrText") },
        ordinary: { ...listOf({ type: "number" }), ...choice("Formatted") },
      }),
      `
      const ids = [9007199254740993n, 1n];
      const values = ["ok", 9007199254740993n];
      const body: api.SaveInput["body"] = { plain: ids, mixed: values, nested: values, ordinary: [1.5] };
      type Plain = Assert<Equal<api.Row["plain"][number], bigint>>;
      type Mixed = Assert<Equal<api.Row["mixed"][number], string | bigint>>;
      type Nested = Assert<Equal<api.Row["nested"][number], string | bigint>>;
      type Ordinary = Assert<Equal<api.Row["ordinary"][number], number>>;
    `,
      { Formatted: listOf(format), FormattedOrText: mixed(format) }
    );

    const id = 9_007_199_254_740_993n;

    const body = {
      plain: [id, 1n],
      mixed: ["ok", id],
      nested: ["ok", id],
      ordinary: [1.5],
    };

    await expect(save(body)).resolves.toStrictEqual({
      sent: `{"plain":[${id},1],"mixed":["ok",${id}],"nested":["ok",${id}],"ordinary":[1.5]}`,
      data: body,
    });
  });

  it("shares int64 declared inside an array item's alternatives", async () => {
    const nonzero = {
      ...integer,
      anyOf: [
        { ...exact, minimum: 1 },
        { ...exact, maximum: -1 },
      ],
    };

    const { save } = await client(
      {
        allOf: [
          { anyOf: [listOf(nonzero), listOf({ type: "string" })] },
          { anyOf: [listOf(integer), listOf({ type: "boolean" })] },
        ],
      },
      'const ids: api.SaveInput["body"] = [9007199254740993n, -1n];'
    );

    const ids = [9_007_199_254_740_993n, -1n];
    await expect(save(ids)).resolves.toStrictEqual({
      sent: "[9007199254740993,-1]",
      data: ids,
    });
  });

  it("shares int64 when array items can also be strings", async () => {
    const flags = listOf({ type: "boolean" });
    const text = { type: "string" };
    const mixed = (item: Raw) => listOf({ anyOf: [item, text] });

    const { save } = await client(
      {
        allOf: [
          { anyOf: [mixed(exact), flags] },
          { anyOf: [mixed(integer), flags] },
        ],
      },
      `
      const first: api.SaveInput["body"] = [9007199254740993n, "ok"];
      const last: api.SaveInput["body"] = ["ok", 9007199254740993n];
    `
    );

    const id = 9_007_199_254_740_993n;
    await expect(save([id, "ok"])).resolves.toStrictEqual({
      sent: `[${id},"ok"]`,
      data: [id, "ok"],
    });
    await expect(save(["ok", id])).resolves.toStrictEqual({
      sent: `["ok",${id}]`,
      data: ["ok", id],
    });
  });

  it("passes a selected int64 format into mixed item choices", async () => {
    const text = { type: "string" };
    const mixed = (item: Raw) => listOf({ anyOf: [item, text] });
    const flags = listOf({ type: "boolean" });

    const signed = {
      anyOf: [
        mixed({ ...exact, minimum: 0 }),
        mixed({ ...integer, maximum: -1 }),
      ],
    };

    const { save } = await client(
      record({
        parent: { ...mixed(integer), anyOf: [mixed(exact), flags] },
        signed: { allOf: [signed, { anyOf: [mixed(integer), flags] }] },
      }),
      `
      const parent = [9007199254740993n, "ok"];
      const ids: api.SaveInput["body"] = { parent, signed: parent };
      const counts: api.SaveInput["body"] = { parent, signed: [-1, "ok"] };
    `
    );

    const parent = [9_007_199_254_740_993n, "ok"];

    for (const values of [parent, [-1, "ok"]]) {
      const body = { parent, signed: values };
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("decodes mixed items across repeated array alternatives", async () => {
    const text = { type: "string" };

    const choices = (item: Raw) => {
      const mixed = listOf({ anyOf: [item, text] });

      return { anyOf: [mixed, mixed] };
    };

    const { save } = await client({
      allOf: [choices(exact), choices(integer)],
    });

    const ids = [9_007_199_254_740_993n, "ok"];
    await expect(save(ids)).resolves.toStrictEqual({
      sent: '[9007199254740993,"ok"]',
      data: ids,
    });
  });

  it("keeps mixed aliases ordinary under impossible int64 guards", async () => {
    const text = { type: "string" };
    const alias = ref("Entry");
    const wide = { anyOf: [exact, text] };

    const { save } = await client(
      record({
        list: {
          ...listOf(alias),
          if: { type: "object" },
          ...branch("then", listOf(wide)),
        },
        field: {
          ...record({ value: alias }),
          if: { type: "string" },
          ...branch("then", record({ value: wide })),
        },
      }),
      `
      type Item = Assert<Equal<api.Row["list"][number], number | string>>;
      type Field = Assert<Equal<api.Row["field"]["value"], number | string>>;
    `,
      { Entry: { anyOf: [integer, text] } }
    );

    const body = { list: [1, "ok"], field: { value: 2 } };
    const { data } = await save(body);
    expect(data).toStrictEqual(body);
  });

  it("shares int64 across intersecting integer and string choices", async () => {
    const text = { type: "string" };
    const plain = { anyOf: [integer, text] };
    const wide = { anyOf: [exact, text] };

    const { save } = await client(
      record({
        first: { allOf: [plain, wide] },
        last: { allOf: [ref("Wide"), plain] },
        adjacent: { ...plain, oneOf: [text, exact] },
      }),
      `
      type First = Assert<Equal<api.Row["first"], bigint | string>>;
      type Last = Assert<Equal<api.Row["last"], bigint | string>>;
      type Adjacent = Assert<Equal<api.Row["adjacent"], bigint | string>>;
    `,
      { Wide: wide }
    );

    for (const body of [
      { first: 42n, last: "ok", adjacent: 5n },
      { first: "ok", last: 42n, adjacent: "ok" },
    ]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("shares int64 between adjacent array choices without a parent type", async () => {
    const { save } = await client(
      {
        anyOf: [listOf(exact), listOf({ type: "string" })],
        oneOf: [listOf(integer), listOf({ type: "boolean" })],
      },
      'const ids: api.SaveInput["body"] = [9007199254740993n, 1n];'
    );

    const ids = [9_007_199_254_740_993n, 1n];
    await expect(save(ids)).resolves.toStrictEqual({
      sent: "[9007199254740993,1]",
      data: ids,
    });
  });

  it("shares int64 with matching branches of a referenced untyped array", async () => {
    const { save } = await client(
      {
        type: "array",
        ...ref("Lists"),
        anyOf: [listOf(exact), listOf({ type: "boolean" })],
      },
      'const ids: api.SaveInput["body"] = [9007199254740993n, 1n];',
      {
        Lists: {
          items: true,
          anyOf: [listOf(integer), listOf({ type: "string" })],
        },
      }
    );

    const ids = [9_007_199_254_740_993n, 1n];
    await expect(save(ids)).resolves.toStrictEqual({
      sent: "[9007199254740993,1]",
      data: ids,
    });
  });

  it("shares int64 only at the matching positions of intersected array choices", async () => {
    const text = listOf({ type: "string" });
    const flags = listOf({ type: "boolean" });
    const head = (item: Raw) => ({ ...text, prefixItems: [item] });

    const shared = (a: Raw, b: Raw) => ({
      type: "array",
      minItems: 2,
      allOf: [{ anyOf: [a, flags] }, { anyOf: [b, text] }],
    });

    const second = { ...listOf(integer), prefixItems: [integer, exact] };
    const tail = { items: exact, prefixItems: [integer] };

    const { save } = await client(
      record({
        first: shared(listOf(exact), listOf(integer)),
        last: shared(listOf(integer), listOf(exact)),
        prefix: shared(head(exact), head(integer)),
        later: { allOf: shared(second, listOf(integer)).allOf, minItems: 2 },
        rest: shared(tail, { items: integer }),
        parent: { ...shared(listOf(exact), listOf(integer)), items: integer },
        plain: shared(listOf(integer), listOf({ type: "number" })),
      }),
      `
      type Ids = [bigint, bigint, ...bigint[]];
      type First = Assert<Equal<api.Row["first"], Ids>>;
      type Last = Assert<Equal<api.Row["last"], Ids>>;
      type Prefix = Assert<Equal<api.Row["prefix"], [bigint, string, ...string[]]>>;
      type Later = Assert<Equal<api.Row["later"], [number, bigint, ...number[]]>>;
      type Rest = Assert<Equal<api.Row["rest"], [number, bigint, ...bigint[]]>>;
      type Parent = Assert<Equal<api.Row["parent"], Ids>>;
      type Plain = Assert<Equal<api.Row["plain"][number], number>>;
    `
    );

    const id = 9_007_199_254_740_993n;

    const body = {
      first: [id, 1n],
      last: [1n, id],
      prefix: [id, "ok"],
      later: [1, id, 2],
      rest: [1, id, 2n],
      parent: [id, 2n],
      plain: [1, 2],
    };

    await expect(save(body)).resolves.toStrictEqual({
      sent: `{"first":[${id},1],"last":[1,${id}],"prefix":[${id},"ok"],"later":[1,${id},2],"rest":[1,${id},2],"parent":[${id},2],"plain":[1,2]}`,
      data: body,
    });
  });

  it("shares int64 through composed array choices and type lists", async () => {
    const strings = { items: { type: "string" } };
    const flags = { items: { type: "boolean" } };

    const shared = (a: Raw, b: Raw) => ({
      type: "array",
      minItems: 2,
      allOf: [{ anyOf: [a, strings] }, { anyOf: [b, flags] }],
    });

    const { save } = await client(
      record({
        composed: shared(listOf({ allOf: [ref("Id")] }), {
          allOf: [listOf(integer)],
        }),
        numeric: shared(listOf({ ...exact, type: ["integer"] }), {
          items: { type: ["number", "integer"] },
        }),
        either: {
          ...shared({ items: exact }, { items: integer }),
          type: ["array", "string"],
        },
      }),
      `
      const ids: [bigint, bigint] = [9007199254740993n, 1n];
      const body: api.SaveInput["body"] = { composed: ids, numeric: ids, either: ids };
      type Ids = [bigint, bigint, ...bigint[]];
      type Either = Assert<Equal<api.Row["either"], Ids | string>>;
    `,
      { Id: exact }
    );

    const id = 9_007_199_254_740_993n;
    const body = { composed: [id, 1n], numeric: [id, 2n], either: [id, 3n] };

    await expect(save(body)).resolves.toStrictEqual({
      sent: `{"composed":[${id},1],"numeric":[${id},2],"either":[${id},3]}`,
      data: body,
    });
    const text = { ...body, either: "ok" };
    const { data } = await save(text);
    expect(data).toStrictEqual(text);
  });

  it("keeps int64 positions separate for each first item kind", async () => {
    const text = { type: "string" };
    const flag = { type: "boolean" };
    const plain = listOf(integer);
    const tag = { allOf: [text] };

    const tagged = (items: Raw, ...prefixItems: Raw[]) => ({
      ...listOf(items),
      prefixItems,
    });

    const { save } = await client(
      {
        type: "array",
        minItems: 2,
        allOf: [
          { anyOf: [tagged(exact, tag), tagged(integer, flag), plain] },
          {
            anyOf: [plain, tagged(integer, flag, exact), tagged(integer, text)],
          },
        ],
      },
      `
      type Row = Assert<Equal<api.Row,
        | [string, bigint, ...bigint[]]
        | [boolean, bigint, ...number[]]
        | [number, number, ...number[]]
      >>;
    `
    );

    const id = 9_007_199_254_740_993n;
    await expect(save(["ok", id, 3n])).resolves.toStrictEqual({
      sent: `["ok",${id},3]`,
      data: ["ok", id, 3n],
    });
    await expect(save([true, id, 3])).resolves.toStrictEqual({
      sent: `[true,${id},3]`,
      data: [true, id, 3],
    });
    await expect(save([1, 2, 3])).resolves.toStrictEqual({
      sent: "[1,2,3]",
      data: [1, 2, 3],
    });
  });

  it("shares nested int64 positions only across matching array alternatives", async () => {
    const choices = (id: Raw) => ({
      anyOf: [
        listOf(record({ id, count: integer })),
        listOf(listOf(id)),
        { ...tuple({ type: "null" }), items: id },
        listOf(integer),
      ],
    });

    const { save } = await client(
      { allOf: [choices(integer), choices(exact)] },
      `
      const rows: api.SaveInput["body"] = [{ id: 9007199254740993n, count: 1 }];
      const grid: api.Row = [[9007199254740993n]];
      const tagged: api.Row = [null, 9007199254740993n];
      const counts: api.Row = [1, 2];
    `
    );

    const id = 9_007_199_254_740_993n;

    for (const body of [[{ id, count: 1 }], [[id]], [null, id], [1, 2], []]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("combines integer and format-only items across array alternatives", async () => {
    const words = listOf({ type: "string" });
    const flags = listOf({ type: "boolean" });
    const items = (schema: Raw) => ({ ...listOf(schema), ...tuple(schema) });

    const { save } = await client(
      record({
        ids: {
          anyOf: [listOf(integer), words],
          oneOf: [listOf({ format: "int64" }), flags],
        },
        pair: {
          allOf: [
            { anyOf: [items(ref("Format")), flags] },
            {
              anyOf: [
                items(integer),
                { ...tuple({ type: "string" }), items: integer },
              ],
            },
          ],
        },
      }),
      `
      const ids: api.SaveInput["body"] = { ids: [9007199254740993n], pair: [1n, 2n] };
      const words: api.Row = { ids: ["ok"], pair: ["a", 2n] };
    `,
      { Format: { format: "int64" } }
    );

    const id = 9_007_199_254_740_993n;
    const body = { ids: [id], pair: [1n, id] };
    await expect(save(body)).resolves.toStrictEqual({
      sent: `{"ids":[${id}],"pair":[1,${id}]}`,
      data: body,
    });
    const wordsBody = { ids: ["ok"], pair: ["a", id] };
    const { data } = await save(wordsBody);
    expect(data).toStrictEqual(wordsBody);
  });

  it("shares int64 only between arrays with matching item tags", async () => {
    const tagged = (kind: string, id: Raw) =>
      listOf(record({ kind: { const: kind }, id }));

    const small = tagged("small", integer);
    const plain = { oneOf: [small, tagged("big", integer)] };
    const mixed = { anyOf: [listOf(ref("Big")), small] };
    const parent = listOf(record({ id: integer }));

    const split = {
      oneOf: [tagged("big", exact), tagged("small", { format: "int64" })],
    };

    const { save } = await client(
      record({
        named: { allOf: [parent, mixed] },
        paired: { allOf: [mixed, plain] },
        split: { allOf: [plain, split] },
      }),
      `
      const big = { kind: "big", id: 9007199254740993n } as const;
      const body: api.SaveInput["body"] = {
        named: [big], paired: [big], split: [{ kind: "small", id: 2n }],
      };
      type Plain<T> = Extract<T, { kind: "small" }>;
      type Named = Assert<Equal<Plain<api.Row["named"][number]>["id"], number>>;
      type Paired = Assert<Equal<Plain<api.Row["paired"][number]>["id"], number>>;
      `,
      { Big: record({ kind: { enum: ["big"] }, id: exact }) }
    );

    const id = 9_007_199_254_740_993n;

    const big = [
      { kind: "big", id },
      { kind: "big", id: 2n },
    ];

    const ordinary = [{ kind: "small", id: 2 }];

    for (const body of [
      { named: big, paired: ordinary, split: [{ kind: "small", id }] },
      { named: ordinary, paired: big, split: big },
      { named: [], paired: big, split: big },
    ]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("matches composed array item tags across split enums", async () => {
    const tagged = (kind: string) =>
      listOf(record({ kind: { const: kind }, id: integer }));

    const small = tagged("small");
    const plain = { oneOf: [tagged("a"), tagged("b"), small] };
    const row = record({ kind: { allOf: [ref("Wide")] }, id: exact });
    const wide = listOf({ allOf: [{ ...row, type: ["object"] }] });
    const mixed = { anyOf: [wide, small, { type: "string" }] };

    const { save } = await client(
      record({
        forward: { allOf: [plain, mixed] },
        reverse: { allOf: [mixed, plain] },
      }),
      `
      const body: api.SaveInput["body"] = {
        forward: [{ kind: "a", id: 9007199254740993n }],
        reverse: [{ kind: "b", id: 2n }],
      };
      `,
      { Wide: { enum: ["a", "b"] } }
    );

    const a = [{ kind: "a", id: 9_007_199_254_740_993n }];
    const b = [{ kind: "b", id: 2n }];
    const ordinary = [{ kind: "small", id: 2 }];

    for (const body of [
      { forward: a, reverse: b },
      { forward: ordinary, reverse: ordinary },
    ]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("shares integer fields with the object alternative of a mixed array", async () => {
    const row = record({ id: integer });
    const parent = { anyOf: [listOf(row), listOf(integer)] };
    const mixed = listOf({ anyOf: [row, integer] });
    const small = listOf(record({ kind: { const: "small" }, id: integer }));

    const choice = (id: Raw) => ({
      anyOf: [listOf(record({ kind: { const: "big" }, id })), small],
    });

    const { save } = await client(
      record({
        format: { allOf: [parent, choice({ format: "int64" })] },
        items: { allOf: [choice(exact), mixed] },
      }),
      `
      const big = { kind: "big", id: 9007199254740993n } as const;
      const body: api.SaveInput["body"] = { format: [big], items: [big] };
      `
    );

    const big = [{ kind: "big", id: 9_007_199_254_740_993n }];
    const ordinary = [{ kind: "small", id: 2 }];

    for (const body of [
      { format: big, items: ordinary },
      { format: ordinary, items: big },
    ]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("observes optional item tags and the bounds that apply without them", async () => {
    const tagged = (kind: string, id: Raw) =>
      listOf({ ...record({ kind: { const: kind }, id }), required: ["id"] });

    const optional = (a: Raw, b: Raw) => ({
      anyOf: [tagged("a", a), tagged("b", b)],
    });

    const required = {
      oneOf: ["a", "b"].map((kind) =>
        listOf(record({ kind: { const: kind }, id: integer }))
      ),
    };

    const positive = { ...integer, minimum: 1 };
    const negative = { ...integer, maximum: 0 };
    const signed = optional({ ...exact, minimum: 1 }, negative);
    const parent = listOf(record({ id: integer }));

    const counted = {
      anyOf: ["a", "b"].map((kind) =>
        listOf({
          ...record({ kind: { const: kind }, id: integer, count: integer }),
          required: ["id", "count"],
        })
      ),
    };

    const { save } = await client(
      record({
        parent: { allOf: [parent, signed] },
        split: { allOf: [optional({ format: "int64" }, integer), required] },
        paired: { allOf: [counted, signed] },
        crossed: {
          allOf: [
            optional(positive, negative),
            optional({ ...exact, maximum: 0 }, positive),
          ],
        },
      }),
      `
      const big = { kind: "a", id: 9007199254740993n } as const;
      const body: api.SaveInput["body"] = {
        parent: [big], split: [big], paired: [{ ...big, count: 1 }], crossed: [{ id: 2 }],
      };
      type Count = Assert<Equal<api.Row["paired"][number]["count"], number>>;
      `
    );

    const big = [{ kind: "a", id: 9_007_199_254_740_993n }];
    const small = [{ kind: "b", id: -2 }];

    for (const body of [
      {
        parent: big,
        split: big,
        paired: [{ id: 2n, count: 1 }],
        crossed: [{ id: 2 }],
      },
      {
        parent: small,
        split: small,
        paired: [{ id: -2, count: 1 }],
        crossed: [{ id: -2n }],
      },
      { parent: [{ id: 2n }], split: big, paired: [], crossed: [] },
    ]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("keeps ordinary IDs narrow when an optional tag disables int64", async () => {
    const arm = (kind: string, fields: Raw) =>
      listOf({
        ...record({ kind: { const: kind }, ...fields }),
        required: Object.keys(fields),
      });

    const small = arm("b", { id: integer });
    const big = arm("a", { id: exact });
    const mixed = { anyOf: [big, small] };
    const plain = { anyOf: [arm("a", { id: integer }), small] };
    const partial = { anyOf: [big, arm("b", {})] };

    const { save } = await client(
      record({
        repeated: { allOf: [mixed, mixed] },
        partial: { allOf: [plain, partial] },
      }),
      `
      const value = { kind: "b", id: 2n } as const;
      const repeated: api.Row["repeated"] = [/*TS2322*/value/*end*/];
      const partial: api.Row["partial"] = [/*TS2322*/value/*end*/];
      `
    );

    const value = [{ kind: "b", id: 2 }];
    const body = { repeated: value, partial: value };
    const { data } = await save(body);
    expect(data).toStrictEqual(body);
  });

  it("keeps ordinary integers in repeated choices within a matching array tag", async () => {
    const id = {
      anyOf: [
        { ...exact, minimum: 1 },
        { ...integer, maximum: 0 },
      ],
    };

    const choice = (other: Raw) => ({
      anyOf: [
        listOf(record({ kind: { const: "signed" }, id })),
        listOf(record({ kind: { const: "other" }, id: other })),
      ],
    });

    const { save } = await client(
      { allOf: [choice(exact), choice(integer)] },
      `
      const signed: api.SaveInput["body"] = [{ kind: "signed", id: -1 }];
      const other: api.Row = [{ kind: "other", id: -1n }];
    `
    );

    for (const body of [
      [{ kind: "signed", id: -1 }],
      [{ kind: "signed", id: 9_007_199_254_740_993n }],
      [{ kind: "other", id: -1n }],
    ]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("shares split int64 declarations through allOf in nested array choices", async () => {
    const tagged = (id: Raw) => ({
      oneOf: [
        listOf(record({ kind: { const: "big" }, id })),
        listOf(record({ kind: { const: "small" }, id: integer })),
      ],
    });

    const choices = (id: Raw) => ({
      anyOf: [
        listOf({ type: "boolean" }),
        { oneOf: [listOf({ type: "string" }), { allOf: [tagged(id)] }] },
      ],
    });

    const { save } = await client(
      { allOf: [choices(integer), choices({ format: "int64" })] },
      `
      const big: api.SaveInput["body"] = [{ kind: "big", id: 9007199254740993n }];
      const small: api.Row = [{ kind: "small", id: 1 }];
      `
    );

    const id = 9_007_199_254_740_993n;
    await expect(save([{ kind: "big", id }])).resolves.toStrictEqual({
      sent: `[{"kind":"big","id":${id}}]`,
      data: [{ kind: "big", id }],
    });

    for (const body of [[{ kind: "small", id: 1 }], ["ok"], [true]]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("matches tagged array choices at different depths", async () => {
    const tagged = (id: Raw) => ({
      oneOf: [
        listOf(record({ tag: { const: 0 }, id })),
        listOf(record({ tag: { const: 1 }, id: integer })),
      ],
    });

    const words = listOf({ type: "string" });
    const wrap = (choice: Raw) => ({ anyOf: [words, choice] });
    const plain = tagged(integer);
    const mixed = tagged(exact);

    const { save } = await client(
      record({
        nested: { allOf: [wrap(wrap(plain)), wrap(mixed)] },
        split: { allOf: [wrap(tagged({ format: "int64" })), plain] },
        overlap: { allOf: [plain, wrap({ anyOf: [mixed, plain] })] },
      }),
      `
      const big = { tag: 0, id: 9007199254740993n } as const;
      const small = { tag: 1, id: 2 } as const;
      const body: api.SaveInput["body"] = { nested: [big], split: [big], overlap: [small] };
      const words: api.Row["nested"] = ["ok"];
      type Wide = Assert<[{ tag: 0; id: number }] extends api.Row["split"] ? false : true>;
      type Plain = Assert<[{ tag: 1; id: bigint }] extends api.Row["nested" | "overlap"] ? false : true>;
      `
    );

    const id = 9_007_199_254_740_993n;
    const big = [{ tag: 0, id }];
    const small = [{ tag: 1, id: 2 }];

    const wide = { nested: big, split: big, overlap: small };
    await expect(save(wide)).resolves.toStrictEqual({
      sent: `{"nested":[{"tag":0,"id":${id}}],"split":[{"tag":0,"id":${id}}],"overlap":[{"tag":1,"id":2}]}`,
      data: wide,
    });

    for (const nested of [small, ["ok"]]) {
      const body = { nested, split: small, overlap: small };
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("shares int64 across nested array choices in a recursive model", async () => {
    const counts = listOf(record({ kind: { const: "count" }, id: integer }));

    const taggedRows = (id: Raw) => ({
      anyOf: [listOf(record({ kind: { const: "id" }, id })), counts],
    });

    const nested = listOf(ref("Row"));
    const texts = listOf({ type: "string" });

    const choice = (name: string) => ({
      anyOf: [nested, { anyOf: [texts, ref(name)] }],
    });

    const { save } = await client(
      {
        allOf: [choice("Plain"), choice("Wide")],
      },
      `
      const ids: api.SaveInput["body"] = [[{ kind: "id", id: 9007199254740993n }]];
      const counts: api.Row = [{ kind: "count", id: 1 }];
      const words: api.Row = [["text"]];
    `,
      { Plain: taggedRows(integer), Wide: taggedRows(exact) }
    );

    const words = await save([["text"]]);
    expect(words.data).toStrictEqual([["text"]]);

    for (const row of [
      { kind: "id", id: 9_007_199_254_740_993n },
      { kind: "count", id: 1 },
    ]) {
      const body = [[[row]]];
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("distinguishes extra array item tags from overlapping tags", async () => {
    const tagged = (id: Raw, ...kinds: string[]) =>
      listOf(record({ kind: { enum: kinds }, id }));

    const parent = listOf(record({ id: integer }));
    const small = tagged(integer, "small");
    const format = tagged({ format: "int64" }, "big");
    const plain = { anyOf: [small, tagged(integer, "big")] };

    const extra = {
      anyOf: [tagged(exact, "big"), small, tagged(integer, "other")],
    };

    const overlap = (id: Raw) => ({
      anyOf: [tagged(id, "a", "both"), tagged(integer, "b", "both")],
    });

    const { save } = await client(
      record({
        selected: { allOf: [parent, { anyOf: [small, format] }] },
        forward: { allOf: [plain, extra] },
        reverse: { allOf: [extra, plain] },
        shared: { allOf: [parent, overlap(exact)] },
        split: { allOf: [overlap({ format: "int64" }), parent] },
      }),
      `
      const rows = [{ kind: "big" as const, id: 2n }];
      const both = [{ kind: "both" as const, id: 2n }];
      const body: api.SaveInput["body"] = {
        selected: rows, forward: rows, reverse: rows, shared: both, split: both,
      };
      const plain: api.SaveInput["body"]["shared"] = [{ kind: "b", id: 2 }, { kind: "both", id: 2 }];
      const narrow = { kind: "b", id: 2n } as const;
      const shared: api.Row["shared"] = [/*TS2322*/narrow/*end*/];
      const split: api.Row["split"] = [/*TS2322*/narrow/*end*/];
      `
    );

    const big = [{ kind: "big", id: 2n }];

    for (const shared of [
      [{ kind: "a", id: 9_007_199_254_740_993n }],
      [{ kind: "b", id: 2 }],
      [{ kind: "both", id: 2n }],
      [{ kind: "both", id: 9_007_199_254_740_993n }],
    ]) {
      const body = {
        selected: big,
        forward: big,
        reverse: big,
        shared,
        split: shared,
      };

      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("shares int64 only when the positive array alternative matches", async () => {
    const positive = listOf({ ...exact, minimum: 0 });
    const negative = listOf({ ...integer, maximum: -1 });
    const words = listOf({ type: "string" });

    const { save } = await client(
      {
        type: "array",
        minItems: 2,
        allOf: [
          { anyOf: [positive, negative, words] },
          { anyOf: [listOf(integer), words] },
        ],
      },
      `
      const ids: api.SaveInput["body"] = [9007199254740993n, 1n];
      const counts: api.SaveInput["body"] = [-2, -1];
      const words: api.SaveInput["body"] = ["a", "b"];
    `
    );

    const ids = [9_007_199_254_740_993n, 1n];
    await expect(save(ids)).resolves.toStrictEqual({
      sent: "[9007199254740993,1]",
      data: ids,
    });
    await expect(save([-2, -1])).resolves.toStrictEqual({
      sent: "[-2,-1]",
      data: [-2, -1],
    });
    await expect(save(["a", "b"])).resolves.toStrictEqual({
      sent: '["a","b"]',
      data: ["a", "b"],
    });
  });

  it("selects the format-only array alternative for nonnegative integers", async () => {
    const { save } = await client(
      {
        allOf: [
          { anyOf: [listOf(integer), listOf({ type: "string" })] },
          {
            oneOf: [
              listOf({ format: "int64", minimum: 0 }),
              listOf({ ...integer, maximum: -1 }),
            ],
          },
        ],
      },
      `
      const ids: api.SaveInput["body"] = [9007199254740993n, 1n];
      const counts: api.Row = [-1];
      const words: api.Row = ["ok"];
    `
    );

    for (const body of [[9_007_199_254_740_993n, 1n], [-1], ["ok"]]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("keeps separate int64 item bounds on matching array alternatives", async () => {
    const { save } = await client(
      {
        allOf: [
          { anyOf: [listOf(integer), listOf({ type: "string" })] },
          {
            oneOf: [
              listOf({ format: "int64", minimum: 1 }),
              listOf({ format: "int64", maximum: -1 }),
              listOf({ ...integer, const: 0 }),
            ],
          },
        ],
      },
      `
      const positive: api.SaveInput["body"] = [9007199254740993n];
      const negative: api.Row = [-1n];
      const zero: api.Row = [0];
    `
    );

    for (const body of [[9_007_199_254_740_993n], [-1n], [0]]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("applies a conditional format only at matching integer positions", async () => {
    const text = { type: "string" };
    const first = (item: Raw) => ({ ...tuple(item), items: text });
    const rest = (item: Raw) => ({ ...tuple(text), items: item });

    const signed = (array: (item: Raw) => Raw) => ({
      anyOf: [
        array({ format: "int64", minimum: 0 }),
        array({ ...integer, maximum: -1 }),
      ],
    });

    const { save } = await client(
      record({
        parent: { allOf: [listOf(integer), signed(listOf)] },
        mixed: { allOf: [listOf({ anyOf: [integer, text] }), signed(listOf)] },
        first: {
          allOf: [{ anyOf: [first(integer), listOf(text)] }, signed(first)],
        },
        rest: {
          allOf: [{ anyOf: [rest(integer), listOf(integer)] }, signed(rest)],
        },
      }),
      `
      const ids: api.SaveInput["body"] = { parent: [1n], mixed: ["a", 1n], first: [1n, "a"], rest: ["b", 1n] };
      const counts: api.Row = { parent: [-1], mixed: [-1], first: ["a", "b"], rest: ["b", -1] };
    `
    );

    const id = 9_007_199_254_740_993n;

    for (const body of [
      { parent: [id], mixed: ["a", id], first: [id, "a"], rest: ["b", id] },
      { parent: [-1], mixed: [-1], first: ["a", "b"], rest: ["b", -1] },
    ]) {
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });

  it("shares int64 across wide groups of numeric arrays", async () => {
    const allOf = [exact, integer].map((items) => ({
      anyOf: Array.from({ length: 128 }, (_, minimum) =>
        listOf({ ...items, minimum })
      ),
    }));

    const { save } = await client(
      { type: "array", minItems: 2, allOf },
      'const ids: api.SaveInput["body"] = [9007199254740993n, 128n];'
    );

    const ids = [9_007_199_254_740_993n, 128n];
    await expect(save(ids)).resolves.toStrictEqual({
      sent: "[9007199254740993,128]",
      data: ids,
    });
  });

  it("keeps correlated fields in one compatible alternative", async () => {
    const first = record({ a: exact, b: integer });
    const second = record({ a: integer, b: exact });
    const either = { anyOf: [first, second] };

    const { save } = await client(
      record({
        pair: either,
        shared: { ...guard, ...either },
        joined: {
          allOf: [either, { anyOf: [second, record({ a: exact, b: exact })] }],
        },
      }),
      `
      type Pair = Assert<Equal<api.Row["pair"], {a: bigint; b: number} | {a: number; b: bigint}>>;
      type Shared = Assert<Equal<api.Row["shared"]["a"], number>>;
    `
    );

    const shared = { a: 1, b: 2n };

    for (const pair of [
      { a: 1n, b: 2 },
      { a: 1, b: 9_007_199_254_740_993n },
    ]) {
      const body = { pair, shared, joined: shared };
      const { data } = await save(body);
      expect(data).toStrictEqual(body);
    }
  });
});

describe.each(["2.0", "3.0.4"])("%s nullable integers", (version) => {
  const swagger = version === "2.0";

  const link = (name: string) =>
    swagger ? { $ref: `#/definitions/${name}` } : ref(name);

  const id = link("Id");

  const sourceFor = (schemas: Raw) =>
    doc(
      swagger
        ? { swagger: version, definitions: schemas }
        : { openapi: version, components: { schemas } }
    );

  it("keeps x-nullable local to each int64 reference in allOf", async () => {
    const code = link("Code");
    const alias = link("Alias");

    const nullableId = {
      ...(swagger ? id : { allOf: [id] }),
      "x-nullable": true,
    };

    const source = sourceFor({
      Id: exact,
      Code: { ...exact, enum: [1, 2], "x-nullable": true },
      MaybeId: nullableId,
      Alias: link("MaybeId"),
      Row: {
        allOf: [
          record({ id: code, parent: code, viaAlias: code }),
          record({ id, parent: nullableId, viaAlias: alias }),
          record({ id: alias }),
        ],
      },
    });

    const directory = await writeClient(await pets({ source }));
    const { RowSchema } = await importSchemas(directory);
    assert.isDefined(RowSchema);
    const row = { id: 1, parent: null, viaAlias: null };
    expect(RowSchema.parse(row)).toStrictEqual({ ...row, id: 1n });
    expect(RowSchema.safeParse({ ...row, id: null }).success).toBeFalsy();
    expect(RowSchema.safeParse({ ...row, parent: 3 }).success).toBeFalsy();
    await compileExample(
      directory,
      `
        type Id = Assert<Equal<api.Row["id"], 1n | 2n>>;
        type Parent = Assert<Equal<api.Row["parent"], 1n | 2n | null>>;
        type ViaAlias = Assert<Equal<api.Row["viaAlias"], 1n | 2n | null>>;
      `
    );
  });

  it("keeps x-nullable on a composed int64 field", async () => {
    const listed = { ...exact, enum: [1], "x-nullable": true };

    const field = (n: Raw) => ({
      allOf: [record({ n: listed }), record({ n })],
    });

    const source = sourceFor({
      Id: exact,
      NullableRow: field({ allOf: [id], "x-nullable": true }),
      StrictRow: field(
        swagger ? id : { ...integer, allOf: [id], nullable: true }
      ),
    });

    const directory = await writeClient(await pets({ source }));

    const { NullableRowSchema, StrictRowSchema } =
      await importSchemas(directory);

    assert.isDefined(NullableRowSchema);
    assert.isDefined(StrictRowSchema);
    expect(NullableRowSchema.parse({ n: null })).toStrictEqual({ n: null });
    expect(NullableRowSchema.parse({ n: 1 })).toStrictEqual({ n: 1n });
    expect(NullableRowSchema.safeParse({ n: 2 }).success).toBeFalsy();
    expect(StrictRowSchema.safeParse({ n: null }).success).toBeFalsy();
    await compileExample(
      directory,
      `
        type NullableRow = Assert<Equal<api.NullableRow["n"], 1n | null>>;
        type StrictRow = Assert<Equal<api.StrictRow["n"], 1n>>;
      `
    );
  });
});

describe.each(schemaVersions)("OpenAPI %s integer alternatives", (openapi) => {
  it("projects a wide group of tagged arrays within the schema budget", async () => {
    const choice = (last: Raw) => ({
      oneOf: Array.from({ length: 192 }, (_, kind) =>
        listOf(
          record({ kind: { const: kind }, id: kind === 191 ? last : integer })
        )
      ),
    });

    const { RowSchema } = await modelSchemas(openapi, {
      Row: { allOf: [choice(integer), choice(exact)] },
    });

    assert.isDefined(RowSchema);
    const body = [{ kind: 191, id: 2n }];
    expect(RowSchema.parse(body)).toStrictEqual(body);
    expect(RowSchema.safeParse([{ kind: 190, id: 2n }]).success).toBeFalsy();
  });

  it("checks conditional int64 requests started by a model getter", async () => {
    const Row = {
      ...record({ id: integer }),
      if: { required: ["flag"] },
      ...branch("then", idField(exact)),
    };

    const directory = await writeClient(await rowClient(openapi, { Row }));

    const { stdout } = await runExample(
      directory,
      `
      import assert from "node:assert/strict";
      import { RowSchema, createClient } from "./index.ts";
      const sent = [];
      const { rows } = createClient({
        baseUrl: "https://example.test",
        fetch: async request => {
          const text = await request.text();
          sent.push(text);
          return new Response(text, { headers: { "content-type": "application/json" } });
        },
      });
      const id = 9007199254740993n;
      const active = { flag: false, id };
      const inactive = { id };
      function parseWhileSending(outer, body) {
        let request;
        const result = RowSchema.safeParse({
          ...outer,
          get id() {
            request = rows.save({ body });
            return id;
          },
        });
        return { result, request };
      }
      const rejected = parseWhileSending(active, inactive);
      assert.deepEqual(rejected.result.data, active);
      await assert.rejects(rejected.request, TypeError);
      assert.equal(sent.length, 0);
      const accepted = parseWhileSending(inactive, active);
      assert.equal(accepted.result.success, false);
      assert.deepEqual((await accepted.request).body.data, active);
      assert.equal(sent.length, 1);
    `
    );

    expect(stdout).toBe("");
  });

  it("rejects a scalar bigint before sending when the int64 branch is inactive", async () => {
    const Row = { ...integer, if: { minimum: 0 }, ...branch("then", exact) };
    const directory = await writeClient(await rowClient(openapi, { Row }));

    const { stdout } = await runExample(
      directory,
      `
      import assert from "node:assert/strict";
      import { RowSchema, createClient } from "./index.ts";
      const sent = [];
      const { rows } = createClient({
        baseUrl: "https://example.test",
        fetch: async request => {
          const text = await request.text();
          sent.push(text);
          return new Response(text, { headers: { "content-type": "application/json" } });
        },
      });
      for (const body of [-2n, -9007199254740993n]) {
        assert.equal(RowSchema.safeParse(body).success, false);
        await assert.rejects(rows.save({ body }), TypeError);
      }
      for (const body of [-2, 9007199254740993n]) {
        assert.equal(RowSchema.parse(body), body);
        assert.equal((await rows.save({ body })).body.data, body);
      }
      assert.deepEqual(sent, ["-2", "9007199254740993"]);
    `
    );

    expect(stdout).toBe("");
  });

  it("rejects bigint items before sending when the int64 branch is inactive", async () => {
    const Row = {
      ...record({ ids: listOf(integer), pair: tuple(integer) }),
      if: { required: ["flag"] },
      ...branch("then", { properties: { ids: listOf(exact) } }),
      dependentSchemas: { legacy: { properties: { pair: tuple(exact) } } },
    };

    const directory = await writeClient(await rowClient(openapi, { Row }));

    const { stdout } = await runExample(
      directory,
      `
      import assert from "node:assert/strict";
      import { RowSchema, createClient } from "./index.ts";
      let calls = 0;
      const { rows } = createClient({
        baseUrl: "https://example.test",
        fetch: async request => {
          calls++;
          return new Response(await request.text(), { headers: { "content-type": "application/json" } });
        },
      });
      const large = 9007199254740993n;
      for (const body of [
        { ids: [large], pair: [1] },
        { ids: [2], pair: [large] },
      ]) {
        assert.equal(RowSchema.safeParse(body).success, false);
        await assert.rejects(rows.save({ body }), TypeError);
      }
      assert.equal(calls, 0);
      for (const body of [
        { ids: [2], pair: [1] },
        { flag: false, ids: [large], pair: [1] },
        { legacy: false, ids: [2], pair: [large] },
      ]) {
        assert.deepEqual(RowSchema.parse(body), body);
        assert.deepEqual((await rows.save({ body })).body.data, body);
      }
    `
    );

    expect(stdout).toBe("");
  });

  it("rejects bigint before sending when the tagged int64 branch is inactive", async () => {
    const arm = (id: Raw) => record({ kind: { const: "wide" }, id });
    const plain = record({ kind: { const: "plain" }, id: integer });

    const wide = {
      properties: { row: { anyOf: [plain, arm({ format: "int64" })] } },
    };

    const Row = {
      ...record({ row: { oneOf: [arm(integer), plain] } }),
      if: { required: ["flag"] },
      ...branch("then", wide),
      dependentSchemas: { legacy: wide },
    };

    const directory = await writeClient(await rowClient(openapi, { Row }));

    const { stdout } = await runExample(
      directory,
      `
      import assert from "node:assert/strict";
      import { RowSchema, createClient } from "./index.ts";
      let calls = 0;
      const { rows } = createClient({
        baseUrl: "https://example.test",
        fetch: async request => {
          calls++;
          return new Response(await request.text(), { headers: { "content-type": "application/json" } });
        },
      });
      for (const id of [2n, 9007199254740993n]) {
        const body = { row: { kind: "wide", id } };
        assert.equal(RowSchema.safeParse(body).success, false);
        await assert.rejects(rows.save({ body }), TypeError);
      }
      assert.equal(calls, 0);
      for (const body of [
        { row: { kind: "wide", id: 2 } },
        { flag: false, row: { kind: "wide", id: 9007199254740993n } },
        { legacy: false, row: { kind: "wide", id: 9007199254740993n } },
      ]) {
        assert.deepEqual(RowSchema.parse(body), body);
        assert.deepEqual((await rows.save({ body })).body.data, body);
      }
    `
    );

    expect(stdout).toBe("");
  });

  it("ignores integer constraints from a failed anyOf branch", async () => {
    const guarded = {
      ...idField(integer),
      required: ["tag"],
      if: { required: ["on"] },
      ...branch("then", idField(exact)),
    };

    const loose = idField({});

    const { RowSchema } = await modelSchemas(openapi, {
      Row: record({
        first: { type: "object", anyOf: [guarded, loose] },
        last: { type: "object", anyOf: [loose, guarded] },
        strict: { type: "object", ...guarded },
        literal: { anyOf: [exact, { const: 1 }] },
      }),
    });

    assert.isDefined(RowSchema);

    const row = {
      first: { id: 2n },
      last: { id: 2n },
      strict: { tag: "t", id: 2 },
      literal: 1n,
    };

    expect(RowSchema.parse(row)).toStrictEqual(row);
    const wide = { ...row, strict: { tag: "t", on: true, id: 2n } };
    expect(RowSchema.parse(wide)).toStrictEqual(wide);
    const invalid = { ...row, strict: { tag: "t", id: 2n } };
    expect(RowSchema.safeParse(invalid).success).toBeFalsy();
  });

  it("reports the null alternative when an int64 overflows", async () => {
    const { AmountSchema } = await modelSchemas(openapi, {
      Amount: { ...exact, anyOf: [integer, { type: "null" }] },
    });

    assert.isDefined(AmountSchema);
    expect(AmountSchema.safeParse(null).success).toBeFalsy();
    expect(AmountSchema.safeParse(2n ** 63n).error?.issues).toMatchObject([
      {
        code: "invalid_union",
        errors: [
          [{ code: "too_big" }],
          [{ code: "invalid_value", values: [null] }],
        ],
      },
      { code: "too_big" },
    ]);
  });

  it("keeps annotations but discards conversions from if without then", async () => {
    const schemas = {
      Lone: { const: 1, if: exact },
      Guard: { if: exact },
      Fallback: { const: 1, if: exact, else: { type: "string" } },
      Required: { if: exact, else: false },
      Negative: { if: { type: "string" }, else: exact },
      ObjectGuard: { if: record({ n: exact }), unevaluatedProperties: false },
      ArrayGuard: { if: { prefixItems: [exact] }, unevaluatedItems: false },
      Row: record({
        lone: ref("Lone"),
        guard: ref("Guard"),
        fallback: ref("Fallback"),
        required: ref("Required"),
        negative: ref("Negative"),
      }),
    };

    const result = await rowClient(openapi, schemas);
    const directory = await writeClient(result);

    const { stdout } = await runExample(
      directory,
      `
      import assert from "node:assert/strict";
      import { RowSchema, ObjectGuardSchema, ArrayGuardSchema, createClient } from "./index.ts";
      const raw = { lone: 1, guard: 2, fallback: 1, required: 3, negative: 4 };
      const body = { ...raw, negative: 4n };
      assert.deepEqual(RowSchema.parse(raw), body);
      assert.equal(RowSchema.safeParse({ ...raw, required: "no" }).success, false);
      assert.deepEqual(ObjectGuardSchema.parse({ n: 1 }), { n: 1 });
      assert.equal(ObjectGuardSchema.safeParse({ n: "bad" }).success, false);
      assert.deepEqual(ArrayGuardSchema.parse([1]), [1]);
      assert.equal(ArrayGuardSchema.safeParse([1, 2]).success, false);
      const { rows } = createClient({
        baseUrl: "https://example.test",
        fetch: async request => {
          assert.deepEqual(await request.json(), raw);
          return Response.json(raw);
        },
      });
      assert.deepEqual((await rows.save({ body })).body.data, body);
    `
    );

    expect(stdout).toBe("");
    await compileExample(
      directory,
      `
      type Lone = Assert<Equal<api.Lone, 1>>;
      type Fallback = Assert<Equal<api.Fallback, 1>>;
      api.createClient().rows.save({ body: { lone: 1, guard: 2, fallback: 1, required: 3, negative: 4n } });
    `
    );

    for (const key of ["Lone", "Guard", "Fallback"]) {
      expect(
        result.diagnostics.filter(
          (diagnostic) =>
            diagnostic.code === "SCHEMA_APPROXIMATION" &&
            diagnostic.source?.pointer === `/components/schemas/${key}`
        )
      ).toStrictEqual([]);
    }
  });

  it("combines integer and int64 across alternatives with and without literals", async () => {
    const format = { format: "int64" };
    const either = { ...integer, anyOf: [format, { const: 2 }] };
    const exclusive = { ...integer, oneOf: [format, { const: 2 }] };

    const schemas = {
      Either: either,
      Exclusive: exclusive,
      Reverse: { ...format, anyOf: [integer, { const: 2 }] },
      Listed: { ...either, enum: [1, 2] },
      Single: { ...exclusive, const: 1 },
      Bounded: {
        ...integer,
        anyOf: [{ ...format, minimum: 1 }, { maximum: 0 }],
      },
      Row: record({
        first: ref("Either"),
        other: ref("Exclusive"),
        overlap: ref("Reverse"),
      }),
    };

    const directory = await writeClient(await rowClient(openapi, schemas));

    const { stdout } = await runExample(
      directory,
      `
      import assert from "node:assert/strict";
      import { EitherSchema, ExclusiveSchema, ReverseSchema, ListedSchema,
        SingleSchema, BoundedSchema, createClient } from "./index.ts";
      for (const schema of [EitherSchema, ReverseSchema, ListedSchema]) {
        assert.equal(schema.parse(1), 1n);
        assert.equal(schema.parse(2), 2);
      }
      assert.equal(ExclusiveSchema.parse(1), 1n);
      assert.equal(ExclusiveSchema.safeParse(2).success, false);
      assert.equal(SingleSchema.parse(1), 1n);
      assert.equal(BoundedSchema.parse(1), 1n);
      assert.equal(BoundedSchema.parse(0), 0);
      assert.equal(BoundedSchema.safeParse(0.5).success, false);
      const body = { first: 9007199254740993n, other: 1n, overlap: 2 };
      const wire = '{"first":9007199254740993,"other":1,"overlap":2}';
      const { rows } = createClient({
        baseUrl: "https://example.test",
        fetch: async request => {
          assert.equal(await request.text(), wire);
          return new Response(wire, { headers: { "content-type": "application/json" } });
        },
      });
      assert.deepEqual((await rows.save({ body })).body.data, body);
    `
    );

    expect(stdout).toBe("");
    await compileExample(
      directory,
      `
      type Either = Assert<Equal<api.Either, bigint | 2>>;
      type Reverse = Assert<Equal<api.Reverse, bigint | 2>>;
      type Listed = Assert<Equal<api.Listed, 1n | 2>>;
      type Single = Assert<Equal<api.Single, 1n>>;
      type Bounded = Assert<Equal<api.Bounded, bigint | number>>;
      api.createClient().rows.save({ body: { first: 9007199254740993n, other: 1n, overlap: 2 } });
    `
    );
  });

  it.each(["anyOf", "oneOf"])(
    "shares a split %s format with other integer constraints",
    async (keyword) => {
      const choice = { [keyword]: [{ format: "int64" }, { const: 2 }] };
      const typed = { ...integer, ...choice };
      const sibling = keyword === "anyOf" ? "oneOf" : "anyOf";
      const options = (...arms: Raw[]) => ({ [keyword]: arms });
      const shared = ref("Format");
      const text = { type: "string", ...shared };
      const ordinary = { maximum: 0 };
      const number = { type: "number" };
      const positive = { if: { minimum: 1 }, ...branch("then", exact) };

      const guarded = (condition: Raw) => ({
        ...integer,
        ...options(options(text, ordinary), condition),
      });

      const schemas = {
        Integer: integer,
        Format: { format: "int64" },
        Id: exact,
        Positive: guarded(positive),
        Inverse: guarded({ if: ordinary, else: ref("Id") }),
        Selected: guarded({ if: exact, ...branch("then", integer) }),
        Direct: { ...integer, ...options(text, positive) },
        Simple: { ...integer, ...options(ordinary, positive) },
        Unreachable: guarded({
          if: { type: "string" },
          ...branch("then", exact),
        }),
        Ignored: guarded({ if: exact, else: integer }),
        Options: options(number, text),
        Plain: {
          ...integer,
          ...options(
            options({ type: "string", format: "int64" }, number),
            ordinary
          ),
        },
        Reversed: { allOf: [options(ordinary, ref("Options")), integer] },
        Conditional: {
          ...integer,
          ...options(
            {
              format: "int64",
              if: integer,
              ...branch("then", { type: "string" }),
            },
            number
          ),
        },
        Overlap: {
          allOf: [
            options(number, { ...shared, oneOf: [integer, number] }),
            integer,
          ],
        },
        Compatible: {
          ...integer,
          ...options(text, { minimum: 1, ...shared }, ordinary),
        },
        Joined: { ...typed, allOf: [integer] },
        ByRef: { ...typed, ...ref("Integer") },
        Multiple: { ...typed, [sibling]: [integer, { type: "null" }] },
        Separate: { allOf: [integer, choice] },
        Incompatible: { allOf: [integer, { type: "string", ...choice }] },
        Scoped: {
          allOf: [
            integer,
            { [keyword]: [{ format: "int64", minimum: 1 }, { maximum: 0 }] },
          ],
        },
        Mixed: { ...choice, type: ["integer", "number"] },
        ReverseMixed: { ...choice, type: ["number", "integer"] },
        Nested: { ...integer, [keyword]: [choice, { const: 3 }] },
        Row: record({
          joined: ref("Joined"),
          byRef: ref("ByRef"),
          multiple: ref("Multiple"),
          separate: ref("Separate"),
          mixed: ref("Mixed"),
        }),
      };

      const directory = await writeClient(await rowClient(openapi, schemas));

      const { stdout } = await runExample(
        directory,
        `
        import assert from "node:assert/strict";
        import { JoinedSchema, ByRefSchema, MultipleSchema, SeparateSchema, IncompatibleSchema,
          ScopedSchema, MixedSchema, ReverseMixedSchema, NestedSchema, PlainSchema,
          PositiveSchema, InverseSchema, SelectedSchema, DirectSchema, SimpleSchema, UnreachableSchema, IgnoredSchema,
          ReversedSchema, ConditionalSchema, OverlapSchema, CompatibleSchema, createClient } from "./index.ts";
        for (const schema of [PositiveSchema, InverseSchema, SelectedSchema, DirectSchema, SimpleSchema]) {
          assert.equal(schema.parse(1), 1n);
          assert.equal(schema.parse(1n), 1n);
        }
        for (const schema of [PlainSchema, ReversedSchema, ConditionalSchema, OverlapSchema,
          UnreachableSchema, IgnoredSchema]) {
          assert.equal(schema.parse(1), 1);
          assert.equal(schema.parse(2 ** 53), 2 ** 53);
          assert.equal(schema.parse(2 ** 63), 2 ** 63);
          assert.equal(schema.safeParse(0n).success, false);
          assert.equal(schema.safeParse(1n).success, false);
          assert.equal(schema.safeParse(0.5).success, false);
        }
        assert.equal(CompatibleSchema.parse(0), 0);
        assert.equal(CompatibleSchema.parse(1), 1n);
        assert.equal(CompatibleSchema.safeParse(2 ** 63).success, false);
        for (const schema of [MixedSchema, ReverseMixedSchema]) {
          assert.equal(schema.parse(0.5), 0.5);
          assert.equal(schema.parse(1), 1n);
        }
        assert.equal(NestedSchema.parse(1), 1n);
        assert.equal(IncompatibleSchema.safeParse(1).success, false);
        assert.equal(ScopedSchema.parse(0), 0);
        assert.equal(ScopedSchema.safeParse(0n).success, false);
        for (const schema of [JoinedSchema, ByRefSchema, MultipleSchema, SeparateSchema]) {
          assert.equal(schema.parse(1), 1n);
          assert.equal(schema.parse(1n), 1n);
          assert.equal(schema.safeParse(0.5).success, false);
          assert.equal(schema.safeParse(2).data, ${keyword === "anyOf" ? "2" : "undefined"});
        }
        const body = { joined: 1n, byRef: 2n ** 53n + 1n, multiple: 3n, separate: 4n, mixed: 0.5 };
        const wire = '{"joined":1,"byRef":9007199254740993,"multiple":3,"separate":4,"mixed":0.5}';
        const { rows } = createClient({
          baseUrl: "https://example.test",
          fetch: async request => {
            assert.equal(await request.text(), wire);
            return new Response(wire, { headers: { "content-type": "application/json" } });
          },
        });
        assert.deepEqual((await rows.save({ body })).body.data, body);
      `
      );

      expect(stdout).toBe("");
      await compileExample(
        directory,
        `
        type Joined = Assert<Equal<api.Joined, bigint | 2>>;
        type ByRef = Assert<Equal<api.ByRef, bigint | 2>>;
        type Multiple = Assert<Equal<api.Multiple, bigint | 2>>;
        type Separate = Assert<Equal<api.Separate, bigint | 2>>;
        type Mixed = Assert<Equal<api.Mixed, bigint | number>>;
        type Plain = Assert<Equal<api.Integer, number>>;
        type Inline = Assert<Equal<api.Plain, number>>;
        type Reversed = Assert<Equal<api.Reversed, number>>;
        type Conditional = Assert<Equal<api.Conditional, number>>;
        type Overlap = Assert<Equal<api.Overlap, number>>;
        type Positive = Assert<Equal<api.Positive, number | bigint>>;
        type Unreachable = Assert<Equal<api.Unreachable, number>>;
        type Ignored = Assert<Equal<api.Ignored, number>>;
        type Compatible = Assert<Equal<api.Compatible, number | bigint>>;
        api.createClient().rows.save({ body: { joined: 1n, byRef: 9007199254740993n, multiple: 3n, separate: 4n, mixed: 0.5 } });
      `
      );
    }
  );

  it.each(["anyOf", "oneOf"])(
    "keeps finite and mixed %s constraints independent of allOf order",
    async (keyword) => {
      const choice = { [keyword]: [{ format: "int64" }, { const: 2 }] };
      const mixed = { type: ["number", "integer"] };
      const limited = { enum: [1, 2] };
      const typed = { ...integer, ...choice };

      const schemas = {
        Constant: { ...typed, allOf: [{ const: 1 }] },
        Listed: { ...typed, allOf: [limited] },
        Reordered: { allOf: [choice, limited, integer] },
        Inverse: {
          format: "int64",
          [keyword]: [integer, { const: 2 }],
          allOf: [limited],
        },
        Field: { allOf: [choice, limited, integer].map((n) => record({ n })) },
        Forward: { allOf: [integer, mixed, choice] },
        Backward: { allOf: [choice, mixed, integer] },
        Row: record({
          constant: ref("Constant"),
          listed: ref("Listed"),
          forward: ref("Forward"),
          backward: ref("Backward"),
        }),
      };

      const directory = await writeClient(await rowClient(openapi, schemas));

      const { stdout } = await runExample(
        directory,
        `
        import assert from "node:assert/strict";
        import { ConstantSchema, ListedSchema, ReorderedSchema, InverseSchema, FieldSchema, ForwardSchema, BackwardSchema, createClient } from "./index.ts";
        const lists = [ListedSchema, ReorderedSchema, InverseSchema];
        for (const schema of [ConstantSchema, ...lists]) {
          assert.equal(schema.parse(1), 1n);
          assert.equal(schema.parse(1n), 1n);
          assert.equal(schema.safeParse(3).success, false);
        }
        assert.deepEqual(FieldSchema.parse({ n: 1 }), { n: 1n });
        for (const schema of lists) {
          assert.equal(schema.safeParse(2).data, ${keyword === "anyOf" ? "2" : "undefined"});
        }
        for (const schema of [ForwardSchema, BackwardSchema]) {
          assert.equal(schema.safeParse(0.5).success, false);
          assert.equal(schema.safeParse(2 ** 63).success, false);
        }
        const body = { constant: 1n, listed: 1n, forward: 3n, backward: 4n };
        const wire = '{"constant":1,"listed":1,"forward":3,"backward":4}';
        let reply = wire;
        const { rows } = createClient({
          baseUrl: "https://example.test",
          fetch: async request => {
            assert.equal(await request.text(), wire);
            return new Response(reply, { headers: { "content-type": "application/json" } });
          },
        });
        assert.deepEqual((await rows.save({ body })).body.data, body);
        for (const value of [":3", ":4"]) {
          reply = wire.replace(value, ":9223372036854775808");
          assert.equal((await rows.save({ body })).body.kind, "invalid");
        }
      `
      );

      expect(stdout).toBe("");
      await compileExample(
        directory,
        `
        type Constant = Assert<Equal<api.Constant, 1n>>;
        type Listed = Assert<Equal<api.Listed, ${keyword === "anyOf" ? "1n | 2" : "1n"}>>;
        type Reordered = Assert<Equal<api.Reordered, api.Listed>>;
        type Inverse = Assert<Equal<api.Inverse, api.Listed>>;
        type Field = Assert<Equal<api.Field["n"], api.Listed>>;
        type Forward = Assert<Equal<api.Forward, bigint | 2>>;
        type Backward = Assert<Equal<api.Backward, api.Forward>>;
      `
      );
    }
  );

  it("uses bigint for literals that can only match an int64 alternative", async () => {
    const nil = { type: "null" };

    const values = { enum: [1, "ok", "other", null, true] };

    const mixed = {
      type: ["integer", "string", "boolean", "null"],
      format: "int64",
    };

    const allowed = { ...mixed, pattern: "^ok$", not: { type: "boolean" } };

    const measurements = [
      { type: ["integer", "number"], format: "int64" },
      nil,
    ];

    const schemas = {
      Id: exact,
      Values: values,
      Filtered: {
        allOf: [record({ n: allowed }), record({ n: ref("Values") })],
      },
      Reversed: { allOf: [record({ n: values }), record({ n: allowed })] },
      All: { allOf: [record({ n: mixed }), record({ n: ref("Values") })] },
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

    const directory = await writeClient(await rowClient(openapi, schemas));

    const { stdout } = await runExample(
      directory,
      `
        import assert from "node:assert/strict";
        import { createClient, AmbiguousSchema, FractionSchema, MeasuredSchema, OrdinarySchema,
          SelectedSchema, SharedSchema, SplitSchema, FilteredSchema, ReversedSchema, AllSchema } from "./index.ts";
        for (const schema of [FilteredSchema, ReversedSchema]) {
          assert.deepEqual(schema.parse({ n: 1 }), { n: 1n });
          for (const n of ["ok", null]) assert.deepEqual(schema.parse({ n }), { n });
          for (const n of ["other", true]) {
            assert.equal(schema.safeParse({ n }).success, false);
            assert.deepEqual(AllSchema.parse({ n }), { n });
          }
        }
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
        assert.equal(MeasuredSchema.parse(1), 1n);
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
        type Filtered = Assert<Equal<api.Filtered["n"], 1n | "ok" | null>>;
        type Reversed = Assert<Equal<api.Reversed["n"], api.Filtered["n"]>>;
        type All = Assert<Equal<api.All["n"], 1n | "ok" | "other" | null | true>>;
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
