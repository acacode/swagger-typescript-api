import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import type { Plugin } from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import type { DecodedBody, HttpCase } from "../../src/runtime/types.ts";
import { compileConsumer, consumerDiagnostics } from "../consumer.ts";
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

  const content = { "application/json": { schema: ref("Text") } };

  return doc({
    openapi,
    paths: {
      "/texts": {
        post: {
          operationId: "submit",
          requestBody: { required: true, content },
          responses: { 200: { description: "Submitted", content } },
        },
      },
    },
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
        Open: {
          type: "object",
          required: ["extra", "id"],
          properties: { id: { type: "number" } },
          additionalProperties: true,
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
      const open: api.Open = {id: 1};
      type Declared = Assert<Equal<api.Open["id"], number>>;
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
      const example = `
          type NoTag = Assert<Equal<api.Entry, api.Text | api.Sequence>>;
          type Required = Assert<Equal<api.Text, {id: string; removed: unknown}>>;
        `;

      const standalone = await pets({ source: source(openapi), client: false });
      await compileConsumer(standalone, example);

      const result = await pets({
        source: source(openapi),
        plugins: [
          { name: plugin.name, mapSchema: (view) => plugin.mapSchema(view) },
        ],
      });

      const file = await compileConsumer(
        result,
        `
            ${example}
            export function submit(body: api.Text, fetch: typeof globalThis.fetch) {
              return api.createClient({baseUrl: "https://example.test", fetch}).texts.submit({ body });
            }
          `
      );

      const { submit } = await vi.importActual<{
        submit: (
          body: Raw,
          fetch: typeof globalThis.fetch
        ) => Promise<HttpCase<string, number, DecodedBody>>;
      }>(pathToFileURL(file).href);

      const fetch = vi.fn<typeof globalThis.fetch>();
      const incomplete = { id: "75fc4cab-70c9-42ec-9c1e-8d21e48823d0" };
      const complete = { ...incomplete, removed: true };
      await expect(submit(incomplete, fetch)).rejects.toThrow(
        "Invalid request body"
      );
      expect(fetch).not.toHaveBeenCalled();

      fetch.mockResolvedValueOnce(Response.json(incomplete));
      await expect(submit(complete, fetch)).resolves.toMatchObject({
        body: { kind: "invalid" },
      });
      fetch.mockResolvedValueOnce(Response.json(complete));
      await expect(submit(complete, fetch)).resolves.toMatchObject({
        body: { kind: "decoded", data: complete },
      });
    });
  }
);

describe("Discriminator projections", () => {
  it("matches annotated aliases on either side without discarding sibling constraints", async () => {
    const schemas = {
      Photo: {
        type: "object",
        required: ["url"],
        properties: { url: { type: "string" } },
      },
      Note: {
        type: "object",
        required: ["text"],
        properties: { text: { type: "string" } },
      },
      Image: { ...ref("Photo"), description: "An image" },
      Caption: { ...ref("Note"), title: "Caption" },
      Special: { ...ref("Photo"), required: ["extra"] },
      Item: {
        oneOf: [ref("Image"), ref("Note"), ref("Special")],
        discriminator: {
          propertyName: "kind",
          mapping: {
            picture: ref("Photo").$ref,
            image: ref("Image").$ref,
            label: ref("Caption").$ref,
          },
        },
      },
    };

    const result = await pets({
      source: doc({ openapi: "3.1.2", paths: {}, components: { schemas } }),
      client: false,
      plugins: [plugin],
    });

    await expect(
      consumerDiagnostics(
        result,
        `
      type Tags = Assert<Equal<api.Item["kind"], "picture" | "image" | "label" | "Special">>;
      function read(item: api.Item) {
        return item.kind === "label" ? item.text : item.url;
      }
    `
      )
    ).resolves.toStrictEqual([]);
  });
});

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
