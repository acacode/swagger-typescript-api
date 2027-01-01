import { describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { compileExample, writeClient } from "../consumer.ts";
import { contents, doc, fetchModes, generateForMode } from "../support.ts";
import { runExample } from "./process.ts";

const type = "object";

function source(schemas: Raw) {
  const schema = { $ref: "#/components/schemas/Row" };

  return doc({
    openapi: "3.1.2",
    info: { title: "Optional choices", version: "1" },
    paths: {
      "/rows": {
        post: {
          operationId: "save",
          requestBody: {
            required: true,
            content: { "application/json": { schema } },
          },
          responses: { 204: { description: "Saved" } },
        },
      },
    },
    components: { schemas },
  });
}

function colour(name: string, value: string) {
  const field = { const: value, description: `Choose ${value}` };

  return { type, properties: { [name]: field } };
}

const blue = colour("shade", "blue");
const red = colour("shade", "red");
const fixed = { ...red, required: ["shade"] };
const bare = [{ properties: blue.properties }, { properties: red.properties }];

describe.each(fetchModes)("Optional literal choices (%s)", (mode) => {
  async function send(directory: string, valid: Raw, invalid: Raw) {
    const { stdout } = await runExample(
      directory,
      `
      import assert from "node:assert/strict";
      import { createClient } from "./index.ts";
      const { rows } = createClient({
        baseUrl: "https://example.test",
        fetch: async request => {
          console.log(await request.text());
          return new Response(null, { status: 204 });
        }
      });
      await rows.save({body: ${JSON.stringify(valid)}});
      if (${mode === "zod"}) await assert.rejects(rows.save({body:${JSON.stringify(invalid)}}), TypeError);
      `
    );

    return stdout.trim();
  }

  it("counts omission and each literal separately for oneOf", async () => {
    const schemas = {
      Row: { type, oneOf: [red, blue] },
      Bare: { type, oneOf: bare },
      Either: { anyOf: bare },
      Open: {
        oneOf: [red, blue].map((arm) => ({
          ...arm,
          additionalProperties: true,
        })),
      },
      Repeated: { oneOf: [red, red] },
      Triple: { oneOf: [fixed, fixed, fixed] },
      Omitted: { oneOf: [red, fixed] },
      Mixed: { oneOf: [blue, red, fixed] },
      Hybrid: { oneOf: [blue, { properties: red.properties }] },
      Checked: { type, oneOf: [red, { ...blue, minProperties: 1 }] },
    };

    const directory = await writeClient(
      await generateForMode(source(schemas), mode)
    );

    await compileExample(
      directory,
      `
      declare const rows: api.Client["rows"];
      rows.save({body: {shade:"red"}});
      rows.save({/*TS2322*/body/*end*/: {}});
      const blue: api.Mixed = {shade:"blue"};
      const open: api.Open = {shade:"blue", other:42};
      const absent: api.Omitted = {};
      const checked: api.Checked = {};
      const either: api.Either = {};
      const scalar: api.Either & api.Hybrid = 0;
      type Unique = api.Row | api.Open | api.Bare | api.Mixed | api.Hybrid;
      type Missing = Assert<{} extends Unique ? false : true>;
      type Repeated = Assert<Equal<api.Repeated | api.Triple, never>>;
      type Shared = Assert<{shade:"red"} extends api.Omitted | api.Mixed ? false : true>;
      `
    );

    const sent = await send(directory, { shade: "blue" }, {});

    expect(sent).toBe('{"shade":"blue"}');
  });

  it("checks the sole key of a closed oneOf sibling", async () => {
    const text = { type: "string", description: "Selected shade" };
    const closed = { type, additionalProperties: false };
    const named = { ...closed, properties: { shade: text } };
    const pattern = { ...closed, patternProperties: { "^shade$": text } };
    const first = { type, properties: { size: text } };
    const other = { type, properties: { tone: text } };

    const present = {
      oneOf: [{ ...first, not: { required: ["shade"] } }, other],
    };

    const absent = { oneOf: [{ ...first, minProperties: 1 }, other] };

    const schemas = {
      Row: { allOf: [pattern, present] },
      Named: { allOf: [present, named] },
      Typed: { allOf: [pattern, { type, ...present }] },
      Empty: { allOf: [pattern, absent] },
      CheckedValue: {
        allOf: [
          named,
          {
            oneOf: [
              { type, minProperties: 1, properties: { shade: false } },
              other,
            ],
          },
        ],
      },
      Conditional: {
        allOf: [named, { if: { not: { required: ["shade"] } }, else: present }],
      },
      Either: { allOf: [named, { anyOf: present.oneOf }] },
    };

    const directory = await writeClient(
      await generateForMode(source(schemas), mode)
    );

    await compileExample(
      directory,
      `
      declare const rows: api.Client["rows"];
      interface Shade { shade: string }
      declare const shade: Shade;
      const row: api.Row = shade;
      const named: api.Named & api.CheckedValue = {shade:"red"};
      const empty: api.Empty & api.Conditional & api.Either = {};
      const stored = {body: {}};
      rows.save({body: {shade:"blue"}});
      rows.save({body: shade});
      rows.save({/*TS2322*/body/*end*/: {}});
      rows.save(/*TS2345*/stored/*end*/);
      const /*TS2322*/missing/*end*/: api.Row = {};
      const /*TS2322*/saved/*end*/: api.Named = stored.body;
      type Omitted = Assert<{} extends api.Typed ? false : true>;
      type Shared = Assert<Shade extends api.Empty ? false : true>;
      `
    );

    await expect(send(directory, { shade: "red" }, {})).resolves.toBe(
      '{"shade":"red"}'
    );
  });

  it.each(["oneOf", "anyOf"])(
    "keeps mixed %s fields independent across 17 object choices",
    async (choice) => {
      const allOf = Array.from({ length: 17 }, (_, i) => {
        const name = `v${i}`;

        return {
          [choice]: [
            { ...colour(name, "red"), required: [name] },
            colour(name, "blue"),
          ],
        };
      });

      const result = await generateForMode(
        source({ Row: { type, allOf } }),
        mode
      );

      const contracts = contents(result, "contracts.ts");
      expect(contracts).toContain("Choose red");
      expect(contracts).toContain("Choose blue");

      const directory = await writeClient(result);

      await compileExample(
        directory,
        `
        declare const rows: api.Client["rows"];
        const empty: api.Row = {};
        rows.save({body: empty});
        rows.save({body: {v0:"red", v16:"blue"}});
        rows.save({body: {/*TS2322*/v16/*end*/:"other"}});
        type Wrong = Assert<{v0:"other"} extends api.Row ? false : true>;
        `
      );

      const sent = await send(
        directory,
        { v0: "red", v16: "blue" },
        { v16: "other" }
      );

      expect(sent).toBe('{"v0":"red","v16":"blue"}');
    }
  );
});
