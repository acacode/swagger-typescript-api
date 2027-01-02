import { describe, expect, it } from "vitest";

import { generate } from "../../src/index.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument, validators } from "../schema.ts";
import { generateForMode } from "../support.ts";

const nullable = ["object", "null"];
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const names = Array.from({ length: 17 }, (_, index) => `v${index}`);

const field = (name: string, colour: string) => ({
  type: nullable,
  properties: { [name]: { const: colour } },
  required: [name],
});

const columns = names.map((name) => [field(name, "red"), field(name, "blue")]);

describe("Intersections of nullable choices", () => {
  it("counts null matches for each choice and the enclosing object", async () => {
    const any = columns.map((anyOf) => ({ anyOf }));
    const one = columns.map((oneOf) => ({ oneOf }));

    const schemas = {
      Any: { type: "object", allOf: any },
      One: { type: "object", allOf: one },
      Nullable: { type: nullable, allOf: any },
      Twice: { allOf: one },
      Red: field("v0", "red"),
      Blue: { ...field("v0", "blue"), type: "object" },
      First: { oneOf: [ref("Red"), ref("Blue")] },
      Once: { allOf: [ref("First"), ...any.slice(1)] },
    };

    const result = await generateForMode(
      schemaDocument("3.1.2", schemas),
      "standalone"
    );

    const row = Object.fromEntries(names.map((name) => [name, "red"]));

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const row = ${JSON.stringify(row)} as const;
      const valid: api.Any & api.One & api.Once & api.Twice & api.Nullable = { ...row, v0: "blue" };
      const empty: api.Nullable & api.Once & api.Red & api.First = null;
      const /*TS2322*/invalid/*end*/: api.Any | api.One | api.Twice = null;
      const /*TS2322*/wrong/*end*/: api.Any["v16"] = "yellow";
      const /*TS2322*/missing/*end*/: api.One = { v0: "red" };
      const /*TS2322*/scalar/*end*/: api.Once = false;
      `
    );

    expect(diagnostics).toStrictEqual([]);

    const accepts = await validators("3.1.2", schemas);

    for (const name of ["Any", "One", "Nullable", "Once", "Twice"]) {
      expect(accepts(name, row)).toBeTruthy();
      expect(accepts(name, { ...row, v16: "yellow" })).toBeFalsy();
      expect(accepts(name, null)).toBe(name === "Nullable" || name === "Once");
    }
  });

  it("keeps the expansion limit when two fields vary together", async () => {
    const allOf = names.map((name) => ({
      anyOf: ["red", "blue"].map((colour) => ({
        type: nullable,
        properties: {
          [name]: { const: colour },
          [`${name}Copy`]: { const: colour },
        },
        required: [name, `${name}Copy`],
      })),
    }));

    const source = schemaDocument("3.1.2", { Row: { type: "object", allOf } });
    const result = await generate({ source, client: false });
    expect(result.ok ? undefined : result.diagnostics.at(-1)).toMatchObject({
      code: "SCHEMA_EXPANSION",
      source: { pointer: "/components/schemas/Row" },
    });
  });
});
