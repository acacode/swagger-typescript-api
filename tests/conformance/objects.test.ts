import { describe, expect, it } from "vitest";

import { objectCases, observe } from "./objects.ts";
import { checkAllStates } from "./trace.ts";

describe("Object evaluation", () => {
  it.each([
    { name: "fresh frozen inputs" },
    { name: "one mutable object", reused: {} },
  ])(
    "checks all six validators and every catchall policy with $name",
    async ({ reused }) => {
      const cases = await objectCases();

      const events = cases.map((sample, index) =>
        observe(sample, index === 0 ? "init" : "parse", reused)
      );

      expect(events).toHaveLength(405);
      await checkAllStates("objects", events);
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
