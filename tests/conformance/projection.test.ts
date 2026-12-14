import { describe, expect, it } from "vitest";

import { initial, projection, submissions } from "./projection.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";

describe("request projection", () => {
  it("checks every pair of submissions on the same object and client", async () => {
    const open = await projection();
    const traces = [];

    for (const [index, first] of submissions.entries()) {
      const submit = open();

      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      // Repeat once, then visit each later submission and return to cover both orders.
      const pairs = submissions
        .slice(index + 1)
        .flatMap((second) => [second, first]);

      for (const operation of [first, first, ...pairs]) {
        trace.push({ ...operation, state: await submit(operation) });
      }

      traces.push(trace);
    }

    await expect(checkAllTransitions("projection", ...traces)).resolves.toBe(
      240
    );
  });
});
