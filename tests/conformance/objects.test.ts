import { describe, expect, it } from "vitest";

import { objectCases, observe } from "./objects.ts";
import { checkAllStates } from "./trace.ts";

describe("Object evaluation", () => {
  it("matches all six generated validators for every input and catchall policy", async () => {
    const cases = await objectCases();

    const events = cases.map((sample, index) =>
      observe(sample, index === 0 ? "init" : "parse")
    );

    expect(events).toHaveLength(405);
    await checkAllStates("objects", events);
  });
});
