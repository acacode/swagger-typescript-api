import { describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { objectCases, observe } from "./objects.ts";
import { checkAllStates, checkTypes } from "./trace.ts";

const aliases = [
  ["patterns", "Patterns"],
  ["named", "Named"],
  ["both", "Both"],
  ["either", "Either"],
  ["one", "One"],
  ["integers", "Integers"],
] as const;

function assignments(data: Raw, { state }: ReturnType<typeof observe>) {
  const lines = [`{ const value = ${JSON.stringify(data)} as const;`];

  for (const [key, name] of aliases) {
    if (state[key]) {
      lines.push(`value satisfies api.${name};`);
    }
  }

  // Missing tag and non-string x are visible without evaluating patterns.
  if (!Object.hasOwn(data, "tag") || state.input.x === "Integer") {
    lines.push("value /*TS1360*/satisfies/*end*/ api.Named;");
  }

  lines.push("}");

  return lines.join("\n");
}

describe("Object evaluation", () => {
  it("rejects a partial parse argument even with a complete state", async () => {
    const [sample] = await objectCases();

    if (!sample) {
      throw new Error("Missing initial input");
    }

    const event = observe(sample, "parse");

    await expect(
      checkTypes("objects", [{ ...event, args: [{ x: sample.input.x }] }])
    ).rejects.toThrow(/missing.*xid/u);
  });

  it.each([
    { name: "fresh frozen inputs" },
    { name: "one mutable object", reused: {} },
  ])(
    "checks all six validators and every catchall policy with $name",
    { timeout: 60_000 },
    async ({ reused }) => {
      const cases = await objectCases();

      const observations = cases.map((sample, index) => ({
        ...sample,
        event: observe(sample, index === 0 ? "init" : "parse", reused),
      }));

      expect(observations).toHaveLength(405);
      await checkAllStates(
        "objects",
        observations.map(({ event }) => event)
      );

      if (!reused) {
        for (const [check, group] of Map.groupBy(
          observations,
          (sample) => sample.check
        )) {
          await check(
            group.map(({ data, event }) => assignments(data, event)).join("\n")
          );
        }
      }
    }
  );

  it("uses only fields visible in JSON for every object state", async () => {
    const cases = await objectCases();

    const events = cases.map((sample, index) => {
      const data = { ...sample.data };
      Object.setPrototypeOf(data, { tag: "ok" });

      if (!Object.hasOwn(data, "xid")) {
        Object.defineProperty(data, "xid", { value: 2 });
      }

      expect(JSON.stringify(data)).toBe(JSON.stringify(sample.data));

      return observe({ ...sample, data }, index === 0 ? "init" : "parse");
    });

    await checkAllStates("objects", events);
  });
});
