import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { doc, fetchModes, generateForMode } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const text = { type: "string" };
const list = { type: "array", items: text };
const notFalse = { not: { const: false } };

const multiple = {
  ...notFalse,
  properties: { tag: { const: "many" }, values: list },
  required: ["tag", "values"],
};

const single = {
  properties: { tag: { const: "one" }, values: text },
  required: ["tag", "values"],
};

const schemas = {
  Multiple: multiple,
  Single: single,
  Either: { anyOf: [ref("Multiple"), ref("Single")] },
  Named: { type: "object", ...ref("Either") },
  Adjacent: {
    type: "object",
    anyOf: [multiple, { ...ref("Single"), ...notFalse }],
  },
  Combined: {
    type: "object",
    anyOf: [multiple, { allOf: [ref("Single"), notFalse] }],
  },
  Excluded: {
    type: "object",
    anyOf: [{ ...multiple, not: { type: "object" } }, single],
  },
  Mixed: { type: "object", anyOf: [ref("Multiple"), single] },
  Tree: {
    type: "object",
    anyOf: [
      {
        ...multiple,
        properties: { ...multiple.properties, next: ref("Tree") },
      },
      { ...single, not: { const: true } },
    ],
  },
  Directed: {
    type: "object",
    anyOf: [multiple, single].map(({ properties }) => ({
      ...notFalse,
      properties: {
        ...properties,
        id: { ...text, readOnly: true },
        secret: { ...text, writeOnly: true },
      },
      required: ["tag", "values", "id", "secret"],
    })),
  },
};

const source = doc({
  openapi: "3.1.2",
  paths: {},
  components: { schemas },
});

describe.each(fetchModes)("Negation under object choices (%s)", (mode) => {
  it("preserves discriminants across checked and referenced alternatives", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      declare const mixed: api.Mixed, named: api.Named, tree: api.Tree;
      if (mixed.tag === "one") mixed.values satisfies string;
      if (named.tag === "many") named.values satisfies string[];
      declare const adjacent: api.Adjacent, combined: api.Combined, excluded: api.Excluded;
      if (adjacent.tag === "one") adjacent.values satisfies string;
      if (combined.tag === "one") combined.values satisfies string;
      excluded.tag satisfies "one";
      if (tree.tag === "many") {
        tree.values satisfies string[];
        tree.next satisfies api.Tree | undefined;
      }
      declare const input: api.DirectedInput, output: api.Directed;
      if (input.tag === "many") input.values satisfies string[];
      if (output.tag === "one") output.values satisfies string;
      input.secret satisfies string;
      output.id satisfies string;
      const raw: api.Multiple[] = [true, null, [1], { tag: "many", values: [] }];
      const /*TS2322*/rejected/*end*/: api.Multiple = false;
      const /*TS2322*/scalar/*end*/: api.Mixed = true;
      const /*TS2322*/array/*end*/: api.Named = [];
      const yes: api.Tree = { tag: "many", values: [], next: { tag: "one", values: "" } };
      const no = { tag: "many", values: "bad" } as const;
      const /*TS2322*/wrong/*end*/: api.Mixed = no;
      `
    );

    expect(issues).toStrictEqual([]);
  });
});
