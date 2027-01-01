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

describe("Intersections with string indexes", () => {
  it("accepts own method keys on fresh literals with two independent choices", async () => {
    const varying = ["string", "number"];
    const fixed = ["string", "null"];

    const schemas = {
      Row: {
        type: "object",
        allOf: [
          { anyOf: choices("x", varying) },
          { anyOf: choices("y", varying).toReversed() },
        ],
      },
      Fixed: {
        type: "object",
        allOf: [{ anyOf: choices("x", fixed) }, { anyOf: choices("y", fixed) }],
      },
      Mixed: {
        type: "object",
        allOf: [
          { anyOf: choices("x", varying) },
          { anyOf: choices("y", fixed) },
        ],
      },
    };

    const result = await generateForMode(
      schemaDocument("3.1.2", schemas),
      "standalone"
    );

    const issues = await consumerDiagnostics(
      result,
      `
      const red: api.Row = { x: "red", y: "red", constructor: 7 };
      const blue: api.Row = { x: "blue", y: "blue", toString: null };
      const both: api.Row = { x: "red", y: "blue", constructor: "ok" };
      const fixed: api.Fixed = { x: "blue", y: "red", toString: null };
      type Red = Extract<api.Row, { x: "red" }>;
      type Blue = Extract<api.Fixed, { x: "blue" }>;
      type Colours = Assert<Equal<Red["y"], "red" | "blue">>;
      type Other = Assert<Equal<Blue["y"], "red" | "blue">>;
      const stored = { x: "red", y: "blue", constructor: 7 } as const;
      const /*TS2322*/invalid/*end*/: api.Row = stored;
      const /*TS2322*/badIndex/*end*/: api.Fixed = stored;
      const mixed: api.Mixed = { x: "red", y: "red", /*TS2322*/extra/*end*/: 7 };
      const /*TS2322*/wrong/*end*/: api.Fixed["x"] = "green";
      `
    );

    expect(issues).toStrictEqual([]);

    const accepts = await validators("3.1.2", schemas);
    expect(accepts("Row", { x: "red", y: "red", constructor: 7 })).toBeTruthy();
    expect(accepts("Row", { x: "red", y: "blue", constructor: 7 })).toBeFalsy();
    expect(
      accepts("Fixed", { x: "blue", y: "red", toString: null })
    ).toBeTruthy();
    expect(accepts("Mixed", { x: "red", y: "red", extra: 7 })).toBeFalsy();
  });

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

  it("keeps numeric and null choices tied to their extra keys", async () => {
    function row(
      choice: string,
      other: number | null,
      index: string | string[]
    ) {
      return {
        type: "object",
        allOf: names.map((name) => ({
          [choice]: [-2, other].map((value) => ({
            type: "object",
            properties: { [name]: { const: value } },
            required: [name],
            additionalProperties: value === -2 ? { type: index } : true,
          })),
        })),
      };
    }

    const schemas = {
      Integers: row("anyOf", 3, "integer"),
      Numbers: row("anyOf", 1.5, "number"),
      Nullable: row("oneOf", null, ["number", "null"]),
    };

    const result = await generateForMode(
      schemaDocument("3.1.2", schemas),
      "standalone"
    );

    const open = Object.fromEntries(names.map((name) => [name, 3]));
    const mixed = { ...open, x16: -2 };
    const nil = Object.fromEntries(names.map((name) => [name, null]));

    const issues = await consumerDiagnostics(
      result,
      `
      const open = ${JSON.stringify(open)} as const;
      const mixed = ${JSON.stringify(mixed)} as const;
      const nil = ${JSON.stringify(nil)} as const;
      const any: api.Integers = { ...open, extra: "ok" };
      const numbers: api.Integers = { ...mixed, extra: 5 };
      const valid: api.Nullable = { ...nil, x0: -2, extra: null };
      const stored = { ...mixed, extra: null };
      const /*TS2322*/bad/*end*/: api.Integers = stored;
      const /*TS2322*/invalid/*end*/: api.Nullable = { ...nil, x0: -2, extra: "bad" };
      type Integer = Assert<Equal<api.Integers["x0"], -2 | 3>>;
      type Fraction = Assert<Equal<api.Numbers["x16"], -2 | 1.5>>;
      type Nullable = Assert<Equal<api.Nullable["x16"], -2 | null>>;
      `
    );

    expect(issues).toStrictEqual([]);

    const accepts = await validators("3.1.2", schemas);
    expect(accepts("Integers", { ...open, extra: "ok" })).toBeTruthy();
    expect(accepts("Integers", { ...mixed, extra: null })).toBeFalsy();
    expect(accepts("Nullable", { ...nil, x0: -2, extra: null })).toBeTruthy();
    expect(accepts("Nullable", { ...nil, x0: -2, extra: "bad" })).toBeFalsy();
  });

  it("widens an index for null only when the index excludes null", async () => {
    const allOf = names.map((name) => ({
      anyOf: [null, 2].map((value) => ({
        type: "object",
        properties: { [name]: { const: value } },
        required: [name],
        additionalProperties: {
          type:
            value === null ? ["number", "null", "string"] : ["number", "null"],
        },
      })),
    }));

    const source = schemaDocument("3.1.2", {
      Row: { type: "object", allOf },
      Narrow: {
        type: "object",
        properties: { x: { const: null } },
        additionalProperties: { type: "number" },
      },
    });

    const result = await generateForMode(source, "standalone");
    expect(result.diagnostics).toMatchObject([
      {
        code: "SCHEMA_APPROXIMATION",
        source: { pointer: "/components/schemas/Narrow" },
      },
    ]);

    const nil = Object.fromEntries(names.map((name) => [name, null]));

    const issues = await consumerDiagnostics(
      result,
      `
      const nil = ${JSON.stringify(nil)} as const;
      const valid: api.Row = { ...nil, extra: "ok" };
      const mixed: api.Row = { ...nil, x0: 2, extra: null };
      const /*TS2322*/invalid/*end*/: api.Row = { ...nil, x0: 2, extra: "bad" };
      type Index = Assert<Equal<api.Row[string], number | string | null>>;
      type Narrow = Assert<Equal<api.Narrow[string], number | null>>;
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("retains incompatible and int64 indexes on named property reads", async () => {
    const fields = {
      type: "object",
      properties: { count: { const: 3 }, empty: { const: null } },
      additionalProperties: true,
    };

    const index = {
      type: "object",
      properties: {},
      additionalProperties: { type: "integer" },
    };

    const source = schemaDocument("3.1.2", {
      Plain: { allOf: [fields, index] },
      Exact: {
        allOf: [
          fields,
          {
            ...index,
            additionalProperties: { type: "integer", format: "int64" },
          },
        ],
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
      type Plain = Assert<Equal<api.Plain["count"], 3 | undefined>>;
      type Absent = Assert<Equal<api.Plain["empty"], undefined>>;
      type Exact = Assert<Equal<api.Exact["count"], 3n | undefined>>;
      `
    );

    expect(issues).toStrictEqual([]);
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
