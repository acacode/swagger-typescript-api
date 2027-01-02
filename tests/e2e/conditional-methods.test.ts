import { describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const branch = (key: "then" | "else", value: Raw) => ({ [key]: value });
const count = { type: "integer" };
const text = { type: "string" };
const flag = { type: "boolean" };

const parent = {
  type: "object",
  properties: { known: count, flag, label: text, reason: count },
  required: ["known"],
  additionalProperties: count,
  if: { properties: { flag: { const: true } } },
};

const label = { required: ["label"], properties: { label: text } };
const reason = { required: ["reason"], properties: { reason: count } };

const source = schemaDocument("3.1.2", {
  Label: label,
  Reason: reason,
  Conditional: {
    ...parent,
    ...branch("then", { $ref: "#/components/schemas/Label" }),
    else: { $ref: "#/components/schemas/Reason" },
  },
  Inline: {
    ...parent,
    ...branch("then", { type: "object", ...label }),
    else: { type: "object", ...reason },
  },
  Text: {
    ...parent,
    additionalProperties: text,
    ...branch("then", label),
    else: reason,
  },
});

source.value.paths = {
  "/save": {
    post: {
      operationId: "save",
      tags: ["items"],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Conditional" },
          },
        },
      },
      responses: { 204: { description: "Saved" } },
    },
  },
};

describe("Typed indexes on conditional objects", () => {
  it.each([...fetchModes, "standalone"] as const)(
    "checks own methods against the fallback in %s",
    async (mode) => {
      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
          const own: api.Conditional = { known: 1, flag: false, reason: 1, constructor: 17 };
          const label: api.Conditional = { known: 1, label: "ok", toString: 2 };
          const plain: api.Conditional = { known: 1, label: "ok" };
          const saved = { known: 1, flag: false, reason: 1, constructor: 17 } as const;
          const valid: api.Conditional = saved;
          const text: api.Text = { known: 1, label: "ok", valueOf: "custom" };
          const wrong: api.Conditional = { known: 1, label: "ok", /*TS2322*/constructor/*end*/: "bad" };
          const /*TS2322*/missing/*end*/: api.Conditional = { known: 1, flag: false, constructor: 17 };
          declare const model: api.Conditional;
          const copy: api.Conditional = { ...model };
          declare const inline: api.Inline;
          const spread: api.Inline = { ...inline, extra: 1 };
        `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it.each(fetchModes)(
    "forwards a conditional object with referenced arms in %s",
    async (mode) => {
      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        declare const items: api.Client["items"], model: api.Conditional;
        items.save({ body: model });
        items.save({ body: { ...model } });
        function forward<T extends api.Conditional>(body: T) { items.save({ body }); }
        function relay<T extends api.SaveInput>(request: T) { items.save(request); }
        items.save({ /*TS2322*/body/*end*/: { known: 1, flag: false } });
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );
});
