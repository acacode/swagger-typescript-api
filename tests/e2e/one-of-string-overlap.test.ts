import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const closed = {
  type: "object",
  additionalProperties: false,
  patternProperties: { "^a$": { type: "string" } },
};

const reference = (name: string) => ({ $ref: `#/components/schemas/${name}` });

const schemas = {
  Enumerated: {
    allOf: [
      reference("Closed"),
      { oneOf: [reference("Allowed"), reference("StartsWithS")] },
    ],
  },
  Prefixed: {
    allOf: [
      closed,
      {
        oneOf: [
          {
            type: "object",
            properties: { a: { type: "string", pattern: "^x" } },
          },
          { type: "object", properties: { c: { type: "number" } } },
        ],
      },
    ],
  },
};

describe("String overlaps in closed oneOf requests", () => {
  it.each(fetchModes)(
    "checks literals without narrowing generic forwards in %s",
    async (mode) => {
      const source = schemaDocument("3.1.2", {
        ...schemas,
        Closed: closed,
        Allowed: {
          type: "object",
          properties: { a: { enum: ["s", "sx", "x"] } },
        },
        StartsWithS: { type: "object", properties: { a: { pattern: "^s" } } },
      });

      source.value.paths = Object.fromEntries(
        Object.keys(schemas).map((name) => [
          `/${name}`,
          {
            post: {
              tags: ["items"],
              operationId: `save${name}`,
              requestBody: {
                required: true,
                content: {
                  "application/json": {
                    schema: reference(name),
                  },
                },
              },
              responses: { 204: { description: "Done" } },
            },
          },
        ])
      );

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        declare const items: api.Client["items"];
        interface S { a: "s" }
        interface X { a: "x" }
        declare const s: S, x: X, savedS: {body: S}, savedX: {body: X};
        items.saveEnumerated({body: x});
        items.saveEnumerated(savedX);
        items.saveEnumerated({body: {a: "sy"}});
        items.saveEnumerated({/*TS2322*/body/*end*/: s});
        items.saveEnumerated(/*TS2345*/savedS/*end*/);
        items.saveEnumerated({body: {/*TS2322*/a/*end*/: "sx"}});
        items.savePrefixed({body: s});
        items.savePrefixed(savedS);
        items.savePrefixed({body: {a: "constructor"}});
        items.savePrefixed({/*TS2322*/body/*end*/: x});
        items.savePrefixed(/*TS2345*/savedX/*end*/);
        items.savePrefixed({body: {/*TS2322*/a/*end*/: "x界"}});
        function relay<T extends Uppercase<string>>(a: T) {
          return items.savePrefixed({body: {a}});
        }
        function forward<T extends api.SaveEnumeratedInput>(input: T) {
          return items.saveEnumerated(input);
        }
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );
});
