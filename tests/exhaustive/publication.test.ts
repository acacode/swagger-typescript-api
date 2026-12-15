import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

import { assertConforms } from "tear-spock";
import { describe, expect, it } from "vitest";

import type { Operation } from "../conformance/publication.ts";
import { history, init, operations, run } from "../conformance/publication.ts";
import type { Observation } from "../conformance/trace.ts";
import {
  checkTypes,
  modelReport,
  traceKey,
  transitionKey,
} from "../conformance/trace.ts";
import { temporaryDirectory } from "../temporary.ts";

describe("publication state space", () => {
  it(
    "replays every operation from a shortest history for each reachable state",
    { timeout: 1_800_000 },
    async () => {
      const { distinct, generated } = await modelReport("publication");
      const root = await temporaryDirectory();
      const start = await run(root, init);

      const histories = new Map<string, Operation[]>([[traceKey(start), []]]);

      const observations: Observation[] = [{ ...init, state: start }];
      const transitions = new Set<string>();

      for (const [before, prefix] of histories) {
        for (const operation of operations) {
          const steps = [...prefix, operation];
          const directory = await mkdtemp(join(root, "writer-"));
          const events = await history(directory, steps);
          await rm(directory, { recursive: true, force: true });

          const previous = events.at(-2)?.state;
          expect(traceKey(previous)).toBe(before);
          await assertConforms(events, {
            spec: "spec/publication.spock",
            requireAllActions: false,
            requireAllFields: true,
            maxStutters: 0,
          });

          const last = events.at(-1);

          if (!last) {
            throw new Error("Missing publication observation");
          }

          observations.push(last);
          transitions.add(transitionKey(previous, last));
          const after = traceKey(last.state);

          if (!histories.has(after)) {
            histories.set(after, steps);
          }
        }

        expect(histories.size).toBeLessThanOrEqual(distinct);
      }

      expect(histories.size).toBe(distinct);
      expect(transitions.size).toBe(generated - 1);
      await checkTypes("publication", observations);
    }
  );
});
