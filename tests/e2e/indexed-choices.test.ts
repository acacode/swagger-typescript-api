import { describe, expect, it } from "vitest";

import { generate } from "../../src/index.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument, validators } from "../schema.ts";
import { contents, generateForMode } from "../support.ts";

const names = Array.from({ length: 17 }, (_, i) => `x${i}`);

function choices(name: string, redIndex: string | string[]) {
  return ["red", "blue"].map((colour) => ({
    type: "object",
    properties: { [name]: { const: colour, description: `Choose ${colour}` } },
    required: [name],
    additionalProperties: {
      type: colour === "blue" ? ["string", "null"] : redIndex,
    },
  }));
}

describe("Intersections with two different string indexes", () => {
  it("applies each selected index to extra keys, including own method names", async () => {
    const schemas = {
      Row: {
        type: "object",
        allOf: names.map((name) => ({ anyOf: choices(name, "string") })),
      },
      Reordered: {
        type: "object",
        allOf: names.map((name, i) => {
          const arms = choices(name, ["string", "number"]);

          return { oneOf: i % 2 ? arms.toReversed() : arms };
        }),
      },
    };

    const result = await generateForMode(
      schemaDocument("3.1.2", schemas),
      "standalone"
    );

    expect(contents(result)).toContain("Choose red");
    expect(contents(result)).toContain("Choose blue");

    const red = Object.fromEntries(names.map((name) => [name, "red"]));
    const blue = Object.fromEntries(names.map((name) => [name, "blue"]));
    const mixed = { ...red, x16: "blue" };

    const issues = await consumerDiagnostics(
      result,
      `
      const red = ${JSON.stringify(red)} as const;
      const blue = ${JSON.stringify(blue)} as const;
      const mixed = ${JSON.stringify(mixed)} as const;
      const stored = { ...mixed, extra: null };
      const open: api.Row = { ...blue, extra: null };
      const number: api.Reordered = { ...red, extra: 5 };
      const own: api.Row = { ...mixed, toString: "ok" };
      const other: api.Reordered = { ...mixed, constructor: "ok" };
      const saved: api.Reordered = mixed;
      const /*TS2322*/invalid/*end*/: api.Row = stored;
      const /*TS2322*/left/*end*/: api.Reordered = stored;
      const /*TS2322*/right/*end*/: api.Reordered = { ...mixed, extra: 5 };
      const /*TS2322*/missing/*end*/: api.Row = { x0: "red" };
      const /*TS2322*/wrong/*end*/: api.Row["x0"] = "green";
      type Last = Assert<Equal<api.Reordered["x16"], "red" | "blue">>;
      type Extra = Assert<Equal<api.Row[string], string | null>>;
      type Either = Assert<Equal<api.Reordered[string], string | number | null>>;
      `
    );

    expect(issues).toStrictEqual([]);

    const accepts = await validators("3.1.2", schemas);

    for (const name of ["Row", "Reordered"]) {
      expect([
        accepts(name, { ...blue, extra: null }),
        accepts(name, { ...red, extra: 5 }),
        accepts(name, { ...mixed, toString: "ok", constructor: "ok" }),
        accepts(name, { ...mixed, extra: null }),
        accepts(name, { ...mixed, extra: 5 }),
        accepts(name, { ...mixed, x0: "green" }),
        accepts(name, { x0: "red" }),
      ]).toStrictEqual([
        true,
        name === "Reordered",
        true,
        false,
        false,
        false,
        false,
      ]);
    }
  });

  it("still bounds independent pairs of correlated fields", async () => {
    const allOf = names.map((name) => ({
      anyOf: choices(name, ["string", "number"]).map((arm, i) => ({
        ...arm,
        required: [name, `${name}Copy`],
        properties: {
          ...arm.properties,
          [`${name}Copy`]: { const: i ? "b" : "a" },
        },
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
