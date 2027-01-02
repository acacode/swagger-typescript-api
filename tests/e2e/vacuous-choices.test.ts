import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument, validators } from "../schema.ts";
import { fetchModes, generateForMode, schemaVersions } from "../support.ts";

const modes = [...fetchModes, "standalone"] as const;
const text = { type: "string" };

const closed = {
  type: "object",
  properties: { label: text },
  additionalProperties: false,
};

const left = {
  type: "object",
  properties: { detail: text },
  additionalProperties: true,
};

const right = { type: "object", properties: { id: { type: "number" } } };
const first = { $ref: "#/components/schemas/Left" };
const second = { $ref: "#/components/schemas/Right" };
const oneOf = [first, second];
const impossible = { $ref: "#/components/schemas/Impossible" };

const schemas = {
  Left: left,
  Right: right,
  Impossible: { ...closed, oneOf },
  Rows: { type: "array", items: impossible, minItems: 1 },
  Multiple: { ...closed, oneOf: [first, { required: ["label"] }, right] },
  Inclusive: { ...closed, anyOf: oneOf },
  Directional: {
    ...closed,
    oneOf: [
      first,
      { type: "object", properties: { label: { ...text, readOnly: true } } },
    ],
  },
  Open: { type: "object", oneOf },
  RequiresId: { ...closed, oneOf: [first, { ...right, required: ["id"] }] },
  Constrained: {
    ...closed,
    oneOf: [first, { ...right, additionalProperties: { type: "number" } }],
  },
  Shared: {
    ...closed,
    oneOf: [first, { ...right, properties: { label: { type: "number" } } }],
  },
};

describe.each(["3.0.4", ...schemaVersions])(
  "Closed object oneOf in %s",
  (version) => {
    it.each(modes)(
      "excludes a choice whose open arms both always match in %s",
      async (mode) => {
        const source = schemaDocument(version, schemas);
        source.value.paths = {
          "/items": {
            post: {
              operationId: "save",
              tags: ["items"],
              requestBody: {
                required: true,
                content: { "application/json": { schema: impossible } },
              },
              responses: { 204: { description: "Saved" } },
            },
          },
        };

        const calls =
          mode === "standalone"
            ? ""
            : `
          declare const items: api.Client["items"];
          items.save({ /*TS2322*/body/*end*/: { label: "x" } });
          items.save(/*TS2345*/saved/*end*/);
        `;

        const issues = await consumerDiagnostics(
          await generateForMode(source, mode),
          `
            interface Label { label: string }
            declare const saved: { body: Label };
            type Impossible = Assert<Equal<api.Impossible, never>>;
            type Multiple = Assert<Equal<api.Multiple, never>>;
            type Rows = Assert<Equal<api.Rows, never>>;
            const /*TS2322*/empty/*end*/: api.Impossible = {};
            const /*TS2322*/named/*end*/: api.Impossible = saved.body;
            const directional: api.DirectionalInput = { label: "x" };
            const inclusive: api.Inclusive = { label: "x" };
            const open: api.Open = { detail: 2 };
            const required: api.RequiresId = {};
            const constrained: api.Constrained = { label: "x" };
            const shared: api.Shared = { label: "x" };
            ${calls}
          `
        );

        expect(issues).toStrictEqual([]);
      }
    );

    it("counts the original matches when validating", async () => {
      const accepts = await validators(version, schemas);

      for (const value of [{}, { label: "x" }]) {
        for (const name of ["Left", "Right", "Inclusive"]) {
          expect(accepts(name, value)).toBeTruthy();
        }

        expect(accepts("Impossible", value)).toBeFalsy();
        expect(accepts("Multiple", value)).toBeFalsy();
        expect(accepts("Rows", [value])).toBeFalsy();
      }

      const witnesses = {
        DirectionalInput: { label: "x" },
        Open: { detail: 2 },
        RequiresId: {},
        Constrained: { label: "x" },
        Shared: { label: "x" },
      };

      for (const [name, value] of Object.entries(witnesses)) {
        expect(accepts(name, value)).toBeTruthy();
      }
    });
  }
);

describe("Choices with a possible winner", () => {
  it.each(modes)(
    "keeps a unique match outside the object proof in %s",
    async (mode) => {
      const legacy = schemaDocument("3.0.4", {
        Maybe: {
          ...closed,
          nullable: true,
          oneOf: [left, { ...right, nullable: true }],
        },
      });

      const modern = schemaDocument("3.1.2", {
        Right: right,
        ByPattern: {
          ...closed,
          patternProperties: { "^detail$": { type: "number" } },
          oneOf: [left, right],
        },
        ByReference: {
          ...closed,
          oneOf: [left, { ...second, maxProperties: 0 }],
        },
        ByCondition: {
          ...closed,
          oneOf: [left, { ...right, if: { required: ["id"] }, else: false }],
        },
      });

      await expect(
        consumerDiagnostics(
          await generateForMode(legacy, mode),
          `const value: api.Maybe = null;`
        )
      ).resolves.toStrictEqual([]);
      await expect(
        consumerDiagnostics(
          await generateForMode(modern, mode),
          `
            const pattern: api.ByPattern = { detail: 2 };
            const sibling: api.ByReference = { label: "ok" };
            const conditional: api.ByCondition = { label: "ok" };
          `
        )
      ).resolves.toStrictEqual([]);
    }
  );
});
