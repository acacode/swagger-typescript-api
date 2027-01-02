import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { doc, generateForMode } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

const send = (operationId: string, name: string) => ({
  post: {
    operationId,
    tags: ["items"],
    requestBody: {
      required: true,
      content: { "application/*": { schema: ref(name) } },
    },
    responses: { 204: { description: "Done" } },
  },
});

describe("JSON bodies selected from a media range", () => {
  it("forwards a closed model with or without its implicit Blob alternative", async () => {
    const source = doc({
      openapi: "3.1.2",
      components: {
        schemas: {
          Tag: {
            type: "object",
            properties: { tag: { type: "string" } },
            additionalProperties: false,
          },
          Label: { allOf: [ref("Tag"), { type: "object" }] },
          Trait: {
            type: "object",
            properties: { tag: { type: "string" }, valueOf: true },
            additionalProperties: false,
          },
          Item: {
            type: "object",
            properties: { id: { type: "integer" } },
            required: ["id"],
            additionalProperties: false,
          },
        },
      },
      paths: {
        "/labels": send("label", "Label"),
        "/items": send("save", "Item"),
        "/traits": send("trait", "Trait"),
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, "default"),
      `
      declare const items: api.Client["items"];
      const contentType = "application/json";
      type Label = api.LabelInput<typeof contentType>;
      type Item = Extract<api.SaveInput<typeof contentType>, {contentType: typeof contentType}>;
      function label<T extends Label["body"]>(body: T) {
        return items.label({contentType, body});
      }
      function save<T extends Item["body"]>(body: T) {
        return items.save({contentType, body});
      }
      function indexed<T extends {tag: string, 0: string}>(body: T) {
        return items.label({contentType, /*TS2322*/body/*end*/});
      }
      function sized<T extends {tag: string, size: number}>(body: T) {
        return items.label({contentType, /*TS2322*/body/*end*/});
      }
      type Tagged = {tag: string};
      function branded<T extends Tagged & boolean>(body: T) {
        return items.trait({contentType, /*TS2322*/body/*end*/});
      }
      declare const extra: Tagged & {extra: number}, wrong: {tag: number};
      declare const scalar: Tagged & boolean, rows: Tagged & number[];
      declare const form: Tagged & FormData, params: Tagged & URLSearchParams;
      declare const blob: Tagged & Blob;
      items.label({contentType, body: blob});
      items.label({contentType, /*TS2322*/body/*end*/: extra});
      items.label({contentType, /*TS2322*/body/*end*/: wrong});
      items.label({contentType, /*TS2322*/body/*end*/: scalar});
      items.label({contentType, /*TS2322*/body/*end*/: rows});
      items.label({contentType, /*TS2322*/body/*end*/: form});
      items.label({contentType, /*TS2322*/body/*end*/: params});
      items.save({contentType, /*TS2322*/body/*end*/: {}});
    `
    );

    expect(issues).toStrictEqual([]);
  });
});
