import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument, validators } from "../schema.ts";
import { pets, schemaVersions } from "../support.ts";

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

describe.each(schemaVersions)(
  "OpenAPI %s object constraints across allOf branches",
  (openapi) => {
    it("preserves explicit object constraints on both projections without requiring an index signature", async () => {
      const source = schemaDocument(openapi, schemas);

      const issues = await consumerDiagnostics(
        await pets({ source }),
        `
        interface Data { x: 1 }
        declare const data: Data;
        const input: api.InlineInput = data;
        const output: api.Reversed = data;
        const nested: api.Nested = data;
        const repeated: api.RepeatedInput = data;
        // The containing object type rules out null.
        const /*TS2322*/wrong/*end*/: api.Inline = null;
        // An integer satisfies only the referenced branch.
        const /*TS2322*/number/*end*/: api.ReversedInput = 1;
        // The outer required list applies in the nested allOf.
        const /*TS2322*/missing/*end*/: api.Nested = {};
        const original: api.Maybe[] = [1, null, []];
      `
      );

      expect(issues).toStrictEqual([]);
    });

    it("retains the type even when all the properties belong to another branch", async () => {
      const accepts = await validators(openapi, schemas);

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
  }
);
