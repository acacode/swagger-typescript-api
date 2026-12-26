import { describe, expect, it } from "vitest";

import type { Plugin } from "../../src/index.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, pets } from "../support.ts";
import { javascript } from "./javascript.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

const plugin = {
  name: "previous-contracts",
  mapSchema({ schema }) {
    if (schema["discriminator"] !== undefined) {
      return { discriminator: "tagged" };
    }

    return schema["type"] === "object"
      ? { omitUndeclaredRequired: ["removed", "id", "extra"] }
      : undefined;
  },
  mapScalar: ({ format }) => (format === "uuid" ? "number" : undefined),
} satisfies Plugin;

function source(openapi: string) {
  const choices = [ref("Text"), ref("Sequence")];

  const discriminator = {
    propertyName: "type",
    mapping: {
      text: ref("Text").$ref,
      label: ref("Text").$ref,
      list: ref("Sequence").$ref,
    },
  };

  return doc({
    openapi,
    paths: {},
    components: {
      schemas: {
        Text: {
          type: "object",
          properties: { id: { type: "string", format: "uuid" } },
          required: ["id", "removed"],
        },
        Sequence: {
          type: "object",
          properties: { items: { type: "array", items: ref("Entry") } },
          required: ["items"],
        },
        Entry: { oneOf: choices, discriminator },
        Alternative: { anyOf: choices, discriminator },
        Implicit: { anyOf: choices, discriminator: { propertyName: "kind" } },
        Envelope: {
          allOf: [
            ref("Entry"),
            {
              type: "object",
              required: ["version"],
              properties: { version: { type: "integer" } },
            },
          ],
        },
        Indexed: {
          type: "object",
          required: ["extra"],
          additionalProperties: { type: "boolean" },
        },
      },
    },
  });
}

describe.each(["3.0.3", "3.1.0"])(
  "Schema projections in OpenAPI %s",
  (openapi) => {
    it("tags individual alternatives without changing shared and recursive references", async () => {
      const result = await pets({
        source: source(openapi),
        client: false,
        plugins: [plugin],
      });

      const issues = await consumerDiagnostics(
        result,
        `
      type Expected = ({ type: "text" | "label" } & api.Text) | ({ type: "list" } & api.Sequence);
      type CheckOne = Assert<Equal<api.Entry, Expected>>;
      type CheckAny = Assert<Equal<api.Alternative, Expected>>;
      type CheckImplicit = Assert<Equal<api.Implicit["kind"], "Text" | "Sequence">>;
      type Kept = Assert<Equal<api.Indexed["extra"], boolean>>;
      type Untagged = Assert<Equal<api.Text, {id: number}>>;
      const nested: api.Envelope = { version: 2, type: "list", items: [{type: "label", id: 1}] };
      function read(item: api.Entry) {
        return item.type === "list" ? item.items.length : item.id;
      }
    `
      );

      expect(issues).toStrictEqual([]);
    });

    it("leaves validation and standard standalone contracts unchanged by default", async () => {
      for (const client of [true, false]) {
        const result = await pets({
          source: source(openapi),
          client,
          plugins: client
            ? [
                {
                  name: plugin.name,
                  mapSchema: (view) => plugin.mapSchema(view),
                },
              ]
            : [],
        });

        const issues = await consumerDiagnostics(
          result,
          `
        type NoTag = Assert<Equal<api.Entry, api.Text | api.Sequence>>;
        type Required = Assert<Equal<api.Text, {id: string; removed: unknown}>>;
      `
        );

        expect(issues).toStrictEqual([]);
      }
    });
  }
);

describe("Projection errors", () => {
  it("rejects malformed standalone schema projection settings", async () => {
    for (const choice of [
      { discriminator: "invalid" },
      { omitUndeclaredRequired: [42] },
      {},
    ]) {
      const options = {
        source: source("3.1.0"),
        client: false,
        plugins: [{ name: "invalid", mapSchema: () => choice }],
      };

      const result = await javascript.generate(options);

      expect(result.diagnostics.at(-1)?.code).toBe("PLUGIN_SCHEMA");
      expect(result).not.toHaveProperty("files");
    }
  });
});
