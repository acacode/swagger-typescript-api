import { describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { generateForMode } from "../support.ts";

function record(properties: Raw) {
  return { type: "object", properties, required: Object.keys(properties) };
}

const keys = Array.from({ length: 17 }, (_, i) => `x${i}`);

function choice(name: string) {
  return {
    anyOf: ["string", "number"].map((type) => record({ [name]: { type } })),
  };
}

describe("Indexed field projections", () => {
  it("keeps own method keys required when splitting a nested product", async () => {
    function branch(name: string) {
      return record({
        child: {
          anyOf: ["red", "blue"].map((colour) =>
            record({ [name]: { const: colour } })
          ),
        },
      });
    }

    const names = Array.from({ length: 16 }, (_, i) => `x${i}`);

    const Row = {
      allOf: [
        record({ toString: {} }),
        { anyOf: [branch("first"), branch("last")] },
        ...names.map(branch),
      ],
    };

    const result = await generateForMode(
      schemaDocument("3.1.2", { Row }),
      "standalone"
    );

    const fields = Object.fromEntries(names.map((name) => [name, "red"]));

    const issues = await consumerDiagnostics(
      result,
      `
      const fields = ${JSON.stringify(fields)} as const;
      const child = { ...fields, first: "red" } as const;
      const first: api.Row = { toString: 42, child };
      const last: api.Row = { toString: "key", child: { ...fields, last: "blue" } };
      const /*TS2322*/missing/*end*/: api.Row = { child };
      const /*TS2322*/neither/*end*/: api.Row["child"] = fields;
      type Colour = Assert<Equal<api.Row["child"]["x0"], "red" | "blue">>;
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("accepts projected records under inline, named and widened indexes", async () => {
    function row(child: Raw, additionalProperties: Raw) {
      return {
        allOf: [
          { ...record({ child }), additionalProperties },
          ...keys.slice(1).map((name) => record({ child: choice(name) })),
        ],
      };
    }

    const Group = choice("x0");
    const named = { $ref: "#/components/schemas/Group" };

    const schemas = {
      Group,
      Inline: row(Group, choice("x0")),
      Named: row(named, Group),
      Mixed: row(Group, named),
      WithNumbers: row(Group, { type: "number" }),
      Siblings: {
        allOf: [
          {
            ...record({ child: Group, other: choice("x0") }),
            additionalProperties: { type: "number" },
          },
          ...keys.slice(1).map((name) => record({ child: choice(name) })),
        ],
      },
      Indexed: {
        allOf: [
          ...keys.map((name) => ({
            ...record({ child: choice(name) }),
            additionalProperties: choice(name),
          })),
          record({ child: choice("last") }),
        ],
      },
    };

    const result = await generateForMode(
      schemaDocument("3.1.2", schemas),
      "standalone"
    );

    const fields = Object.fromEntries(keys.map((name) => [name, "red"]));

    const issues = await consumerDiagnostics(
      result,
      `
      declare const child: api.Inline["child"];
      const inline: api.Inline = { child: ${JSON.stringify(fields)}, other: { x0: 2 } };
      const named: api.Named = { child };
      const mixed: api.Mixed = { child };
      const scalar: api.WithNumbers = { child, other: 2 };
      const siblings: api.Siblings = { child, other: child, extra: 1 };
      const /*TS2322*/badSibling/*end*/: api.Siblings["other"] = 1;
      const fresh: api.Indexed = { child: ${JSON.stringify({ ...fields, last: 1 })} };
      const indexed: api.Inline[string] = child;
      const widened: api.WithNumbers[string] = child;
      type Value = Assert<Equal<api.Inline[string]["x0"], string | number>>;
      const /*TS2322*/incomplete/*end*/: api.Inline["child"] = { x0: 2 };
      const /*TS2322*/invalid/*end*/: api.Inline[string] = 2;
      const /*TS2322*/wrong/*end*/: api.WithNumbers[string] = false;
      const extra: api.Mixed[string] = { /*TS2322*/x0/*end*/: false };
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("retains stricter sibling fields and dictionary constraints", async () => {
    const Row = {
      allOf: [
        {
          type: "object",
          required: ["child"],
          properties: { child: choice("x0"), other: choice("x0") },
          additionalProperties: choice("x0"),
        },
        ...keys.slice(1).map((name) => record({ child: choice(name) })),
        {
          type: "object",
          properties: { other: record({ p: { type: "number" } }) },
        },
      ],
    };

    const Narrow = {
      allOf: [
        ...Row.allOf,
        {
          type: "object",
          additionalProperties: record({ x0: { type: "number" } }),
        },
      ],
    };

    const result = await generateForMode(
      schemaDocument("3.1.2", { Row, Narrow }),
      "standalone"
    );

    const issues = await consumerDiagnostics(
      result,
      `
      declare const child: api.Row["child"];
      const other = { ...child, p: 2 };
      const row: api.Row = { child, other, extra: { x0: "ok" } };
      const /*TS2322*/missing/*end*/: api.Row["other"] = child;
      const /*TS2322*/noKey/*end*/: api.Row["other"] = { p: 1 };
      const extra: api.Narrow[string] = { x0: 2 };
      const /*TS2322*/wide/*end*/: api.Narrow[string] = child;
      type Narrow = Assert<Equal<api.Narrow["child"]["x0"], number>>;
      `
    );

    expect(issues).toStrictEqual([]);
  });
});
