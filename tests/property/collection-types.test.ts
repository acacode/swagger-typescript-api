import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { describe, expect, it } from "vitest";

import type { JsonValue, Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument, validators } from "../schema.ts";
import { pets } from "../support.ts";

async function collections(schemas: Raw, examples: string) {
  const source = schemaDocument("3.1.0", schemas);
  const issues = await consumerDiagnostics(await pets({ source }), examples);
  expect(issues).toStrictEqual([]);

  return await validators("3.1.0", schemas);
}

describe("OpenAPI collection types", () => {
  it("preserves enum items in array-form types", async () => {
    const items = { type: "string", enum: ["DEBUG", "EDIT"] };

    const schemas = {
      Actions: { type: ["array", "null"], items },
      Reversed: { type: ["null", "array"], items },
      Strict: { type: ["array"], items },
    };

    const accepts = await collections(
      schemas,
      `
        type Action = "DEBUG" | "EDIT";
        type Nullable = Assert<Equal<api.Actions, Action[] | null>>;
        type Reversed = Assert<Equal<api.Reversed, Action[] | null>>;
        type Strict = Assert<Equal<api.Strict, Action[]>>;
        const both: api.Actions = ["DEBUG", "EDIT"];
        const empty: api.Strict = [];
        const absent: api.Reversed = null;
        const invalid: api.Actions = [/*TS2322*/"OTHER"/*end*/];
        const number: api.Reversed = [/*TS2322*/123/*end*/];
        const /*TS2322*/missing/*end*/: api.Strict = null;
      `
    );

    function check(value: JsonValue, valid: boolean) {
      expect(accepts("Actions", value)).toBe(valid);
      expect(accepts("Reversed", value)).toBe(valid);
      expect(accepts("Strict", value)).toBe(valid && value !== null);
    }

    check(null, true);
    check([], true);
    check(["DEBUG", "EDIT"], true);
    check(["OTHER"], false);
    check([123], false);

    await new Hegel((tc) => {
      const members = gs.sampledFrom(["DEBUG", "EDIT"]);
      const good: JsonValue[] = tc.draw(gs.arrays(members, { maxSize: 8 }));
      const bad = tc.draw(gs.sampledFrom(["OTHER", "debug", 123, null]));
      const at = tc.draw(gs.integers({ minValue: 0, maxValue: good.length }));
      check(good, true);
      check(good.toSpliced(at, 0, bad), false);
    })
      .settings({ testCases: 32 })
      .databaseKey("sta.collection-types.enum-items")
      .run();
  });

  it("preserves dictionary values in either nullable type order", async () => {
    const labels = { type: "string" };
    const counts = { type: "number" };

    const schemas = {
      Labels: { type: ["null", "object"], additionalProperties: labels },
      MoreLabels: { type: ["object", "null"], additionalProperties: labels },
      Counts: { type: ["null", "object"], additionalProperties: counts },
      MoreCounts: { type: ["object", "null"], additionalProperties: counts },
    };

    const accepts = await collections(
      schemas,
      `
        type Labels = Assert<Equal<api.Labels, Record<string, string> | null>>;
        type Counts = Assert<Equal<api.Counts, Record<string, number> | null>>;
        type SameLabels = Assert<Equal<api.MoreLabels, api.Labels>>;
        type SameCounts = Assert<Equal<api.MoreCounts, api.Counts>>;
        const valid: api.Labels = { title: "a" };
        const absent: api.MoreLabels = null;
        const count: api.Counts = { n: 1 };
        const number: api.Labels = { /*TS2322*/title/*end*/: 1 };
        const text: api.MoreCounts = { /*TS2322*/n/*end*/: "a" };
      `
    );

    function check(value: JsonValue, strings: boolean, numbers: boolean) {
      expect(accepts("Labels", value)).toBe(strings);
      expect(accepts("MoreLabels", value)).toBe(strings);
      expect(accepts("Counts", value)).toBe(numbers);
      expect(accepts("MoreCounts", value)).toBe(numbers);
    }

    check(null, true, true);
    check({}, true, true);
    check({ title: "a" }, true, false);
    check({ n: 1 }, false, true);
    check({ n: null }, false, false);

    await new Hegel((tc) => {
      const keys = gs.text({ alphabet: "aB9.水", maxSize: 8 });

      const key = tc.draw(
        gs.oneOf(keys, gs.sampledFrom(["constructor", "__proto__"]))
      );

      const text = tc.draw(gs.text({ maxSize: 12 }));
      const number = tc.draw(gs.integers({ minValue: -100, maxValue: 100 }));
      check({ [key]: text }, true, false);
      check({ [key]: number }, false, true);
      check({ [key]: text, [`${key}!`]: number }, false, false);
    })
      .settings({ testCases: 32 })
      .databaseKey("sta.collection-types.dictionary-values")
      .run();
  });
});
