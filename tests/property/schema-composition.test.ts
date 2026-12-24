import { assert, describe, expect, it } from "vitest";

import {
  compileExample,
  consumerDiagnostics,
  writeClient,
} from "../consumer.ts";
import { importSchemas, schemaDocument, validators } from "../schema.ts";
import { doc, pets, schemaVersions } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const required = { required: ["x"] };
const parent = { type: "object", ...required };

const fields = {
  properties: { x: { const: 1 }, id: { type: "integer", readOnly: true } },
};

const maybe = { type: ["object", "integer", "null", "array"], ...fields };

describe("Container constraints without an explicit type", () => {
  it.each(["2.0", "3.0.4"])(
    "applies %s container keywords only to values of the matching type",
    async (version) => {
      const models = {
        Named: { properties: { name: { type: "string" } } },
        List: { items: { type: "integer" } },
        Flags: { additionalProperties: { type: "boolean" } },
      };

      const source =
        version === "2.0"
          ? doc({ swagger: version, definitions: models, paths: {} })
          : schemaDocument(version, models);

      const directory = await writeClient(await pets({ source }));
      const generated = await importSchemas(directory);

      for (const [name, valid, invalid] of [
        ["Named", { name: "ok" }, { name: 1 }],
        ["List", [1], ["no"]],
        ["Flags", { enabled: true }, { enabled: "no" }],
      ] as const) {
        const schema = generated[`${name}Schema`];
        assert.isDefined(schema);

        for (const value of [null, "ok", 1, false, valid]) {
          expect(schema.safeParse(value).success).toBeTruthy();
        }

        expect(schema.safeParse(invalid).success).toBeFalsy();
      }

      await compileExample(
        directory,
        `
      const named: api.Named[] = ["ok", null, [], { name: "ok" }];
      const list: api.List[] = ["ok", null, {}, [1]];
      const flags: api.Flags[] = ["ok", null, [], { enabled: true }];
      type BadName = Assert<Equal<{ name: number } extends api.Named ? true : false, false>>;
      type BadItem = Assert<Equal<string[] extends api.List ? true : false, false>>;
      type BadFlag = Assert<Equal<{ enabled: string } extends api.Flags ? true : false, false>>;
    `
      );
    }
  );
});

const schemas = {
  Maybe: maybe,
  Fields: fields,
  AnyRow: { ...parent, anyOf: [fields] },
  OneRow: { ...parent, oneOf: [ref("Fields"), { type: "null" }] },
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
  "OpenAPI %s object constraints across schema branches",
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
        type AnyRow = Assert<Equal<api.AnyRow["x"], 1>>;
        type OneRow = Assert<Equal<api.OneRowInput["x"], 1>>;
        const optional: api.Fields = {};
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

      for (const name of [
        "Inline",
        "Reversed",
        "Nested",
        "Repeated",
        "AnyRow",
        "OneRow",
      ]) {
        for (const projection of [name, `${name}Input`]) {
          expect(accepts(projection, { x: 1 })).toBeTruthy();

          expect(
            invalid.filter((value) => accepts(projection, value))
          ).toStrictEqual([]);
        }
      }

      expect(accepts("Maybe", null)).toBeTruthy();
      expect(accepts("Fields", {})).toBeTruthy();
    });
  }
);
