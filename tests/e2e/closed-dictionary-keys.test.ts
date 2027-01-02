import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const closed = { type: "object", additionalProperties: false };
const dictionary = { ...closed, patternProperties: { "^a": true } };
const field = { type: "string" };

const schemas = {
  Entries: dictionary,
  Combined: {
    allOf: [
      { type: ["object", "array"], items: field },
      { ...dictionary, properties: { id: field } },
    ],
  },
  Several: {
    ...closed,
    patternProperties: { "^item-": true, "-id$": {}, "-part-": true },
  },
  Methods: { ...closed, patternProperties: { "^c": true } },
  Labels: { ...closed, patternProperties: { "^a": field } },
  Open: { ...dictionary, additionalProperties: true },
};

describe("Closed dictionary keys", () => {
  it.each([...fetchModes, "standalone"] as const)(
    "restricts unknown values to declared key patterns (%s)",
    async (mode) => {
      const source = schemaDocument("3.1.2", schemas);
      source.value.paths = {
        "/save": {
          post: {
            operationId: "save",
            tags: ["items"],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Entries" },
                },
              },
            },
            responses: { 204: { description: "Done" } },
          },
        },
      };

      const calls =
        mode === "standalone"
          ? ""
          : `
            declare const items: api.Client["items"];
            interface Empty {}
            interface Names { ax: number }
            declare const named: Names, empty: Empty, saved: { body: Names };
            items.save({ body: named });
            items.save({ body: empty });
            items.save(saved);
            items.save({ body: { a: 1, ax: false } });
          `;

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
          const entries: api.Entries = { a: 1, ax: false };
          const extra: api.Entries = { /*TS2353*/other/*end*/: true };
          const own: api.Entries = { /*TS2322*/constructor/*end*/: 1 };
          const alias: api.Combined = { id: "abc", a: {} };
          const combo: api.Combined = { id: "abc", /*TS2322*/toString/*end*/: 1 };
          const many: api.Several = { "item-a": 1, "b-id": null, "a-part-b": [] };
          const bad: api.Several = { /*TS2353*/other/*end*/: true };
          const ok: api.Methods = { constructor: "valid" };
          const anyKey: api.Open = { other: true };
          const incompatible = { a: "ok", unrelated: 1 };
          const /*TS2322*/wrong/*end*/: api.Labels = incompatible;
          interface Child extends api.Entries { ab: boolean }
          interface Broad { [k: string]: string; a: string }
          declare const broad: Broad;
          const compatible: api.Entries = broad;
          const inherited: string = entries.toString();
          const spread = { toString: "ok", ...entries };
          const read: string = spread.toString;
          const value: unknown = entries["ax"];
          ${calls}
        `
      );

      expect(issues).toStrictEqual([]);
    }
  );
});
