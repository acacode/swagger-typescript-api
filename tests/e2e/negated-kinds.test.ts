import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument, validators } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const text = { type: "string" };
const noText = { not: text };
const row = { properties: { n: text } };
const shared = { $ref: "#/components/schemas/Shared" };
const wide = { type: "integer", format: "int64" };

const schemas = {
  NoText: noText,
  Optional: { ...row, ...noText },
  Shared: row,
  Joined: { allOf: [shared, noText] },
  Mixed: { allOf: [{ type: ["string", "number", "object", "array"] }, noText] },
  Adjacent: { ...shared, ...noText },
  NoArray: { not: { type: "array" } },
  NoObject: { prefixItems: [text], not: { type: "object" } },
  OnlyText: { ...row, not: noText },
  NoScalars: { not: { type: ["number", "string", "boolean", "null"] } },
  Conditional: { not: { if: text, else: { type: "null" } } },
  NoTrue: { not: { const: true } },
  NoInteger: { not: { type: "integer" } },
  Negative: { not: { minimum: 0 } },
  Wide: { allOf: [wide, noText] },
  Entry: { anyOf: [wide, text] },
  ViaAlias: {
    allOf: [
      { $ref: "#/components/schemas/Entry" },
      { $ref: "#/components/schemas/NoText" },
    ],
  },
  Impossible: { allOf: [text, noText] },
};

describe("Negated JSON kinds", () => {
  it.each([...fetchModes, "standalone"] as const)(
    "keeps the remaining shapes and representations in %s",
    async (mode) => {
      const result = await generateForMode(
        schemaDocument("3.1.2", schemas),
        mode
      );

      const issues = await consumerDiagnostics(
        result,
        `
        interface Row { n: string; other: 1 }
        declare const row: Row;
        const object: api.Optional & api.Joined & api.Adjacent = row;
        const dictionary: api.NoArray = { constructor: 1, toString: null };
        const generic = <T extends Row>(item: T): api.NoText => item;
        const optional: api.Optional = {};
        const typed: api.Mixed = 1;
        const tuple: api.NoObject = ["first", 1];
        const array: api.NoScalars = [];
        const bool: api.NoTrue = false;
        const fractional: api.NoInteger = 1.5;
        const number: api.Negative = -1.5;
        const wide: api.Wide & api.ViaAlias = 1n;
        const allowed: api.Conditional = false;
        const wrong = { n: 42 };
        const /*TS2322*/text/*end*/: api.NoText = "";
        const /*TS2322*/local/*end*/: api.Optional = "";
        const /*TS2322*/field/*end*/: api.Optional = wrong;
        const /*TS2322*/sibling/*end*/: api.Joined = "";
        const /*TS2322*/mixed/*end*/: api.Mixed = "";
        const /*TS2322*/adjacent/*end*/: api.Adjacent = "";
        const /*TS2322*/list/*end*/: api.NoArray = [];
        const /*TS2322*/record/*end*/: api.NoObject = {};
        const /*TS2322*/nullValue/*end*/: api.Conditional = null;
        const /*TS2322*/boolean/*end*/: api.NoTrue = true;
        const /*TS2322*/other/*end*/: api.Negative = null;
        const /*TS2322*/scalar/*end*/: api.NoScalars = 1;
        type Text = Assert<Equal<api.OnlyText, string>>;
        type Empty = Assert<Equal<api.Impossible, never>>;
        `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it("intersects the surviving kinds of independent oneOf choices", async () => {
    const allOf = Array.from({ length: 5 }, (_, index) => {
      const name = `x${index}`;

      return {
        ...noText,
        oneOf: [{ properties: { [name]: text } }, { required: [name] }],
      };
    });

    const source = schemaDocument("3.1.2", { Item: { allOf } });

    const issues = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
      const present: api.Item = { x0: 1 };
      const absent: api.Item = {};
      const /*TS2322*/excluded/*end*/: api.Item = "x";
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("reports partial exclusions and validates them at runtime", async () => {
    const source = schemaDocument("3.1.2", {
      NoText: noText,
      NoInteger: schemas.NoInteger,
    });

    const result = await generateForMode(source, "standalone");

    expect(result.diagnostics).toMatchObject([
      {
        code: "SCHEMA_APPROXIMATION",
        source: { pointer: "/components/schemas/NoInteger" },
      },
    ]);

    const accepts = await validators("3.1.2", schemas);

    expect(accepts("Joined", "x")).toBeFalsy();
    expect(accepts("Joined", { n: "x" })).toBeTruthy();
    expect(accepts("NoInteger", 1)).toBeFalsy();
    expect(accepts("NoInteger", 1.5)).toBeTruthy();
  });
});
