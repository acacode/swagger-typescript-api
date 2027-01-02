import { describe, expect, it } from "vitest";

import type { Raw } from "../../../src/ir.ts";
import { consumerDiagnostics } from "../../consumer.ts";
import { schemaDocument } from "../../schema.ts";
import { generateForMode } from "../../support.ts";

describe("Cold type generation", () => {
  it("emits alternating nullable dictionaries and arrays at the input depth limit", async () => {
    let tree: Raw = { type: "integer" };

    for (let level = 0; level < 509; level += 1) {
      tree =
        level % 2 === 0
          ? { type: ["object", "null"], additionalProperties: tree }
          : { type: ["array", "null"], items: tree };
    }

    const result = await generateForMode(
      schemaDocument("3.2.1", { Tree: tree }),
      "standalone"
    );

    const issues = await consumerDiagnostics(
      result,
      `
      const valid: api.Tree = { x: [null, { y: null }] };
      const wrong: api.Tree = { /*TS2322*/x/*end*/: 0 };
    `
    );

    expect(issues).toStrictEqual([]);
  });
});
