import { describe, expect, it } from "vitest";

import { compilerGraph } from "../../../src/compiler/limits.ts";
import { finite } from "../../../src/compiler/literals.ts";
import type { Raw } from "../../../src/ir.ts";
import { schemaDocument } from "../../schema.ts";
import { read } from "../input/helpers.ts";

const ref = (name: string) => ({
  $ref: `#/components/schemas/Root/$defs/${name}`,
});

async function values(Root: Raw) {
  const { graph } = await read({ source: schemaDocument("3.2.1", { Root }) });
  const node = graph.child(graph.root, "components", "schemas", "Root");

  return finite(compilerGraph(graph), node)?.map((member) => member.value);
}

describe("Shared literal constraints", () => {
  it("shares long alias chains without skipping sibling constraints", async () => {
    const $defs: Raw = { N0: { enum: ["a", "b"] } };

    for (let i = 1; i <= 1200; i += 1) {
      $defs[`N${i}`] = ref(`N${i - 1}`);
    }

    $defs["Filtered"] = { ...ref("N600"), not: { const: "b" } };
    const allOf = Array.from({ length: 850 }, () => ref("N1200"));
    const root = { $defs, enum: ["a", "b", "c"], allOf };
    await expect(values(root)).resolves.toStrictEqual(["a", "b"]);
    await expect(
      values({ ...root, allOf: [...allOf, ref("Filtered")] })
    ).resolves.toStrictEqual(["a"]);
  });

  it("filters each candidate on the shared graph within the compiler budget", async () => {
    const $defs: Raw = { N0: { type: "string" }, N1: { const: "a" } };

    // Even when every reference target is cached, walking the expanded
    // tree visits more than a million allOf edges.
    for (let i = 2; i <= 32; i += 1) {
      $defs[`N${i}`] = { allOf: [ref(`N${i - 1}`), ref(`N${i - 2}`)] };
    }

    const root = { $defs, enum: ["a", "b"], allOf: [ref("N32")] };

    await expect(values(root)).resolves.toStrictEqual(["a"]);
  });

  it("reuses candidate sets and counts every occurrence in oneOf", async () => {
    const $defs: Raw = { N0: { const: 1 } };

    for (let i = 1; i <= 5; i += 1) {
      const option = ref(`N${i - 1}`);
      $defs[`N${i}`] = { anyOf: [option, option] };
    }

    const option = ref("N5");
    await expect(values({ $defs, anyOf: [option] })).resolves.toStrictEqual([
      1,
    ]);
    await expect(
      values({ $defs, oneOf: [option, option, { const: 2 }] })
    ).resolves.toStrictEqual([2]);
  });

  it("keeps cycle cutoffs local to each path", async () => {
    const $defs = { A: { not: ref("B") }, B: { not: ref("A") } };
    const root = { $defs, enum: [1], allOf: [ref("A"), ref("B")] };

    await expect(values(root)).resolves.toStrictEqual([1]);
  });

  it("checks the full depth when reusing a completed predicate", async () => {
    const $defs: Raw = { N0: { const: 1 } };

    for (let i = 1; i <= 512; i += 1) {
      $defs[`N${i}`] = { allOf: [ref(`N${i - 1}`)] };
    }

    const root = { $defs, enum: [1], allOf: [ref("N256"), ref("N511")] };
    await expect(values(root)).resolves.toStrictEqual([1]);
    await expect(
      values({ ...root, allOf: root.allOf.toReversed() })
    ).resolves.toStrictEqual([1]);
    await expect(
      values({ ...root, allOf: [ref("N256"), ref("N512")] })
    ).rejects.toMatchObject({ code: "SCHEMA_DEPTH" });
  });
});
