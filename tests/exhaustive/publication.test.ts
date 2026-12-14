import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { Operation } from "../conformance/publication.ts";
import { history, init, operations, run } from "../conformance/publication.ts";
import type { Observation } from "../conformance/trace.ts";
import { checkTypes, modelReport } from "../conformance/trace.ts";
import { temporaryDirectory } from "../temporary.ts";

describe("publication state space", () => {
  it(
    "replays every operation from a shortest history for each reachable state",
    { timeout: 1_800_000 },
    async () => {
      const { distinct, generated } = await modelReport("publication");
      const root = await temporaryDirectory();
      const start = await run(root, init);

      const histories = new Map<string, Operation[]>([
        [JSON.stringify(start), []],
      ]);

      const observations: Observation[] = [{ ...init, state: start }];
      const transitions = new Set<string>();

      for (const [before, prefix] of histories) {
        for (const operation of operations) {
          const steps = [...prefix, operation];
          const directory = await mkdtemp(join(root, "writer-"));
          const events = await history(directory, steps);
          await rm(directory, { recursive: true, force: true });

          expect(JSON.stringify(events.at(-2)?.state)).toBe(before);
          await expect(events).toConformTo("spec/publication.spock", {
            requireAllActions: false,
            requireAllFields: true,
            maxStutters: 0,
          });

          const last = events.at(-1);

          if (!last) {
            throw new Error("Missing publication observation");
          }

          observations.push(last);
          transitions.add(JSON.stringify([before, last]));
          const after = JSON.stringify(last.state);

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
