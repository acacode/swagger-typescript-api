import { describe, expect, it } from "vitest";

import * as Sta from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument, validators } from "../schema.ts";
import { doc, pets, schemaVersions } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

function alternatives(index: number, typed = true) {
  return ["a", "b"].map((key) => ({
    ...(typed && { type: "object" }),
    properties: { [key + index]: { type: "integer" } },
    required: [key + index],
  }));
}

const choices = Array.from({ length: 17 }, (_, index) => ({
  anyOf: alternatives(index),
}));

const product = { type: "object", allOf: choices };

const failure = (result: Sta.Generation) =>
  result.ok ? undefined : result.diagnostics.at(-1);

const expansion = (pointer: string) => ({
  code: "SCHEMA_EXPANSION",
  severity: "error",
  source: { uri: "memory:/openapi", pointer },
});

describe.each(schemaVersions)("OpenAPI %s intersection products", (openapi) => {
  it.each([true, false])(
    "bounds a product of 17 binary choices with client %s",
    async (client) => {
      const source = schemaDocument(openapi, { Filter: product });

      expect(failure(await Sta.generate({ source, client }))).toMatchObject(
        expansion("/components/schemas/Filter")
      );
    }
  );

  it("allows exactly 65536 combinations after projecting the object alternatives", async () => {
    const allOf = choices.slice(0, 16).map((_, index) => ({
      anyOf: alternatives(index, false),
    }));

    const source = schemaDocument(openapi, {
      Filter: { type: "object", allOf },
    });

    await expect(Sta.generate({ source })).resolves.toMatchObject({ ok: true });
  });

  it("checks the narrowed alternatives inside a nested array item", async () => {
    const allOf = choices.map((_, index) => ({
      anyOf: alternatives(index, false),
    }));

    const items = { type: "object", allOf };
    const properties = { filters: { type: "array", items } };

    const source = schemaDocument(openapi, {
      Query: { type: "object", properties },
    });

    expect(failure(await Sta.generate({ source }))).toMatchObject(
      expansion("/components/schemas/Query")
    );
  });

  it("counts forward aliases of named oneOf and allOf declarations", async () => {
    const schemas: Raw = { Filter: { allOf: [ref("Left"), ref("Right")] } };

    const members = choices.map(({ anyOf }, index) => {
      schemas[`Option${index}`] = { oneOf: anyOf };
      schemas[`Via${index}`] = ref(`Option${index}`);

      return ref(`Via${index}`);
    });

    schemas["Left"] = { allOf: members.slice(0, 8) };
    schemas["Right"] = { allOf: members.slice(8) };
    const source = schemaDocument(openapi, schemas);

    expect(failure(await Sta.generate({ source }))).toMatchObject(
      expansion("/components/schemas/Filter")
    );
  });

  it("counts a shared group of alternatives once across nested intersections", async () => {
    const filter = { allOf: [ref("Left"), ref("Right")] };

    const source = schemaDocument(openapi, {
      Filter: filter,
      Left: { allOf: [ref("Shared"), { anyOf: alternatives(8) }] },
      Right: {
        allOf: [
          ref("Shared"),
          { anyOf: alternatives(9) },
          { type: "object", properties: { next: filter } },
        ],
      },
      Shared: { allOf: choices.slice(0, 8) },
    });

    const result = await pets({ source });

    const diagnostics = await consumerDiagnostics(
      result,
      `
        declare const shared: api.Shared;
        const filter: api.Filter = { ...shared, a8: 1, b9: 2 };
        const nested: api.Filter = { ...filter, next: filter };
        const /*TS2322*/noShared/*end*/: api.Filter = { a8: 1, b9: 2 };
        const /*TS2322*/partial/*end*/: api.Filter = { ...shared, a8: 1 };
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("still bounds the independent choices after removing a shared factor", async () => {
    const source = schemaDocument(openapi, {
      Filter: { allOf: [ref("Left"), ref("Right")] },
      Left: { allOf: [ref("Shared"), ...choices.slice(8, 12)] },
      Right: { allOf: [ref("Shared"), ...choices.slice(12)] },
      Shared: { allOf: choices.slice(0, 8) },
    });

    expect(failure(await Sta.generate({ source }))).toMatchObject(
      expansion("/components/schemas/Filter")
    );
  });

  it("keeps overlapping recursive properties in the projected intersection", async () => {
    const schemas = {
      Root: {
        allOf: [ref("Left"), ref("Shared")],
        unevaluatedProperties: false,
      },
      Left: { ...ref("Shared"), properties: { x: { const: 1 } } },
      Shared: {
        properties: { n: ref("Root") },
        patternProperties: { "^n": ref("Left") },
      },
    };

    const accepts = await validators(openapi, schemas);
    expect(accepts("Root", { n: { x: 1 } })).toBeTruthy();
    expect(accepts("Root", { n: { x: 2 } })).toBeFalsy();
    expect(accepts("Root", { extra: true })).toBeFalsy();
  });

  it("includes null in a named enumeration's alternatives", async () => {
    const source = schemaDocument(openapi, {
      Filter: {
        allOf: [
          { anyOf: [ref("Values"), { type: "object" }] },
          ...choices.slice(0, 14),
        ],
      },
      Values: { enum: ["a", "b", "c", null] },
    });

    expect(failure(await Sta.generate({ source }))).toMatchObject(
      expansion("/components/schemas/Filter")
    );
  });

  it("checks anonymous operation types at their schema location", async () => {
    const content = { "application/json": { schema: product } };
    const get = { responses: { 200: { description: "Filters", content } } };
    const source = doc({ openapi, paths: { "/filters": { get } } });

    expect(failure(await Sta.generate({ source }))).toMatchObject(
      expansion(
        "/paths/~1filters/get/responses/200/content/application~1json/schema"
      )
    );
  });

  it("keeps independent choices, repeated aliases and a small product precise", async () => {
    const schemas: Raw = {
      Option: { anyOf: alternatives(0) },
      Filter: { allOf: choices.slice(0, 3) },
    };

    const allOf = choices.map((_, index) => {
      schemas[`Via${index}`] = ref("Option");

      return ref(`Via${index}`);
    });

    schemas["Shared"] = { allOf };
    schemas["Fields"] = {
      type: "object",
      properties: Object.fromEntries(
        choices.map((choice, i) => [`field${i}`, choice])
      ),
    };
    schemas["Rows"] = { type: "array", prefixItems: choices };
    const result = await pets({ source: schemaDocument(openapi, schemas) });

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const shared: api.Shared = { b0: 1 };
      const fields: api.Fields = { field0: shared, field16: { a16: 4 } };
      const rows: api.Rows = [shared, { b1: 1 }];
      const filter: api.Filter = { a0: 0, b1: 1, a2: 2 };
      // A shared alternative must still match.
      const /*TS2322*/empty/*end*/: api.Shared = {};
      // The third choice is missing.
      const /*TS2322*/partial/*end*/: api.Filter = { a0: 0, b1: 1 };
    `
    );

    expect(diagnostics).toStrictEqual([]);

    const accepts = await validators(openapi, schemas);
    expect(accepts("Filter", { a0: 0, b1: 1, a2: 2 })).toBeTruthy();
    expect(accepts("Filter", { a0: 0, b1: 1 })).toBeFalsy();
  });
});
