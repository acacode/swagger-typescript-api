import { describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, fetchModes, generateForMode } from "../support.ts";

const branch = (key: "then" | "else", value: Raw) => ({ [key]: value });
const count = { type: "integer" };
const text = { type: "string" };

const parent = {
  type: "object",
  properties: {
    known: count,
    flag: { type: "boolean" },
    label: text,
    reason: count,
  },
  required: ["known"],
  if: { properties: { flag: { const: true } } },
  ...branch("then", { properties: { label: text }, required: ["label"] }),
  else: { properties: { reason: count }, required: ["reason"] },
};

const schemas = {
  Count: { ...parent, additionalProperties: count },
  Text: { ...parent, additionalProperties: text },
  Big: { ...parent, additionalProperties: { ...count, format: "int64" } },
  Open: { ...parent, additionalProperties: true },
};

function save(name: string) {
  const schema = { $ref: `#/components/schemas/${name}` };

  return {
    post: {
      operationId: `save${name}`,
      tags: ["items"],
      requestBody: {
        required: true,
        content: { "application/json": { schema } },
      },
      responses: { 204: { description: "Saved" } },
    },
  };
}

const source = doc({
  openapi: "3.1.2",
  paths: Object.fromEntries(
    Object.keys(schemas).map((name) => [`/${name}`, save(name)])
  ),
  components: { schemas },
});

describe.each(fetchModes)("Conditional JSON indexes (%s)", (mode) => {
  it("checks extra keys against the parent on both branches", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const items: api.Client["items"];
        declare const model: api.Count, request: api.SaveCountInput;
        const selected = { known: 1, flag: false, reason: 2 } as const;
        const saved = { body: { ...selected, constructor: 1.5 } } as const;
        function forward<T extends { known: 1; label: string; extra: 2 }>(body: T) {
          items.saveCount({ body });
        }
        function fractional<T extends { known: 1; label: string; extra: 1.5 }>(body: T) {
          items.saveCount(/*TS2345*/{ body }/*end*/);
        }
        items.saveCount(request);
        items.saveCount({ body: model });
        items.saveCount({ body: { known: 1, label: "ok", constructor: 17 } });
        items.saveCount({ body: { ...selected, extra: 2 } });
        items.saveText({ body: { ...selected, valueOf: "ok" } });
        items.saveBig({ body: { ...selected, extra: 1n } });
        items.saveOpen({ body: { ...selected, extra: 1.5 } });
        items.saveBig({ /*TS2322*/body/*end*/: { ...selected, extra: 1 } });
        items.saveCount({ /*TS2322*/body/*end*/: { known: 1, label: "ok", extra: true } });
        items.saveCount({ /*TS2322*/body/*end*/: { ...selected, toString: "bad" } });
        items.saveCount({ /*TS2322*/body/*end*/: { ...selected, extra: 1.5 } });
        items.saveCount(/*TS2345*/saved/*end*/);
        items.saveText({ /*TS2322*/body/*end*/: { ...selected, extra: 1 } });
      `
    );

    expect(issues).toStrictEqual([]);
  });
});
