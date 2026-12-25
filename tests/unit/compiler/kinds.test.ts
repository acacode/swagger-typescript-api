import { describe, expect, it } from "vitest";

import { kindAnalysis } from "../../../src/dialects/predicate.ts";
import type { Raw } from "../../../src/ir.ts";
import { schemaDocument } from "../../schema.ts";
import { document, read } from "../input/helpers.ts";

const integer = { type: "integer" };
const number = { type: "number" };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

const field = (type: string) => ({
  field: { $dynamicAnchor: "field", type },
});

async function evaluate(models: Raw, version = "3.2.1") {
  const { graph, schemas } = await read(
    version === "2.0"
      ? document({ swagger: version, definitions: models })
      : { source: schemaDocument(version, models) }
  );

  return (kind: string) => {
    const analysis = kindAnalysis(graph, kind);

    return Object.fromEntries(
      schemas
        .entries()
        .map(([name, node]) => [name, analysis.evaluate(node)] as const)
    );
  };
}

describe("Abstract JSON kinds", () => {
  it("keeps the integer subset distinct through complements and intersections", async () => {
    const analyse = await evaluate({
      Integer: integer,
      Fraction: { type: "number", not: ref("Integer") },
      Exclusive: { oneOf: [integer, number] },
      Both: { allOf: [ref("Exclusive"), integer] },
      Either: { anyOf: [integer, ref("Fraction")] },
      Guarded: { if: integer, else: ref("Fraction") },
      Range: { type: "number", minimum: 0 },
      Int64: { ...integer, format: "int64" },
    });

    expect(analyse("number")).toMatchObject({
      Fraction: null,
      Exclusive: null,
      Both: false,
      Either: true,
      Guarded: true,
      Range: null,
    });
    expect(analyse("integer")).toMatchObject({
      Fraction: false,
      Exclusive: false,
      Int64: null,
    });
  });

  it("decides finite kinds and keeps applicable assertions undecided", async () => {
    const analyse = await evaluate({
      Empty: { const: null },
      Flag: { enum: [false, true] },
      Partial: { const: false },
      Union: { oneOf: [{ const: true }, ref("Partial")] },
      Guard: { not: { type: "object", required: ["id"] } },
      Custom: { type: "string", format: "custom" },
      Sibling: { ...ref("Flag"), type: "null" },
    });

    expect(analyse("null")).toMatchObject({ Empty: true });
    expect(analyse("boolean")).toMatchObject({
      Empty: false,
      Flag: true,
      Partial: null,
      Union: true,
      Sibling: false,
    });
    expect(analyse("object")).toMatchObject({ Guard: null });
    expect(analyse("array")).toMatchObject({ Guard: true });
    expect(analyse("string")).toMatchObject({ Custom: null });
  });

  it("keeps Swagger nullability on the reference and its aliases", async () => {
    const id = { $ref: "#/definitions/Id" };
    const maybe = { ...id, "x-nullable": true, type: "object" };

    const analyse = await evaluate(
      {
        Id: integer,
        Maybe: maybe,
        Alias: { $ref: "#/definitions/Maybe" },
        Composed: { allOf: [maybe] },
        RequiredId: { allOf: [maybe, id] },
        OptionalId: { allOf: [id], "x-nullable": true },
      },
      "2.0"
    );

    expect(analyse("null")).toStrictEqual({
      Id: false,
      Maybe: true,
      Alias: true,
      Composed: true,
      RequiredId: false,
      OptionalId: true,
    });
    expect(analyse("integer")).toMatchObject({ Maybe: true });
    expect(analyse("object")).toMatchObject({ Maybe: false });
  });

  it("respects nullable and ignores reference siblings in the earlier dialect", async () => {
    const analyse = await evaluate(
      {
        Value: { type: "string", nullable: true },
        Alias: { ...ref("Value"), type: "object" },
        Text: { type: "string" },
        Link: { ...ref("Text"), nullable: true, "x-nullable": true },
        Local: { type: "string", nullable: true, allOf: [ref("Text")] },
        Extended: { "x-nullable": true, allOf: [ref("Text")] },
      },
      "3.0.4"
    );

    expect(analyse("null")).toMatchObject({
      Alias: true,
      Link: false,
      Local: false,
      Extended: true,
    });
    expect(analyse("object")).toMatchObject({ Alias: false });
    expect(analyse("string")).toMatchObject({ Alias: true });
  });

  it("recognises only the dependency keywords in the 2020-12 vocabularies", async () => {
    const dependencies = { a: ["b"], c: { required: ["d"] } };

    const analyse = await evaluate({
      Legacy: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        dependencies,
      },
      Names: { dependentRequired: { a: dependencies.a } },
      Schemas: { dependentSchemas: { c: dependencies.c } },
    });

    expect(analyse("object")).toStrictEqual({
      Legacy: true,
      Names: null,
      Schemas: null,
    });
    expect(analyse("string")).toStrictEqual({
      Legacy: true,
      Names: true,
      Schemas: true,
    });
  });

  it("propagates decisive results through back edges in either visit order", async () => {
    const models = {
      None: { allOf: [ref("Alias"), false] },
      Alias: ref("None"),
      All: { anyOf: [ref("Also"), true] },
      Also: ref("All"),
      Inverted: { not: ref("Alias") },
      Open: { allOf: [ref("Open")] },
      Paradox: { not: ref("Paradox") },
    };

    const expected = {
      None: false,
      Alias: false,
      All: true,
      Also: true,
      Inverted: true,
      Open: null,
      Paradox: null,
    };

    for (const input of [
      models,
      Object.fromEntries(Object.entries(models).toReversed()),
    ]) {
      const analyse = await evaluate(input);
      const observed = analyse("object");

      for (const [name, value] of Object.entries(expected)) {
        expect(observed[name], `Verdict for ${name}`).toStrictEqual(value);
      }
    }
  });

  it("keeps each binding of the same dynamic reference separate", async () => {
    const analyse = await evaluate({
      Base: { $id: "base", $dynamicRef: "#field", $defs: field("boolean") },
      ObjectUse: { $id: "record", $ref: "base", $defs: field("object") },
      StringUse: { $id: "text", $ref: "base", $defs: field("string") },
    });

    expect(analyse("object")).toStrictEqual({
      Base: false,
      ObjectUse: true,
      StringUse: false,
    });
    expect(analyse("string")).toStrictEqual({
      Base: false,
      ObjectUse: false,
      StringUse: true,
    });
  });
});
