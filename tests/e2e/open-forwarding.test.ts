import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { doc, fetchModes, generateForMode } from "../support.ts";

const text = { type: "string" };

const schema = {
  type: "object",
  properties: { branch: text, path: text, domain: text },
  anyOf: ["branch", "path", "domain", "visible"].map((field) => ({
    required: [field],
  })),
};

const source = doc({
  openapi: "3.1.2",
  paths: {
    "/pages": {
      put: {
        operationId: "update",
        tags: ["pages"],
        requestBody: {
          required: true,
          content: { "application/json": { schema } },
        },
        responses: { 204: { description: "Updated" } },
      },
    },
  },
});

describe.each(fetchModes)("Open JSON forwarding (%s)", (mode) => {
  it("checks an unknown choice when forwarding a request", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      declare const pages: api.Client["pages"];
      type Input = api.UpdateInput;
      function update<T extends Input>(request: T) {
        return pages.update(request);
      }
      const callback: (value: Input) => unknown = pages.update;
      type Parameter = Assert<Equal<Parameters<typeof pages.update>[0], Input>>;
      declare const request: Input;
      declare const visible: unknown;
      pages.update(request);
      pages.update({body:{visible}});
      pages.update({body:{visible:null}});
      pages.update({body:{branch:"main", visible:undefined}});
      pages.update({/*TS2375*/body/*end*/:{branch:undefined}});
      pages.update({/*TS2322*/body/*end*/:{visible:undefined}});
      pages.update({/*TS2322*/body/*end*/:{visible:()=>true}});
      pages.update({/*TS2322*/body/*end*/:{visible:{toJSON:()=>undefined}}});
      type Missing = {body:{visible:undefined}};
      declare const held: Input | Missing;
      declare const body: Input["body"] | Missing["body"];
      pages.update({/*TS2322*/body/*end*/});
      pages.update(/*TS2345*/held/*end*/);
      function mixed<T extends Input | Missing>(request: T) {
        return pages.update(/*TS2345*/request/*end*/);
      }
      function omitted<T extends Missing>(request: T) {
        return pages.update(/*TS2345*/request/*end*/);
      }
      `
    );

    expect(issues).toStrictEqual([]);
  });
});
