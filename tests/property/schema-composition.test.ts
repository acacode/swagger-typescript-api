import { describe, expect, it } from "vitest";

import { validators } from "../conformance/lean.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, pets } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const required = { required: ["x"] };

const maybe = {
  type: ["object", "integer", "null", "array"],
  properties: { x: { const: 1 }, id: { type: "integer", readOnly: true } },
};

const schemas = {
  Maybe: maybe,
  Inline: { type: "object", allOf: [maybe, required] },
  Reversed: { type: "object", allOf: [required, ref("Maybe")] },
  Nested: {
    allOf: [{ allOf: [{ type: "object" }, ref("Maybe")] }, required],
  },
  Repeated: {
    type: "object",
    allOf: [
      { type: "object" },
      { properties: { x: { type: "integer" } } },
      { propertyNames: { maxLength: 2 } },
      ref("Maybe"),
      required,
    ],
  },
};

describe("Object constraints across allOf branches", () => {
  it("preserves explicit object constraints on both projections without requiring an index signature", async () => {
    const source = doc({ openapi: "3.1.1", components: { schemas } });

    const issues = await consumerDiagnostics(
      await pets({ source }),
      `
        interface Data { x: 1 }
        declare const data: Data;
        const input: api.InlineInput = data;
        const output: api.Reversed = data;
        const nested: api.Nested = data;
        const repeated: api.RepeatedInput = data;
        // @ts-expect-error The containing object type rules out null.
        const wrong: api.Inline = null;
        // @ts-expect-error An integer satisfies only the referenced branch.
        const number: api.ReversedInput = 1;
        // @ts-expect-error The outer required list applies in the nested allOf.
        const missing: api.Nested = {};
        const original: api.Maybe[] = [1, null, []];
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("retains the type even when all the properties belong to another branch", async () => {
    const accepts = await validators(schemas);

    const invalid = [null, 1, [], {}, { x: 2 }];

    for (const name of ["Inline", "Reversed", "Nested", "Repeated"]) {
      for (const projection of [name, `${name}Input`]) {
        expect(accepts(projection, { x: 1 })).toBeTruthy();

        expect(
          invalid.filter((value) => accepts(projection, value))
        ).toStrictEqual([]);
      }
    }

    expect(accepts("Maybe", null)).toBeTruthy();
  });
});
