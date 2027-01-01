import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { doc, fetchModes, generateForMode } from "../support.ts";

const schema = (type: "integer" | "number") => ({
  type: "object",
  properties: { id: { type } },
  required: ["id"],
  additionalProperties: false,
});

const save = (operationId: string) => ({
  post: {
    operationId,
    tags: ["items"],
    requestBody: {
      required: true,
      content: {
        "application/*": { schema: schema("integer") },
        "application/other+json": { schema: schema("number") },
      },
    },
    responses: { 204: { description: "Saved" } },
  },
});

describe.each(fetchModes)("Integer fields on media ranges (%s)", (mode) => {
  it("checks a bounded fractional literal only for the selected JSON body", async () => {
    const source = doc({
      openapi: "3.1.2",
      paths: { "/save": save("save"), "/copy": save("copy") },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      declare const items: api.Client["items"];
      const contentType = "application/json";
      const other = "application/other+json";
      type Input = api.SaveInput<typeof contentType>;
      const handler: (input:Input)=>Promise<api.SaveResult> = items.save;
      const copy: typeof items.copy<typeof contentType> = items.save<typeof contentType>;
      declare const args: Parameters<typeof items.save<typeof contentType>>;
      const input: Input = args[0];

      function valid<T extends {id:number}>(body:T) {
        return items.save({contentType,body});
      }
      function fractional<T extends {id:1.5}>(body:T) {
        items.save({contentType:other,body});
        return items.save({contentType,/*TS2322*/body/*end*/});
      }
      function union<T extends {id:1}|{id:1.5}>(body:T) {
        return items.save({contentType,/*TS2322*/body/*end*/});
      }
      type Choice = {contentType:typeof contentType,body:{id:1}}
                  | {contentType:typeof other,body:{id:1.5}};
      function send<T extends Choice>(request:T) { return items.save(request) }
      declare const selected: Choice;
      items.save(selected);
      items.save({contentType:other,body:{id:1.5}});
      items.save({contentType,/*TS2322*/body/*end*/:{id:1.5}});
    `
    );

    expect(issues).toStrictEqual([]);
  });
});
