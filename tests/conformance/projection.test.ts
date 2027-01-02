import { describe, expect, it } from "vitest";

import { compileExample } from "../consumer.ts";
import { initial, projection, submissions } from "./projection.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";

describe("request projection", () => {
  it("checks every pair of submissions on the same object and client", async () => {
    const open = await projection(async (directory) => {
      await compileExample(
        directory,
        `
        const { wire } = api.createClient();
        let value = 5;
        const input = { v: { get id() { return value; } } };
        wire.query({ query: input });
        value++;
        wire.urlencoded({ body: input });
        wire.multipart({ body: input });
        const invalid = { v: { get id() { return "5"; } } };
        // the query requires a numeric id
        wire.query({ /*TS2322*/query/*end*/: invalid });
        // URL encoding keeps the logical value type
        wire.urlencoded({ /*TS2322*/body/*end*/: invalid });
        // multipart keeps the logical value type
        wire.multipart({ /*TS2322*/body/*end*/: invalid });
      `
      );
    });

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
