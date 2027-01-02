import { describe, expect, it } from "vitest";

import { objectCases, observe } from "../conformance/objects.ts";
import { checkAllTransitions } from "../conformance/trace.ts";

describe("object evaluation state space", () => {
  it(
    "keeps evaluated keys local to each parse when the same object changes",
    { timeout: 300_000 },
    async () => {
      const cases = await objectCases();
      const [empty] = cases;

      if (!empty) {
        throw new Error("Missing initial input");
      }

      const traces = cases.map((pivot, index) => {
        const body = {};
        const events = [observe(empty, "init", body)];

        // Visit each pair in both directions and each self-loop once.
        for (const other of cases.slice(1, index + 1)) {
          events.push(
            observe(pivot, "parse", body),
            observe(other, "parse", body)
          );
        }

        events.push(observe(empty, "parse", body));

        return events;
      });

      await expect(checkAllTransitions("objects", ...traces)).resolves.toBe(
        164_025
      );
    }
  );
});
