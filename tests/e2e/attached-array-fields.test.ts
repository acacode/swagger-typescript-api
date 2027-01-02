import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { doc, fetchModes, generateForMode } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const integer = { type: "integer" };

const checkId = (branch: "then" | "else") => ({
  [branch]: { properties: { id: integer } },
});

const row = {
  type: "object",
  properties: { kind: true, id: integer },
  required: ["kind", "id"],
};

const conditional = {
  allOf: [
    {
      oneOf: ["large", "small"].map((kind) => ({
        ...row,
        properties: { kind: { const: kind }, id: integer },
      })),
    },
    {
      if: { properties: { kind: { const: "large" } } },
      ...checkId("then"),
    },
  ],
};

const schemas = {
  Row: row,
  Payload: {
    type: "object",
    required: ["conditional", "ordinary"],
    properties: { conditional, ordinary: ref("Row") },
  },
  Choice: {
    anyOf: [row, { type: "array", prefixItems: [ref("Choice")] }],
  },
};

function save(name: string) {
  return {
    post: {
      operationId: `save${name}`,
      tags: ["items"],
      requestBody: {
        required: true,
        content: { "application/json": { schema: ref(name) } },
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

describe.each(fetchModes)("Nested JSON requests (%s)", (mode) => {
  it("rejects named fields attached to an array when an object is required", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      interface Data { kind: "large"; id: number }
      declare const row: Data, items: api.Client["items"];
      const attached = Object.assign([], row);
      const populated = Object.assign([1], row);
      const body: api.SavePayloadInput["body"] = { conditional: row, ordinary: row };
      const saved = { body: { ...body, conditional: attached } };
      items.savePayload({ body });
      items.savePayload({ body: { ...body, conditional: row } });
      items.savePayload({ body: { ...body, /*TS2322*/conditional/*end*/: attached } });
      items.savePayload({ body: { ...body, /*TS2322*/conditional/*end*/: populated } });
      items.savePayload({ body: { ...body, /*TS2322*/ordinary/*end*/: attached } });
      items.savePayload(/*TS2345*/saved/*end*/);
      items.saveChoice({ body: [[row]] });
      items.saveChoice({ body: attached });
      function relay<T extends api.SavePayloadInput>(input: T) { return items.savePayload(input); }
      function forward<T extends Data>(body: T) { return items.saveChoice({ body }); }
      `
    );

    expect(issues).toStrictEqual([]);
  });
});
