import { describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { generateForMode } from "../support.ts";

function record(properties: Raw) {
  return { type: "object", properties, required: Object.keys(properties) };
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
});
