import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { describe, expect, it, vi } from "vitest";

import * as Sta from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import type { ClientOptions, HttpCase } from "../../src/runtime/types.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, fetchModes, generateForMode, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";

const integer = { type: "integer" };
const text = { type: "string" };
const array = { type: "array", items: integer };
const mixed = { ...array, prefixItems: [text, integer] };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

type Submit = (input: {
  body: (string | number)[];
}) => Promise<HttpCase<string, number, unknown>>;

async function generate(schema: Raw) {
  const content = { "application/json": { schema } };

  const post = {
    operationId: "submit",
    requestBody: { required: true, content },
    responses: { 200: { description: "Values", content } },
  };

  const source = doc({ openapi: "3.1.0", paths: { "/items": { post } } });
  const directory = await temporaryClientDirectory();
  await Sta.write(await pets({ source }), { directory });

  const { createClient } = await vi.importActual<{
    createClient: (config: ClientOptions) => { items: { submit: Submit } };
  }>(pathToFileURL(join(directory, "index.ts")).href);

  return createClient;
}

describe("Generated array bounds (#652)", () => {
  it.each(fetchModes)(
    "keeps distinct array bounds in dictionary indexes (%s)",
    async (mode) => {
      const long = { minItems: 2 };
      const short = { maxItems: 1 };
      const dictionary = { type: "object", properties: { b: long } };
      const extra = { type: "object", additionalProperties: { minItems: 3 } };

      const schemas = {
        Mixed: { ...dictionary, additionalProperties: { pattern: "^x" } },
        Both: { ...extra, properties: { b: long, c: short } },
        Reverse: { ...extra, properties: { c: short, b: long } },
        Same: { ...dictionary, additionalProperties: { minItems: 2 } },
      };

      const content = { "application/json": { schema: ref("Mixed") } };

      const post = {
        operationId: "submit",
        requestBody: { required: true, content },
        responses: { 200: { description: "Echo", content } },
      };

      const source = doc({
        openapi: "3.1.2",
        components: { schemas },
        paths: { "/items": { post } },
      });

      const result = await generateForMode(source, mode);

      const issues = await consumerDiagnostics(
        result,
        `
        const { submit } = api.createClient().items;
        submit({ body: { a: [] } });
        submit({ body: { a: [], b: [1, 2] } });
        submit({ body: { /*TS2322*/b/*end*/: [1] } });
        const both: api.Both = { a: [1, 2, 3], b: [1, 2], c: [] };
        const reverse: api.Reverse = { c: [], b: [1, 2] };
        const same: api.Same = { /*TS2322*/a/*end*/: [] };
      `
      );

      expect(issues).toStrictEqual([]);

      const widened = result.diagnostics
        .filter((issue) => issue.message.includes("dictionary index"))
        .map((issue) => issue.source?.pointer ?? "");

      expect(widened.toSorted()).toStrictEqual([
        "/components/schemas/Both",
        "/components/schemas/Mixed",
        "/components/schemas/Reverse",
      ]);
    }
  );

  it.each(fetchModes)(
    "keeps bounds and item types through array and limit aliases (%s)",
    async (mode) => {
      const limits = { minItems: 1, maxItems: 2 };
      const either = { type: ["array", "string"], minLength: 1 };

      const choice = {
        anyOf: [
          { items: integer },
          { type: "array", items: text, contains: { const: "yes" } },
        ],
      };

      const schemas = {
        Numbers: array,
        First: ref("Numbers"),
        Next: ref("First"),
        Limits: limits,
        Size: ref("Limits"),
        Lower: { minItems: 1 },
        Upper: { maxItems: 2 },
        Local: { allOf: [ref("First"), limits] },
        Named: { allOf: [ref("Next"), ref("Size")] },
        Reverse: { allOf: [ref("Size"), ref("Numbers")] },
        Typed: { allOf: [ref("Next"), { type: "array", ...limits }] },
        Prefix: { allOf: [ref("Next"), { prefixItems: [true], ...limits }] },
        Split: {
          ...either,
          items: integer,
          allOf: [ref("Lower"), ref("Upper")],
        },
        Mixed: { ...either, allOf: [ref("Size")] },
        Checked: { ...either, ...choice, allOf: [ref("Limits")] },
        Untyped: { ...choice, allOf: [limits] },
        Id: { ...integer, format: "int64", allOf: [ref("Size")] },
      };

      const source = doc({ openapi: "3.1.2", components: { schemas } });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        type Row = [number, number?];
        type Local = Assert<Equal<api.Local, Row>>;
        type Named = Assert<Equal<api.Named, Row>>;
        type Reverse = Assert<Equal<api.Reverse, Row>>;
        type Split = Assert<Equal<api.Split, Row | string>>;
        type Mixed = Assert<Equal<api.Mixed, [unknown, unknown?] | string>>;
        declare const typed: api.Typed, prefix: api.Prefix;
        typed[0] satisfies number;
        prefix.length satisfies 1 | 2;
        typed.push(2);
        typed.push(/*TS2345*/"x"/*end*/);
        prefix.push(/*TS2345*/"x"/*end*/);
        type Bounded = api.Checked | api.Untyped | api.Size;
        type Empty = Assert<[] extends Bounded ? false : true>;
        type Long = Assert<[1, 2, 3] extends Bounded ? false : true>;
        const checked: (api.Checked & api.Untyped)[] = [[1], ["yes", "ok"], "ok"];
        const numbers: api.Checked = [1], untyped: api.Untyped = [1];
        numbers.push(/*TS2345*/"x"/*end*/);
        untyped.push(/*TS2345*/"x"/*end*/);
        interface Entry { id: number }
        declare const entry: Entry;
        const limits: api.Size[] = [1, true, "ok", null, { id: 1 }, entry, [1]];
        const id: api.Id = 1n;
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it.each(fetchModes)(
    "checks tuple mutations against every allOf item constraint (%s)",
    async (mode) => {
      const prefixItems = [{ ...integer, minimum: 2 }];
      const limits = { minItems: 1, maxItems: 2 };
      const bounds = { prefixItems, ...limits };
      const either = { type: ["array", "string"], minLength: 1 };
      const allOf = [{ items: integer }];

      const schemas = {
        Fixed: { type: "array", ...bounds, allOf },
        Prefix: { ...either, ...bounds, allOf },
        Mixed: { ...either, allOf: [limits] },
        Typed: { ...either, items: integer, allOf: [limits] },
        Limits: limits,
        Numbers: array,
        Named: { allOf: [ref("Numbers"), bounds] },
        Bounded: { allOf: [limits, ref("Numbers")] },
        Alias: ref("Numbers"),
        Chained: { allOf: [ref("Alias"), bounds] },
        Reused: { allOf: [ref("Fixed"), bounds] },
        NamedLimits: { allOf: [array, ref("Limits")] },
        Pair: { allOf: [ref("Numbers"), ref("Limits")] },
        Checked: { ...array, uniqueItems: true },
        BoundedCheck: { allOf: [ref("Checked"), limits] },
        Split: {
          allOf: [
            { type: "array", prefixItems: [true] },
            ref("Numbers"),
            limits,
          ],
        },
        Open: {
          ...array,
          allOf: [{ prefixItems: [{ const: 2 }], minItems: 1 }],
        },
        Empty: { type: "array", maxItems: 0, allOf },
        Impossible: { ...array, minItems: 3, allOf: [bounds] },
        Forbidden: false,
        Short: {
          type: "array",
          prefixItems: [integer, ref("Forbidden")],
          minItems: 1,
          allOf,
        },
        Nested: {
          type: "array",
          items: { ...array, minItems: 1 },
          allOf: [{ items: { type: "array", maxItems: 2 } }],
        },
        Recursive: {
          type: "array",
          items: { allOf: [ref("Recursive"), { type: "array", maxItems: 1 }] },
        },
        PairLimit: { type: "array", maxItems: 2 },
        Linked: {
          type: "array",
          items: { allOf: [ref("PairLimit"), ref("Linked")] },
        },
      };

      const source = doc({ openapi: "3.1.2", components: { schemas } });
      const result = await generateForMode(source, mode);

      const issues = await consumerDiagnostics(
        result,
        `
        const fixed: api.Fixed = [2];
        fixed.push(3);
        fixed.push(/*TS2345*/"x"/*end*/);
        const prefix: api.Prefix = [2];
        prefix.push(/*TS2345*/"x"/*end*/);
        const named: api.Named = [2, 3];
        named.push(/*TS2345*/"x"/*end*/);
        type Fixed = Assert<Equal<api.Fixed, [number, number?]>>;
        type Prefix = Assert<Equal<api.Prefix, api.Fixed | string>>;
        type Mixed = Assert<Equal<api.Mixed, [unknown, unknown?] | string>>;
        type Typed = Assert<Equal<api.Typed, api.Prefix>>;
        const limits: api.Limits[] = [1, "ok", {}, null, [1]];
        type Named = Assert<Equal<api.Named, api.Fixed>>;
        type Bounded = Assert<Equal<api.Bounded, api.Fixed>>;
        const chained: api.Chained = [2], reused: api.Reused = [2];
        chained.push(/*TS2345*/"x"/*end*/);
        reused.push(/*TS2345*/"x"/*end*/);
        type NamedLimits = Assert<Equal<api.NamedLimits, api.Fixed>>;
        type Pair = Assert<Equal<api.Pair, api.Fixed>>;
        type BoundedCheck = Assert<Equal<api.BoundedCheck, api.Fixed>>;
        type Split = Assert<Equal<api.Split, api.Fixed>>;
        type Open = Assert<Equal<api.Open, [2, ...number[]]>>;
        type Empty = Assert<Equal<api.Empty, []>>;
        type Impossible = Assert<Equal<api.Impossible, never>>;
        type Short = Assert<Equal<api.Short, [number]>>;
        type Nested = Assert<Equal<api.Nested, api.Fixed[]>>;
        const recursive: api.Recursive = [[], []];
        const nested: api.Recursive = [[[[]]]];
        nested[0]?.[0]?.push(/*TS2345*/1/*end*/);
        const linked: api.Linked = [[[[[], []]]]];
        type TooMany = Assert<[[[], []]] extends api.Recursive ? false : true>;
        type TooDeep = Assert<[[[[[], []]]]] extends api.Recursive ? false : true>;
        type TooWide = Assert<[[[[[], [], []]]]] extends api.Linked ? false : true>;
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it.each(fetchModes)(
    "keeps each dimension bounded when allOf constrains a different axis (%s)",
    async (mode) => {
      const plane = { type: "array", items: array };
      const cube = { type: "array", items: plane };

      const allOf = [
        { ...cube, maxItems: 41 },
        { ...cube, items: { ...plane, maxItems: 41 } },
        { ...cube, items: { ...plane, items: { ...array, maxItems: 41 } } },
      ];

      const schemas = { Cube: { allOf } };
      const source = doc({ openapi: "3.1.2", components: { schemas } });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        const cube: api.Cube = [[[1, 2], []]];
        cube[0]?.[0]?.push(/*TS2345*/"x"/*end*/);
        type Plane = NonNullable<api.Cube[number]>;
        type Row = NonNullable<Plane[number]>;
        type Width = api.Cube["length"];
        type Bounds = Assert<Equal<Extract<Width, 41 | 42>, 41>>;
        type Height = Assert<Equal<Plane["length"], Width>>;
        type Depth = Assert<Equal<Row["length"], Width>>;
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it("compiles large homogeneous and mixed arrays with usable element types", async () => {
    const schemas = {
      Values: { ...array, maxItems: 129 },
      Large: { ...mixed, maxItems: 1_000_000 },
      Many: {
        ...array,
        prefixItems: Array.from({ length: 129 }, () => integer),
        items: false,
      },
      Closed: { ...mixed, items: false },
      Impossible: { ...array, minItems: 130, maxItems: 129 },
      Empty: { ...array, maxItems: 0 },
    };

    const source = doc({ openapi: "3.1.0", components: { schemas } });
    const result = await pets({ source });
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: "SCHEMA_APPROXIMATION" })
    );

    const issues = await consumerDiagnostics(
      result,
      `
      const values: api.Values = [1];
      // Large bounds must preserve the item type.
      const invalid: api.Values = [/*TS2322*/"a"/*end*/];
      const large: api.Large = ["a", 1, 2];
      const many: api.Many = [1, 2];
      // The prefix starts with a string.
      const wrong: api.Large = [/*TS2322*/1/*end*/, 2];
      type Closed = Assert<Equal<api.Closed, [string?, number?]>>;
      type Impossible = Assert<Equal<api.Impossible, never>>;
      type Empty = Assert<Equal<api.Empty, []>>;
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it.each([
    { schema: { ...array, maxItems: 0 }, min: 0, max: 0 },
    { schema: { ...array, maxItems: 128 }, min: 0, max: 128 },
    { schema: { ...array, maxItems: 129 }, min: 0, max: 129 },
    { schema: { ...array, minItems: 130 }, min: 130, max: Infinity },
    {
      schema: { ...array, prefixItems: [true], minItems: 1 },
      min: 1,
      max: Infinity,
    },
    { schema: { ...mixed, minItems: 129, maxItems: 129 }, min: 129, max: 129 },
    { schema: { ...mixed, maxItems: 5000 }, min: 0, max: 5000 },
    {
      schema: { allOf: [array, { minItems: 2 }, { maxItems: 130 }] },
      min: 2,
      max: 130,
    },
    { schema: { ...mixed, items: false }, min: 0, max: 2 },
    { schema: { ...array, prefixItems: [text, false] }, min: 0, max: 1 },
  ])(
    "checks $min to $max elements on both sides of Fetch",
    async ({ schema, min, max }) => {
      const createClient = await generate(schema);

      const values = (length: number) =>
        Array.from({ length }, (_, index) =>
          index === 0 && "prefixItems" in schema ? "first" : index
        );

      const upper = max === Infinity ? min + 2 : max;
      const sizes = gs.integers({ minValue: 0, maxValue: upper + 1 });
      await new Hegel(async (tc) => {
        const length = tc.draw(
          gs.oneOf(
            sizes,
            gs.sampledFrom([Math.max(0, min - 1), min, upper, upper + 1])
          )
        );

        const valid = length >= min && length <= max;
        const body = values(length);

        const fetch = vi
          .fn<typeof globalThis.fetch>()
          .mockResolvedValue(Response.json(body));

        const { submit } = createClient({
          baseUrl: "https://example.test",
          fetch,
        }).items;

        const [attempt] = await Promise.allSettled([submit({ body })]);

        expect(attempt.status).toBe(valid ? "fulfilled" : "rejected");
        expect(
          attempt.status === "rejected" && attempt.reason instanceof TypeError
        ).toBe(!valid);
        expect(fetch).toHaveBeenCalledTimes(Number(valid));

        const reply =
          attempt.status === "fulfilled"
            ? attempt.value
            : await submit({ body: values(min) });

        expect(reply).toMatchObject({
          status: 200,
          body: valid ? { kind: "decoded", data: body } : { kind: "invalid" },
        });
        expect(fetch).toHaveBeenCalledOnce();
      })
        .settings({ testCases: 24 })
        .databaseKey(`sta.array-bounds.${min}.${max}`)
        .run();
    }
  );
});
