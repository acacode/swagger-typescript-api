import { describe, expect, it } from "vitest";

import { writeFiles } from "../../src/index.ts";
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
  await writeFiles(result, { directory });

  return { result, directory };
}

describe("recursive validation work", () => {
  it(
    "validates shared branches and preserves the work limit",
    { timeout: 30_000 },
    async () => {
      const tree = ref("Tree");
      const check = ref("Check");
      const choose = ref("Choose");
      const change = ref("Change");

      const { directory } = await client({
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
          assert.deepEqual(paths([changing, changing]), [[1, "value"]]);
          assert.equal(reads, 2);
        `
      );

      expect(stdout).toBe("");
    }
  );
});
