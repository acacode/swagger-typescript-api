import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const integer = { type: "integer" };
const numeric = { type: "array", items: integer };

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
