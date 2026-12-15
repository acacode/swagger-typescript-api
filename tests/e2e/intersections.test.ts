import { describe, expect, it } from "vitest";

import type { Generation } from "../../src/index.ts";
import { generateApi } from "../../src/index.ts";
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

const failure = (result: Generation) =>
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

      expect(failure(await generateApi({ source, client }))).toMatchObject(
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

    await expect(generateApi({ source })).resolves.toMatchObject({ ok: true });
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

    expect(failure(await generateApi({ source }))).toMatchObject(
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

    expect(failure(await generateApi({ source }))).toMatchObject(
      expansion("/components/schemas/Filter")
    );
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

    expect(failure(await generateApi({ source }))).toMatchObject(
      expansion("/components/schemas/Filter")
    );
  });

  it("checks anonymous operation types at their schema location", async () => {
    const content = { "application/json": { schema: product } };
    const get = { responses: { 200: { description: "Filters", content } } };
    const source = doc({ openapi, paths: { "/filters": { get } } });

    expect(failure(await generateApi({ source }))).toMatchObject(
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
      // @ts-expect-error A shared alternative must still match.
      const empty: api.Shared = {};
      // @ts-expect-error The third choice is missing.
      const partial: api.Filter = { a0: 0, b1: 1 };
    `
    );

    expect(diagnostics).toStrictEqual([]);

    const accepts = await validators(openapi, schemas);
    expect(accepts("Filter", { a0: 0, b1: 1, a2: 2 })).toBeTruthy();
    expect(accepts("Filter", { a0: 0, b1: 1 })).toBeFalsy();
  });
});
