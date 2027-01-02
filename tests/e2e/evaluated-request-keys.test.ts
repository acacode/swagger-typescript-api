import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const pattern = { $ref: "#/components/schemas/Pattern" };
const row = { $ref: "#/components/schemas/Row" };

const source = schemaDocument("3.1.2", {
  Pattern: {
    patternProperties: { "^x-": row, "-id$": true, "^other$": true },
  },
  Row: {
    allOf: [pattern, { properties: { label: { type: "string" } } }],
    unevaluatedProperties: false,
  },
  Open: {
    allOf: [pattern, { additionalProperties: true }],
    unevaluatedProperties: false,
  },
});

function use(name: string) {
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

source.value.paths = { "/save": use("Row"), "/open": use("Open") };

describe.each(fetchModes)("Evaluated request keys (%s)", (mode) => {
  it("keeps the key patterns evaluated through allOf references", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const items: api.Client["items"];
        const outside = { label: "ok", wrong: 1 };
        items.saveRow({ body: { "x-data": 2, other: true, "a-id": 3 } });
        items.saveRow({ body: { label: "ok" } });
        items.saveRow({ body: null });
        items.saveRow({ body: [1] });
        items.saveRow({ body: "value" });
        items.saveOpen({ body: outside });
        items.saveRow({ /*TS2322*/body/*end*/: { wrong: 1 } });
        items.saveRow({ /*TS2322*/body/*end*/: outside });
      `
    );

    expect(issues).toStrictEqual([]);
  });
});
