import { describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const text = { type: "string" };
const flag = { type: "boolean" };
const integer = { type: "integer" };

function dictionary(source: string) {
  return {
    type: "object",
    patternProperties: { [source]: text },
    additionalProperties: flag,
  };
}

function save(operationId: string, schema: Raw) {
  return {
    post: {
      operationId,
      tags: ["items"],
      requestBody: {
        required: true,
        content: { "application/json": { schema } },
      },
      responses: { 204: { description: "Saved" } },
    },
  };
}

const source = schemaDocument("3.1.2", {
  Labels: dictionary("^(?:item-|meta-|tag-)"),
  Identifier: { ...integer, format: "int64" },
});

source.value.paths = {
  "/labels": save("labels", { $ref: "#/components/schemas/Labels" }),
  "/names": save("names", dictionary("^(?:owner|user||owner)$")),
  "/counts": save("counts", {
    type: "object",
    patternProperties: { "^(?:count|total)": integer },
    additionalProperties: text,
  }),
  "/ids": save("ids", {
    type: "object",
    patternProperties: {
      "^(?:item|order)": { $ref: "#/components/schemas/Identifier" },
    },
    additionalProperties: text,
  }),
  "/suffix": save("suffix", dictionary("(?:α|🙂)$")),
  "/pair": save("pair", {
    type: "object",
    properties: {
      left: dictionary("(?:val|y)"),
      right: dictionary("(?:to|x)"),
    },
    required: ["left", "right"],
    additionalProperties: integer,
  }),
  "/escaped": save("escaped", dictionary("(?:to\\|x|y)")),
  "/classes": save("classes", dictionary("(?:tag|id[12])")),
  "/nested": save("nested", dictionary("(?:prefix(?:a|b)?|end)")),
  "/open": save("open", {
    ...dictionary("^(?:to|x)"),
    additionalProperties: true,
  }),
};

describe.each(fetchModes)("Grouped request patterns (%s)", (mode) => {
  it("checks complete literal alternatives with the original anchors", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const items: api.Client["items"];
        declare const labels: api.Labels;
        items.labels({ body: labels });
        function forward<T extends { "item-id": string }>(make: () => T) {
          items.labels({ body: make() });
        }
        function scalar<T extends string, U extends number>(item: T, total: U) {
          items.labels({ body: { "item-id": item } });
          items.counts({ body: { total } });
        }
        function wrong<T extends { "item-id": boolean }>(body: T) {
          items.labels(/*TS2345*/{ body }/*end*/);
        }
        function callable<T extends () => { "item-id": string }>(body: T) {
          items.labels(/*TS2345*/{ body }/*end*/);
        }
        items.ids({ body: { itemId: 1n, label: "ok" } });
        items.counts({ /*TS2322*/body/*end*/: { total: 1.5 } });
        items.labels({ body: { "item-a": "a", "meta-": "b", "tag-c": "c", "xitem-a": false } });
        items.names({ body: { owner: "a", user: "b", "": "empty", ownerId: true } });
        items.suffix({ body: { "x🙂": "ok", "α": "ok", "αx": false } });
        const left = { valueOf: "ok" };
        const bad = { left, right: { misc: "text" } };
        items.pair({ body: { left, right: { toString: "ok", next: "ok", misc: false } } });
        items.labels({ /*TS2322*/body/*end*/: { "tag-1": false } });
        items.labels({ /*TS2322*/body/*end*/: { "xitem-a": "bad" } });
        items.names({ /*TS2322*/body/*end*/: { ownerId: "bad" } });
        items.names({ /*TS2322*/body/*end*/: { "": true } });
        items.suffix({ /*TS2322*/body/*end*/: { "🙂x": "bad" } });
        items.pair({ /*TS2322*/body/*end*/: bad });
        items.pair({ /*TS2322*/body/*end*/: { left, right: { next: false } } });

        items.escaped({ body: { "to|x": "ok", to: false, x: true, y: "ok" } });
        items.classes({ body: { id1: "ok", id3: false } });
        items.nested({ body: { prefix: "ok", prefixb: "ok", pre: false } });
        items.open({ body: { topic: undefined, toString() { return "ok"; } } });
        items.open({ body: { topic: false, toJSON() { return { topic: "ok" }; } } });
      `
    );

    expect(issues).toStrictEqual([]);
  });
});
