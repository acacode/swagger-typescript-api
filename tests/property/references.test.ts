import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { describe, expect, it } from "vitest";

import type { JsonValue } from "../../src/ir.ts";
import openapi31 from "../../vendor/openapi/3.1.json" with { type: "json" };
import { document, read } from "../unit/input/helpers.ts";

const methods = Object.entries(openapi31.$defs["path-item"].properties)
  .filter(([, rule]) => "$ref" in rule && rule.$ref === "#/$defs/operation")
  .map(([key]) => key);

const missing = { $ref: "#/components/schemas/Missing" };

const data = {
  const: null,
  properties: { allowed: true, forbidden: false },
  example: missing,
  default: missing,
  examples: [missing, null],
  "x-custom": missing,
};

function nest(path: (string | number)[], value: JsonValue) {
  let result = value;

  for (const key of path.toReversed()) {
    result = key === 0 ? [result] : { [key]: result };
  }

  return result;
}

const pointerOf = (path: (string | number)[]) =>
  path
    .map(
      (part) => `/${String(part).replaceAll("~", "~0").replaceAll("/", "~1")}`
    )
    .join("");

describe("OpenAPI schema references", () => {
  it("tracks item schemas and encoding headers through nested media in 3.2 only", async () => {
    await new Hegel(async (tc) => {
      const name = tc.draw(
        gs.text({ alphabet: "a~/水", minSize: 1, maxSize: 8 })
      );

      const root = tc.draw(
        gs.sampledFrom([
          ["components", "mediaTypes", "Upload"],
          [
            "components",
            "requestBodies",
            "Upload",
            "content",
            "multipart/form-data",
          ],
        ])
      );

      const encoding = gs.sampledFrom([
        ["encoding", name],
        ["prefixEncoding", 0],
        ["itemEncoding"],
      ]);

      const headers = [
        ...tc.draw(gs.arrays(encoding, { minSize: 1, maxSize: 5 })).flat(),
        "headers",
        "X-Info",
      ];

      const suffix = tc.draw(
        gs.sampledFrom([
          ["itemSchema"],
          headers,
          [...headers, "schema"],
          [...headers, "content", "application/json", "itemSchema"],
        ])
      );

      const path = [...root, ...suffix];

      const example = {
        example: missing,
        examples: { sample: { value: missing } },
        "x-sample": missing,
      };

      const input = (openapi: string, leaf: JsonValue) =>
        document({ openapi, components: nest(path.slice(1), leaf) });

      await expect(read(input("3.2.1", example))).resolves.toMatchObject({
        diagnostics: [],
      });

      const invalid = tc.draw(gs.sampledFrom([null, 0, "string", []]));
      const header = suffix.at(-1) === "X-Info";

      await expect(
        read(input("3.2.1", header ? { schema: invalid } : invalid))
      ).rejects.toMatchObject({
        code: "SCHEMA_INVALID",
        source: { pointer: pointerOf(header ? [...path, "schema"] : path) },
      });
      await expect(read(input("3.1.2", missing))).resolves.toMatchObject({
        diagnostics: [],
      });
      await expect(read(input("3.2.1", missing))).rejects.toMatchObject({
        code: "REF_NOT_FOUND",
        source: { pointer: pointerOf([...path, "$ref"]) },
      });
    })
      .settings({ testCases: 100 })
      .databaseKey("sta.encoding-reference-pointers")
      .run();
  });

  it("distinguishes invalid schemas and broken references from example data at any depth", async () => {
    await new Hegel(async (tc) => {
      const name = tc.draw(gs.text({ alphabet: "a~/水", maxSize: 8 }));
      const method = tc.draw(gs.sampledFrom(methods));

      const body = tc.draw(
        gs.sampledFrom([["requestBody"], ["responses", "200"]])
      );

      const root = [method, ...body, "content", "application/json", "schema"];

      const step = gs.sampledFrom([
        ["properties", name],
        ["patternProperties", name],
        ["dependentSchemas", name],
        ["$defs", name],
        ["definitions", name],
        ["oneOf", 0],
        ["anyOf", 0],
        ["allOf", 0],
        ["prefixItems", 0],
        ["items", 0],
        ["items"],
        ["contains"],
        ["not"],
        ["propertyNames"],
        ["additionalProperties"],
        ["additionalItems"],
        ["unevaluatedProperties"],
        ["unevaluatedItems"],
        ["if"],
        ["then"],
        ["else"],
        ["contentSchema"],
      ]);

      const path = [
        ...root,
        ...tc.draw(gs.arrays(step, { minSize: 1, maxSize: 6 })).flat(),
      ];

      const input = (leaf: JsonValue) =>
        document({ openapi: "3.1.0", paths: { "/items": nest(path, leaf) } });

      const pointer = pointerOf(["paths", "/items", ...path]);

      const invalid = tc.draw(gs.sampledFrom([null, 0, "string"]));
      await expect(read(input(data))).resolves.toMatchObject({
        diagnostics: [],
      });
      await expect(read(input(invalid))).resolves.toMatchObject({
        diagnostics: [
          { code: "SCHEMA_INVALID", severity: "warning", source: { pointer } },
        ],
      });
      await expect(read(input(missing))).rejects.toMatchObject({
        code: "REF_NOT_FOUND",
        source: { pointer: `${pointer}/$ref` },
      });
    })
      .settings({ testCases: 100 })
      .databaseKey("sta.schema-reference-pointers")
      .run();
  });
});
