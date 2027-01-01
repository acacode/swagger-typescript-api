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
