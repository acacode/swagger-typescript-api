import { describe, expect, it } from "vitest";

import * as Sta from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
import { runExample } from "./process.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

async function client(schemas: Raw) {
  const result = await pets({
    source: doc({ openapi: "3.2.1", components: { schemas } }),
  });

  const directory = await temporaryClientDirectory();
  await Sta.write(result, { directory });

  return { result, directory };
}

describe("recursive validation work", () => {
  it("checks the longest path through shared data in either key order", async () => {
    const { directory } = await client({
      Row: {
        type: "object",
        properties: {
          name: { type: "string" },
          shared: { type: "object", properties: { next: { type: "object" } } },
        },
      },
    });

    const { stdout } = await runExample(
      directory,
      `
        import assert from "node:assert/strict";
        import { RowSchema } from "./index.ts";

        function chain(length, tail) {
          for (let i = 0; i < length; i++) tail = i % 2 ? { next: tail } : [tail];
          return tail;
        }
        for (const depth of [512, 513]) {
          for (const mode of ["plain", "snapshot", "lazy"]) {
            const tail = chain(254, {});
            let reads = 0;
            const shared = mode === "lazy" ? { get next() { reads++; return tail; } } : { next: tail };
            const long = chain(depth - 256, shared);
            for (const fields of [{ shared, long }, { long, shared }]) {
              const row = mode === "snapshot"
                ? { get name() { return "Ada"; }, ...fields }
                : { name: "Ada", ...fields };
              reads = 0;
              const result = RowSchema.safeParse(row);
              assert.equal(result.success, depth === 512, [depth, mode, ...Object.keys(fields)].join(" "));
              if (result.success) {
                assert.equal(reads, Number(mode === "lazy"));
                if (mode === "plain") assert.equal(result.data, row);
              } else {
                assert.deepEqual(result.error.issues, [{
                  code: "custom", path: [], message: "Validation exceeds the maximum nesting depth.",
                }]);
              }
            }
          }
        }
      `
    );

    expect(stdout).toBe("");
  });

  it.each([false, true])(
    "preserves untouched graphs with int64 = %s",
    async (exact) => {
      const { directory } = await client({
        ...(exact && { Identifier: { type: "integer", format: "int64" } }),
        Person: {
          type: "object",
          required: ["name"],
          properties: { name: { type: "string" } },
        },
        People: { type: "array", items: ref("Person") },
      });

      const { stdout } = await runExample(
        directory,
        `
        import assert from "node:assert/strict";
        import { PeopleSchema, PersonSchema } from "./index.ts";
        const extra = Array.from({ length: 50_000 }, (_, sentinel) => Object.freeze({ sentinel }));
        const input = Object.freeze({ name: "Ada", extra, shared: extra });
        PersonSchema.parse({ name: "Ada" });
        const define = Object.defineProperty;
        const entries = Object.fromEntries;
        let copies = 0;
        try {
          Object.defineProperty = (target, key, descriptor) => {
            if (key === "sentinel") copies++;
            return define(target, key, descriptor);
          };
          Object.fromEntries = (fields) => {
            const result = entries(fields);
            if (Object.hasOwn(result, "sentinel")) copies++;
            return result;
          };
          const person = PersonSchema.parse(input);
          assert.equal(copies, 0, "untouched fields were materialised");
          assert.ok(person === input && person.extra === person.shared, "unchanged graph lost identity");
          let reads = 0;
          const row = { get name() { reads++; return "Ada"; }, sentinel: 1 };
          const people = PeopleSchema.parse([row, row]);
          assert.equal(copies, 1, "a shared accessor needs one snapshot");
          assert.equal(reads, 1);
          assert.equal(people[0], people[1]);
          assert.notEqual(people[0], row);
        } finally {
          Object.defineProperty = define;
          Object.fromEntries = entries;
        }
        const hidden = define({ name: "Ada" }, "hidden", { value: "secret" });
        assert.deepEqual(Reflect.ownKeys(PersonSchema.parse(hidden)), ["name"]);
        const cycle = { name: "Ada" };
        cycle.self = cycle;
        assert.equal(PersonSchema.parse(cycle), cycle);
        let deep = {};
        for (let i = 0; i < 513; i++) deep = { child: deep };
        for (const source of [{ name: "Ada", deep }, { get name() { return "Ada"; }, deep }]) {
          assert.match(PersonSchema.safeParse(source).error.issues[0].message, /nesting depth/);
        }
      `
      );

      expect(stdout).toBe("");
    }
  );

  it("copies only converted paths and leaves unmatched accessors unread", async () => {
    const id = { type: "integer", format: "int64" };
    const row = { type: "object", properties: { id }, required: ["id"] };

    const { directory } = await client({
      Rows: { type: "array", items: row },
      Pair: {
        type: "object",
        properties: {
          exact: row,
          ordinary: { ...row, properties: { id: { type: "integer" } } },
        },
        required: ["exact", "ordinary"],
      },
      Scores: { type: "object", patternProperties: { "^score": id } },
    });

    const { stdout } = await runExample(
      directory,
      `
      import assert from "node:assert/strict";
      import { PairSchema, RowsSchema, ScoresSchema } from "./index.ts";
      const child = Object.freeze({ flag: true });
      const exact = Object.freeze({ id: 1n, child });
      const convert = Object.freeze({ id: 2, child });
      const rows = Object.freeze([exact, convert]);
      const parsed = RowsSchema.parse(rows);
      assert.notEqual(parsed, rows);
      assert.equal(parsed[0], exact, "an exact row should be reused");
      assert.notEqual(parsed[1], convert);
      assert.equal(parsed[1].id, 2n);
      assert.equal(parsed[1].child, child);
      assert.equal(convert.id, 2);
      const pair = PairSchema.parse(Object.freeze({ exact: convert, ordinary: convert }));
      assert.equal(pair.ordinary, convert);
      assert.equal(pair.ordinary.id, 2);
      assert.equal(pair.exact.id, 2n);
      assert.equal(pair.exact.child, pair.ordinary.child);
      let reads = 0;
      const scores = ScoresSchema.parse({
        get scoreA() { reads++; return 7; },
        get extra() { throw new Error("read an unmatched accessor"); },
      });
      assert.equal(scores.scoreA, 7n);
      assert.equal(reads, 1);
      assert.equal(scores.extra, undefined);
    `
    );

    expect(stdout).toBe("");
  });

  it("compares alternatives without reading unrelated accessors or following cycles", async () => {
    const integer = { type: "integer" };
    const id = { ...integer, format: "int64" };
    const row = { type: "object", properties: { id }, required: ["id"] };
    const nil = { type: "null" };

    const { directory } = await client({
      Exclusive: { oneOf: [row, nil] },
      Conditional: { ...row, if: { required: ["id"] }, else: false },
      Exclusion: { ...row, not: nil },
      Pattern: {
        type: "object",
        patternProperties: { "^id$": id },
        anyOf: [
          { type: "object", patternProperties: { "^id$": integer } },
          nil,
        ],
      },
    });

    const { stdout } = await runExample(
      directory,
      `
      import assert from "node:assert/strict";
      import { ConditionalSchema, ExclusionSchema, ExclusiveSchema, PatternSchema } from "./index.ts";
      for (const schema of [ExclusiveSchema, ConditionalSchema, ExclusionSchema, PatternSchema]) {
        const cycle = { id: 7n };
        cycle.self = cycle;
        assert.equal(schema.parse(cycle), cycle);
        let reads = 0;
        const result = schema.parse({
          get id() { reads++; return 9007199254740993n; },
          get unrelated() { throw new Error("unexpected read in a numeric probe"); },
        });
        assert.equal(result.id, 9007199254740993n);
        assert.equal(reads, 1);
        assert.equal(result.unrelated, undefined);
      }
    `
    );

    expect(stdout).toBe("");
  });

  it(
    "reports limit failures to the public parse that re-entered validation",
    { timeout: 30_000 },
    async () => {
      const tree = ref("Tree");
      const leaf = ref("Leaf");

      const { directory } = await client({
        Tree: { type: "object", properties: { child: tree } },
        Row: { type: "object", properties: { value: { type: "integer" } } },
        Excluded: { not: tree },
        Choice: { anyOf: [tree, { type: "object" }] },
        Exclusive: { oneOf: [tree, { type: "object" }] },
        Leaf: { type: "integer" },
        Batch: { type: "array", items: leaf },
        Bounded: { allOf: [leaf], maximum: 4 },
        Repeated: { type: "array", items: ref("Bounded") },
      });

      const { stdout } = await runExample(
        directory,
        `
          import assert from "node:assert/strict";
          import {
            BatchSchema, ChoiceSchema, ExcludedSchema, ExclusiveSchema,
            RepeatedSchema, RowSchema, TreeSchema,
          } from "./index.ts";

          function insideGetter(check) {
            const row = { get value() { check(); return 1; } };
            assert.equal(RowSchema.safeParse(row).success, true);
          }
          function limit(reason) {
            return [{ code: "custom", path: [], message: "Validation exceeds the maximum " + reason + "." }];
          }

          // This fits on its own but exceeds the depth limit inside the row.
          let deep = {};
          for (let i = 0; i < 84; i += 1) deep = { child: deep };
          assert.equal(TreeSchema.parse(deep), deep);
          insideGetter(() => {
            const issues = limit("nesting depth");
            assert.deepEqual(TreeSchema.safeParse(deep).error.issues, issues);
            assert.throws(() => TreeSchema.parse(deep), { issues });
            for (const schema of [ExcludedSchema, ChoiceSchema, ExclusiveSchema]) {
              assert.deepEqual(schema.safeParse(deep).error.issues, issues);
            }
            assert.equal(TreeSchema.safeParse({ child: {} }).success, true);
          });
          assert.equal(TreeSchema.parse(deep), deep);

          const half = Array(500_000).fill(1);
          insideGetter(() => {
            assert.equal(BatchSchema.safeParse(half).success, true);
            assert.deepEqual(BatchSchema.safeParse(half).error.issues, limit("number of checks"));
          });
          assert.equal(BatchSchema.safeParse([1]).success, true);

          const full = Array(1_000_001).fill(1);
          insideGetter(() => {
            assert.equal(RepeatedSchema.safeParse(full).success, true);
            // A new public parse starts cold, with no reuse budget left.
            assert.equal(RepeatedSchema.safeParse([1]).success, true);
            assert.deepEqual(RepeatedSchema.safeParse([1, 1]).error.issues, limit("number of reused results"));
            assert.deepEqual(RepeatedSchema.safeParse(full).error.issues, limit("number of input fields"));
          });
          assert.equal(RepeatedSchema.safeParse([1, 1]).success, true);

          const failure = new TypeError("Validation exceeds the maximum nesting depth.");
          assert.throws(() => insideGetter(() => { throw failure; }), error => error === failure);
        `
      );

      expect(stdout).toBe("");
    }
  );

  it(
    "validates shared branches and preserves the work limit",
    { timeout: 30_000 },
    async () => {
      const tree = ref("Tree");
      const check = ref("Check");
      const choose = ref("Choose");
      const change = ref("Change");

      const { directory, result } = await client({
        Tree: {
          allOf: [change, choose],
          patternProperties: { "^n": tree },
          unevaluatedProperties: false,
        },
        Change: {
          if: { not: choose },
          else: check,
          properties: { n: change },
        },
        Check: {
          anyOf: [choose, { type: "integer" }],
          properties: { n: tree },
          unevaluatedProperties: false,
        },
        Choose: { properties: { n: { anyOf: [tree, check] } } },
      });

      await expect(
        consumerDiagnostics(
          result,
          `
          const value: api.Tree = { n: { n: { n: { n: { n: null } } } } };
          const parsed: api.Tree = api.TreeSchema.parse(value);
        `
        )
      ).resolves.toStrictEqual([]);

      const { stdout } = await runExample(
        directory,
        `
          import assert from "node:assert/strict";
          import { TreeSchema } from "./index.ts";
          let value = null;
          for (let i = 0; i < 7; i += 1) value = { n: value };
          assert.equal(TreeSchema.parse(value), value);
          assert.deepEqual(TreeSchema.safeParse({ n: value }).error.issues, [
            { code: "custom", path: [], message: "Validation exceeds the maximum number of checks." },
          ]);
          assert.equal(TreeSchema.safeParse({ n: null, extra: 1 }).success, false);
          assert.equal(TreeSchema.safeParse({ n: null }).success, true);
        `
      );

      expect(stdout).toBe("");
    }
  );

  it("charges recursive paths independently of a deep sibling", async () => {
    let sibling: Raw = { type: "string" };

    for (let index = 0; index < 27; index += 1) {
      sibling = { type: "object", properties: { child: sibling } };
    }

    const { directory, result } = await client({
      Node: { type: "object", properties: { next: ref("Node"), sibling } },
    });

    await expect(
      consumerDiagnostics(
        result,
        `
          const node: api.Node = { next: { next: {} } };
          const parsed: api.Node = api.NodeSchema.parse(node);
        `
      )
    ).resolves.toStrictEqual([]);
    await runExample(
      directory,
      `
        import assert from "node:assert/strict";
        import { NodeSchema } from "./index.ts";
        let node = {};
        for (let i = 0; i < 32; i += 1) node = { next: node };
        assert.equal(NodeSchema.parse(node), node);
        assert.equal(NodeSchema.safeParse({ next: node, sibling: false }).success, false);
        node.next = node;
        assert.equal(NodeSchema.safeParse(node).error.issues[0].message, "Validation exceeds the maximum nesting depth.");
      `
    );
  });

  it.each([false, true])(
    "keeps validated getters and key presence without reading extras (int64 %s)",
    async (int64) => {
      const { directory } = await client({
        Person: {
          type: "object",
          properties: { name: { type: "string" }, row: ref("Row") },
          required: ["name"],
          dependentRequired: { name: ["extra"] },
        },
        Row: { type: "object", properties: { value: { type: "integer" } } },
        ...(int64 && { Unused: { type: "integer", format: "int64" } }),
      });

      const { stdout } = await runExample(
        directory,
        `
          import assert from "node:assert/strict";
          import { PersonSchema } from "./index.ts";
          const row = {value: 1};
          const source = {
            row,
            get name() {
              row.value = "invalid";
              return "Ada";
            },
            get extra() { throw new Error("unexpected read"); },
            other: "kept",
          };
          const parsed = PersonSchema.parse(source);
          assert.deepEqual(parsed, {row:{value:1}, name:"Ada", extra:undefined, other:"kept"});
          assert.equal(PersonSchema.safeParse(parsed).success, true);
          assert.equal(Object.getOwnPropertyDescriptor(parsed,"extra").get, undefined);
          assert.throws(() => source.extra, /unexpected read/);
          assert.equal(PersonSchema.safeParse({name:"Ada"}).success, false);
          const inherited = {__proto__: source, extra: true};
          assert.equal(PersonSchema.safeParse(inherited).success, false);
        `
      );

      expect(stdout).toBe("");
    }
  );

  it(
    "bounds scalar reuse separately and observes fresh inputs",
    { timeout: 30_000 },
    async () => {
      const scalar = ref("Scalar");

      const { directory } = await client({
        Leaf: { type: "integer" },
        Scalar: { allOf: [ref("Leaf")], maximum: 4 },
        Repeated: { type: "array", items: scalar },
        ExactlyOne: { oneOf: [scalar, scalar] },
        Row: {
          type: "object",
          properties: { value: scalar, child: ref("Row") },
        },
        Rows: { type: "array", items: ref("Row") },
      });

      const { stdout } = await runExample(
        directory,
        `
          import assert from "node:assert/strict";
          import { ExactlyOneSchema, RepeatedSchema, RowsSchema } from "./index.ts";
          const flat = Array(1_000_001).fill(1);
          assert.equal(RepeatedSchema.safeParse(flat).success, true);
          flat.push(1);
          assert.deepEqual(RepeatedSchema.safeParse(flat).error.issues, [
            { code: "custom", path: [], message: "Validation exceeds the maximum number of reused results." },
          ]);
          flat.pop();
          flat.fill(2, 500_000);
          assert.equal(RepeatedSchema.safeParse(flat).success, true);
          assert.equal(ExactlyOneSchema.safeParse(1).success, false);
          let deep = { value: 1 };
          for (let level = 0; level < 100; level += 1) {
            const cold = RowsSchema.safeParse([deep]);
            const warm = RowsSchema.safeParse([{ value: 1 }, deep]);
            assert.equal(warm.success, cold.success);
            if (!cold.success) {
              assert.equal(warm.error.issues[0].message, "Validation exceeds the maximum nesting depth.");
              break;
            }
            deep = { child: deep };
          }
          assert.equal(RowsSchema.safeParse([deep]).success, false);
          const row = { value: 1 };
          assert.equal(RowsSchema.safeParse([row, row]).success, true);
          row.value = 5;
          const paths = (rows) => RowsSchema.safeParse(rows).error.issues.map(issue => issue.path);
          assert.deepEqual(paths([row, row]), [[0, "value"], [1, "value"]]);
          let reads = 0;
          const changing = {
            get value() {
              assert.equal(RepeatedSchema.safeParse([1, 1]).success, true);
              return ++reads === 1 ? 1 : 5;
            },
          };
          const parsed = RowsSchema.parse([changing, changing]);
          assert.equal(parsed[0], parsed[1]);
          assert.deepEqual(parsed, [{value: 1}, {value: 1}]);
          assert.equal(reads, 1);
          assert.deepEqual(paths([changing, changing]), [[0, "value"], [1, "value"]]);
          assert.equal(reads, 2);
        `
      );

      expect(stdout).toBe("");
    }
  );
});
