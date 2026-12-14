import { assert, describe, it } from "vitest";

import { objectCases, observe } from "./objects.ts";
import { checkAllStates } from "./trace.ts";

describe("Trace coverage", () => {
  it("counts a state once when nested fields change order", async () => {
    const cases = await objectCases();

    const events = cases.map((sample, index) =>
      observe(sample, index === 0 ? "init" : "parse")
    );

    const [, sample] = cases;
    assert.isDefined(sample);
    const { additional, ...fields } = sample.input;

    const repeated = observe(
      { ...sample, input: { additional, ...fields } },
      "parse"
    );

    await checkAllStates("objects", [...events, repeated]);
  });
});
