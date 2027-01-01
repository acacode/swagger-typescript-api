import { describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, fetchModes, generateForMode } from "../support.ts";

const text = { type: "string" };
const base = { type: "object", properties: { a: text, b: text } };
const left = { type: "object", properties: { a: text } };
const right = { type: "object", properties: { b: text } };
const numeric = { type: "object", properties: { c: { type: "number" } } };

function joint(...oneOf: Raw[]) {
  return { allOf: [base, { oneOf }] };
}

const schemas = {
  Missing: joint({ ...left, dependentRequired: { a: ["b"] } }, right),
  Excluded: joint(numeric, { ...right, not: { required: ["a"] } }),
  Repeated: joint({ ...left, dependentRequired: { a: ["a"] } }, numeric),
  Counted: joint({ ...right, minProperties: 1 }, numeric),
  Pattern: joint({ ...right, propertyNames: { pattern: "^b" } }, numeric),
  Narrow: joint(
    {
      ...right,
      properties: { b: { ...text, pattern: "^b" } },
      minProperties: 1,
    },
    numeric
  ),
};

function save(name: string) {
  const schema = { $ref: `#/components/schemas/${name}` };

  return {
    post: {
      operationId: `save${name}`,
      tags: ["items"],
      requestBody: {
        required: true,
        content: { "application/json": { schema } },
      },
      responses: { 204: { description: "Saved" } },
    },
  };
}

const source = doc({
  openapi: "3.1.2",
  paths: Object.fromEntries(
    Object.keys(schemas).map((name) => [`/${name}`, save(name)])
  ),
  components: { schemas },
});

describe.each(fetchModes)("Open object alternatives (%s)", (mode) => {
  it("uses a dependency when the sibling already checks both field types", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const items: api.Client["items"];
        interface Both { a: string; b: string }
        declare const both: Both, saved: { body: Both };
        const valid: api.Missing = { a: "ok", extra: 0 };
        const /*TS2322*/missing/*end*/: api.Missing = { extra: 0 };
        const /*TS2322*/overlap/*end*/: api.Missing = both;
        items.saveMissing({ body: { a: "ok", extra: 0 } });
        items.saveMissing({ /*TS2322*/body/*end*/: { extra: 0 } });
        items.saveMissing(/*TS2345*/saved/*end*/);
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("keeps extra keys when only one alternative matches", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
        declare const items: api.Client["items"];
        interface Empty {}
        interface Extra { extra: number }
        declare const empty: Empty, saved: { body: Extra };
        const valid: api.Counted = empty;
        const other: api.Excluded = { a: "ok", extra: 0 };
        const /*TS2322*/counted/*end*/: api.Counted = { extra: 0 };
        const /*TS2322*/excluded/*end*/: api.Excluded = { extra: 0 };
        const /*TS2322*/numeric/*end*/: api.Counted = { c: 1 };
        items.saveRepeated({ body: { c: "ok" } });
        items.saveRepeated({ /*TS2322*/body/*end*/: { a: "ok" } });
        items.saveExcluded({ /*TS2322*/body/*end*/: { a: "ok", c: "both fail" } });
        items.saveCounted({ body: {} });
        items.saveCounted({ body: { c: [] } });
        items.saveCounted({ body: { c: { nested: true } } });
        items.saveCounted({ body: { c: null } });
        items.saveExcluded({ body: { a: "ok", c: 1 } });
        items.saveExcluded({ /*TS2322*/body/*end*/: { c: 1 } });
        items.saveCounted({ body: { c: "ok", extra: 0 } });
        items.saveExcluded({ body: { c: "ok", extra: 0 } });
        items.savePattern({ body: { extra: 0 } });
        items.saveNarrow({ body: { b: "no", extra: 0 } });
        items.saveCounted(/*TS2345*/saved/*end*/);
        items.saveExcluded(/*TS2345*/saved/*end*/);
        items.saveCounted({ /*TS2322*/body/*end*/: { extra: 0 } });
        items.saveExcluded({ /*TS2322*/body/*end*/: { extra: 0 } });
      `
    );

    expect(issues).toStrictEqual([]);
  });
});
