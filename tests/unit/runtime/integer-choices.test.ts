import { isDeepStrictEqual } from "node:util";

import { describe, expect, it, vi } from "vitest";

import { IntegerBranch } from "../../../src/runtime/integer-choices.ts";
import type { IntegerPath } from "../../../src/runtime/integer-choices.ts";

function project(branch: IntegerBranch, root: IntegerPath) {
  const charge = vi.fn<(work: number) => void>();

  return branch.solve(root, charge, (data) => data);
}

function independentChoices() {
  const branch = new IntegerBranch();
  const fields = new Map<string, IntegerPath>();

  for (const [key, value] of [
    ["a", 1n],
    ["b", 2n],
  ] as const) {
    const path: IntegerPath = {};
    fields.set(key, path);
    const ordinary = new IntegerBranch();
    ordinary.requireNumber(path, Number(value));
    const exact = new IntegerBranch();
    exact.requireBigInt(path, value);
    branch.anyOf(path, [ordinary, exact]);
  }

  return { branch, root: { fields } };
}

describe("Integer branch search", () => {
  it("preserves the unsafe integer when either choice can keep one bigint", () => {
    const count: IntegerPath = {};
    const id: IntegerPath = {};

    const root = {
      fields: new Map([
        ["count", count],
        ["id", id],
      ]),
    };

    const value = 9_007_199_254_740_993n;
    const rounded = new IntegerBranch();
    rounded.requireBigInt(count, 1n);
    rounded.requireNumber(id, Number(value));
    const lossless = new IntegerBranch();
    lossless.requireNumber(count, 1);
    lossless.requireBigInt(id, value);

    const branch = new IntegerBranch();
    branch.anyOf(root, [rounded, lossless]);

    expect(project(branch, root)).toStrictEqual({ count: 1, id: value });
  });

  it("omits a field projection when one alternative leaves it unconstrained", () => {
    const id: IntegerPath = {};
    const root = { fields: new Map([["id", id]]) };
    const numeric = new IntegerBranch();
    numeric.requireNumber(id, 7);
    const branch = new IntegerBranch();
    branch.anyOf(root, [numeric, new IntegerBranch()]);

    expect(project(numeric, root)).toStrictEqual({ id: 7 });
    expect(project(branch, root)).toBeUndefined();
  });

  it("drops the nested requirements of a rejected alternative", () => {
    const path: IntegerPath = {};
    const exact = new IntegerBranch();
    exact.requireBigInt(path, 7n);
    const conflicting = new IntegerBranch();
    conflicting.requireNumber(path, 7);
    conflicting.anyOf(path, [exact]);
    const ordinary = new IntegerBranch();
    ordinary.requireNumber(path, 7);

    const branch = new IntegerBranch();
    branch.anyOf(path, [conflicting, ordinary]);

    expect(project(conflicting, path)).toBeNull();
    expect(project(branch, path)).toBe(7);
  });

  it("relaxes the exact preference when a sibling requires a number", () => {
    const path: IntegerPath = {};
    const branch = new IntegerBranch();
    const exact = new IntegerBranch();
    const ordinary = new IntegerBranch();
    const value = 9_007_199_254_740_993n;

    exact.requireBigInt(path, value);
    ordinary.requireNumber(path, Number(value));
    branch.anyOf(path, [exact, ordinary]);
    branch.requireNumber(path, Number(value));

    const charge = vi.fn<(work: number) => void>();
    const result = branch.solve(path, charge, (data) => data ?? null);
    expect(result).toBe(Number(value));
  });

  it("retries disjoint paths when the entire candidate fails validation", () => {
    const { branch, root } = independentChoices();
    const candidates: unknown[] = [];

    let work = 0;

    function charge(steps: number) {
      work += steps;
    }

    const result = branch.solve(root, charge, (projection) => {
      candidates.push(projection);

      return isDeepStrictEqual(projection, { a: 1, b: 2 }) ? "accepted" : null;
    });

    expect(result).toBe("accepted");
    expect(work).toBeGreaterThanOrEqual(candidates.length);
    expect(candidates).toStrictEqual([
      { a: 1n, b: 2n },
      { a: 1n, b: 2 },
      { a: 1, b: 2n },
      { a: 1, b: 2 },
    ]);
  });

  it("stops on a work limit and starts the next search with fresh assignments", () => {
    const { branch, root } = independentChoices();
    const accept = vi.fn<() => null>(() => null);
    let remaining = 3;

    function charge(work: number) {
      remaining -= work;

      if (remaining < 0) {
        throw new RangeError("work limit");
      }
    }

    expect(() => branch.solve(root, charge, accept)).toThrow("work limit");
    expect(accept).not.toHaveBeenCalled();
    remaining = 100;

    const retry = branch.solve(root, charge, (data) =>
      isDeepStrictEqual(data, { a: 1, b: 2 }) ? "both ordinary" : null
    );

    expect(retry).toBe("both ordinary");
  });
});
