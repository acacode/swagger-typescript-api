import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { doc, fetchModes, generateForMode } from "../support.ts";

const schema = {
  oneOf: [
    { required: ["name"], properties: { name: { type: "string" } } },
    { required: ["id"], properties: { id: { type: "integer" } } },
  ],
};

function save(operationId: string, type: string) {
  return {
    post: {
      operationId,
      tags: ["items"],
      requestBody: { required: true, content: { [type]: { schema } } },
      responses: { 204: { description: "Saved" } },
    },
  };
}

const source = doc({
  openapi: "3.1.2",
  paths: {
    "/range": save("range", "application/*"),
    "/single": save("single", "application/json"),
  },
});

describe.each(fetchModes)("Projected oneOf properties (%s)", (mode) => {
  it("checks rival integer values after JSON serialisation", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const items: api.Client["items"];
        const contentType = "application/json";
        const named = { name: "x", id: Symbol() };
        const both = { contentType, body: { name: "x", id: 1 } } as const;
        const projected = { contentType, body: { name: "x", id: { toJSON: (): 1 => 1 } } } as const;
        items.range({ contentType, body: named });
        items.range({ contentType, body: { name: "x", id: Symbol() } });
        items.range({ contentType, body: { name: "x", id: () => 1 } });
        items.range({ contentType, body: { name: "x", id: { toJSON: () => undefined } } });
        items.range({ contentType, body: { name: "x", id: { toJSON: () => 1.5 } } });
        items.range({ contentType, body: { name: "x", append: 1, getAll: 1, get: 1, length: 1 } });
        items.range({ contentType, /*TS2322*/body/*end*/: { ...named, id: { toJSON: () => 1 } } });
        items.range(/*TS2345*/both/*end*/);
        items.range(/*TS2345*/projected/*end*/);
        items.single({ body: { name: "x", id: { toJSON: () => 1.5 } } });
        items.single({ /*TS2322*/body/*end*/: { name: "x", id: { toJSON: () => 1 } } });
      `
    );

    expect(issues).toStrictEqual([]);
  });
});
