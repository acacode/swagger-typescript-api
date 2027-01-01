import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

function choice(name: string, reverse: boolean) {
  const node = ref(`${name}Node`);
  const left = ref(`${name}Left`);
  const right = ref(`${name}Right`);

  return {
    [name]: {
      anyOf: reverse ? [right, left] : [left, right],
      unevaluatedItems: false,
    },
    [`${name}Left`]: { ...node, required: ["x"] },
    [`${name}Right`]: { allOf: [node, { minimum: 1 }] },
    [`${name}Node`]: {
      properties: { n: ref(name) },
      patternProperties: { "^n": left, e$: right },
    },
  };
}

describe("Recursive pattern values", () => {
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
