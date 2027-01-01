import { describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

function choice(name: string, reverse: boolean, guard?: Raw) {
  const node = ref(`${name}Node`);
  const left = ref(`${name}Left`);
  const right = ref(`${name}Right`);

  return {
    [name]: {
      anyOf: reverse ? [right, left] : [left, right],
      unevaluatedItems: false,
    },
    [`${name}Left`]: { ...node, required: ["x"] },
    [`${name}Right`]: { allOf: [node, guard ?? { minimum: 1 }] },
    [`${name}Node`]: {
      properties: { n: ref(name) },
      patternProperties: { "^n": left, e$: right },
    },
  };
}

describe("Recursive pattern values", () => {
  it("checks nested request choices against their matching patterns", async () => {
    const source = schemaDocument("3.1.2", {
      Root: {
        anyOf: [ref("Left"), ref("Right")],
        unevaluatedProperties: { type: "integer" },
        unevaluatedItems: false,
      },
      Left: { ...ref("Shared"), properties: { x: { const: 1 } } },
      Right: { allOf: [ref("Shared"), { required: ["x"] }] },
      Shared: {
        properties: { n: ref("Root") },
        patternProperties: { "^n": ref("Left"), e$: ref("Right") },
      },
    });

    source.value.paths = {
      "/items": {
        post: {
          operationId: "save",
          tags: ["items"],
          requestBody: {
            required: true,
            content: { "application/json": { schema: ref("Root") } },
          },
          responses: { 204: { description: "Saved" } },
        },
      },
    };

    const issues = await consumerDiagnostics(
      await generateForMode(source, "default"),
      `
        declare const items: api.Client["items"];
        const child = { n: { n: 0 }, x: 1 };
        items.save({ body: child });
        items.save({ body: { n: { n: { n: 0 } }, x: 1 } });
        items.save({ /*TS2322*/body/*end*/: { n: { x: 2 } } });
        items.save({ /*TS2322*/body/*end*/: { n: { n: 0 }, extra: false } });
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it.each([...fetchModes, "standalone"] as const)(
    "checks required keys under an open recursive choice in %s",
    async (mode) => {
      const source = schemaDocument("3.1.2", {
        ...choice("Forward", false),
        ...choice("Reversed", true),
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        declare const a: api.Forward, b: api.Reversed;
        const forward: api.Forward & api.Reversed = a;
        const reversed: api.Reversed & api.Forward = b;
        interface Item { x: number }
        declare const row: { ne: Item };
        function relay<T extends typeof row>(value: T): api.Forward { return value; }
        const saved: api.Reversed = row;
        const own: api.ForwardNode = { propertyIsEnumerable: 1, toString: 2, constructor: 3 };
        const child: api.Forward = { ne: { x: 1, propertyIsEnumerable: 1, toString: 2 } };
        declare const node: Extract<api.ForwardNode, Record<string, unknown>>;
        if (node.next && typeof node.next === "object") node.next.toString();
        const other: api.Forward = { ne: 1, extra: {}, n: { x: 1 } };
        declare const tuple: { ne: readonly [1] };
        const array: api.Forward = tuple;
        const invalid = { ne: {} };
        const /*TS2322*/missing/*end*/: api.Forward = invalid;
        const /*TS2322*/reverse/*end*/: api.Reversed = invalid;
        const invalidChild = { n: { x: 1, next: {} } };
        const /*TS2322*/nested/*end*/: api.Forward = invalidChild;
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it.each([...fetchModes, "standalone"] as const)(
    "keeps primitive exclusions on recursive patterns in %s",
    async (mode) => {
      const guard = { not: { type: "string" } };

      const source = schemaDocument("3.1.2", {
        ...choice("Forward", false, guard),
        ...choice("Reversed", true, guard),
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        const plain: api.Forward = "ok";
        const row: api.Forward = { ne: 1, next: "ok", value: false, n: null };
        const child: api.Reversed = { ne: { x: 1, propertyIsEnumerable: 1, toString: 2 } };
        interface Item { x: number }
        declare const saved: { ne: Item; value: readonly [1] };
        const valid: api.Forward = saved;
        declare const node: Extract<api.ForwardNode, Record<string, unknown>>;
        if (node.next && typeof node.next === "object") node.next.toString();
        const /*TS2322*/forward/*end*/: api.Forward = { ne: "a" };
        const /*TS2322*/reverse/*end*/: api.Reversed = { ne: "a" };
        const nested = { n: null, ne: "a" };
        const /*TS2322*/withKey/*end*/: api.Forward = nested;
        const /*TS2322*/reversedWithKey/*end*/: api.Reversed = nested;
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it("retains int64 from neighbouring fields, patterns and allOf members", async () => {
    const int64 = { type: "integer", format: "int64" };
    const fields = { properties: { value: int64 } };
    const patternProperties = { e$: ref("NonText") };

    const source = schemaDocument("3.1.2", {
      NonText: {
        properties: { child: ref("NonText") },
        not: { type: "string" },
      },
      Fields: { patternProperties, ...fields },
      Patterns: { patternProperties: { ...patternProperties, "^val": int64 } },
      Members: { allOf: [{ patternProperties }, fields] },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
      const fields: api.Fields = { value: 1n };
      const patterns: api.Patterns = { value: 1n };
      const members: api.Members = { value: 1n };
      const invalid = { note: "a" };
      const /*TS2322*/text/*end*/: api.Fields = invalid;
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("combines required fields where a prefix and suffix overlap", async () => {
    const source = schemaDocument("3.1.2", {
      Registry: {
        patternProperties: { "^item-": ref("Item"), "-end$": ref("End") },
      },
      Item: { ...ref("Registry"), required: ["id"] },
      End: { ...ref("Registry"), required: ["end"] },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
      const single: api.Registry = { "item-a": { id: 1 }, "a-end": { end: true } };
      const both: api.Registry = {
        "item-end": { id: 1, end: true, propertyIsEnumerable: 1, toString: 2 }
      };
      type Entries = Extract<api.Registry, Record<string, unknown>>;
      interface Entry { id: number; end: boolean; toString?: never }
      interface Rows { [key: string]: number | Entry }
      function relay<T extends Rows>(rows: T): Entries { return rows; }
      declare const entries: Entries;
      entries.toString();
      const own = { toString: "x", constructor: 1, ...entries };
      const method: string = own.toString;
      const constructor: number = own.constructor;
      const first = { "item-end": { id: 1 } };
      const last = { "item-end": { end: true } };
      const /*TS2322*/suffix/*end*/: api.Registry = first;
      const /*TS2322*/prefix/*end*/: api.Registry = last;
    `
    );

    expect(issues).toStrictEqual([]);
  });
});
