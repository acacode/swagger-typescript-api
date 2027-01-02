import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument, validators } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const integer = { type: "integer" };
const numeric = { type: "array", items: integer };

const array = { type: "array" };
const nonempty = { ...array, minItems: 1 };

const lengths = {
  OnlyEmpty: { oneOf: [array, nonempty] },
  Nonempty: { ...array, allOf: [true, { minItems: 1 }] },
  Nullable: { oneOf: [ref("Nonempty"), array, { type: "null" }] },
  Inverted: { oneOf: [array, { ...array, not: { maxItems: 0 } }] },
  Positive: { oneOf: [array, { ...array, maxItems: 0 }] },
  Covered: { oneOf: [array, nonempty, { ...array, maxItems: 0 }] },
  NonNumeric: { oneOf: [array, { ...nonempty, items: integer }] },
  Contains: { oneOf: [array, { ...array, contains: integer }] },
  Bounded: { oneOf: [array, { ...nonempty, maxItems: 1 }] },
};

describe("Exclusive array lengths", () => {
  it("validates the original alternatives", async () => {
    const accepts = await validators("3.1.2", lengths);
    expect(accepts("OnlyEmpty", [])).toBeTruthy();
    expect(accepts("OnlyEmpty", [1])).toBeFalsy();
    expect(accepts("NonNumeric", ["x"])).toBeTruthy();
    expect(accepts("Contains", ["x"])).toBeTruthy();
    expect(accepts("Bounded", [1, 2])).toBeTruthy();
  });

  it.each([...fetchModes, "standalone"] as const)(
    "excludes lengths guaranteed to match a rival in %s",
    async (mode) => {
      const source = schemaDocument("3.1.2", lengths);

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        const empty: api.OnlyEmpty = [];
        empty.push(/*TS2345*/1/*end*/);
        const /*TS2322*/both/*end*/: api.OnlyEmpty = [1];
        const nullable: api.Nullable[] = [null, []];
        const named: api.Nullable = [/*TS2322*/1/*end*/];
        const /*TS2322*/inverted/*end*/: api.Inverted = [1];
        const positive: api.Positive = [1];
        positive.push("two");
        const /*TS2322*/zero/*end*/: api.Positive = [];
        type Covered = Assert<Equal<api.Covered, never>>;
        const partial: api.NonNumeric & api.Contains = ["x"];
        const longer: api.Bounded = [1, 2];
        `
      );

      expect(issues).toStrictEqual([]);
    }
  );
});

describe.each([...fetchModes, "standalone"] as const)(
  "Exclusive arrays (%s)",
  (mode) => {
    it("combines the guard with the referenced items", async () => {
      const source = schemaDocument("3.1.2", {
        Numbers: numeric,
        Flags: { type: "array", items: { type: "boolean" } },
        Tokens: {
          type: "array",
          items: { type: "string" },
          contains: { const: "ok" },
        },
        Row: {
          type: ["array", "null"],
          prefixItems: [true, ref("Value")],
          minItems: 2,
          maxItems: 3,
          oneOf: [ref("Numbers"), ref("Flags"), { type: "null" }],
        },
        Value: integer,
        Closed: {
          type: "object",
          properties: { x: true },
          additionalProperties: false,
          oneOf: [{ items: integer }, ref("Tokens")],
        },
        Lists: {
          type: ["array", "string"],
          oneOf: [{ items: integer }, ref("Tokens")],
        },
        Exclusive: { oneOf: [ref("Numbers"), ref("Flags")] },
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
      declare const row: api.Row;
      type Nullable = Assert<Equal<Extract<api.Row, null>, null>>;
      if (row !== null) {
        row.at(0) satisfies number | undefined;
        row.push(/*TS2345*/false/*end*/);
      }
      const names: api.Lists = ["ok"];
      names.push("next");
      names.push(/*TS2345*/3/*end*/);
      const lists: api.Lists[] = ["ok", [], [2], ["ok"]];
      const object: api.Closed = { x: 1 };
      const good: api.Exclusive[] = [[true], [2]];
      const /*TS2322*/empty/*end*/: api.Exclusive = [];
      `
      );

      expect(issues).toStrictEqual([]);
    });
  }
);

describe.each([...fetchModes, "standalone"] as const)(
  "Tuple constraints (%s)",
  (mode) => {
    it("checks required positions after combining allOf length bounds", async () => {
      const items = { items: integer };

      const pair = {
        type: ["array", "string"],
        prefixItems: [true, integer],
        minItems: 1,
        maxItems: 3,
        anyOf: [items, { items: { type: "boolean" } }],
      };

      const source = schemaDocument("3.1.2", {
        Pair: { ...pair, allOf: [{ minItems: 2 }] },
        Optional: pair,
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        declare const pair: api.Pair;
        if (typeof pair !== "string") {
          pair.at(0) satisfies number | undefined;
          pair.push(1);
          pair.push(/*TS2345*/false/*end*/);
        }
        const rows: api.Pair[] = ["", [1, 2], [1, 2, 3]];
        const single: api.Optional = [true];
        const /*TS2322*/short/*end*/: api.Pair = [1];
        `
      );

      expect(issues).toStrictEqual([]);
    });
  }
);
