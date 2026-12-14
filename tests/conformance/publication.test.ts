import { describe, expect, it } from "vitest";

import { temporaryDirectory } from "../temporary.ts";
import { init, publish, replace, run } from "./publication.ts";
import { checkTrace } from "./trace.ts";

describe("publication", () => {
  it.each([
    ["Prepare", "Client", "Mine"],
    ["Install", "Schema", "New"],
    ["Install", "Client", "New"],
    ["Prune", "Client", "New"],
    ["Prune", "Schema", "New"],
    ["Prune", "Schema", "Old"],
    ["Commit", "Client", "New"],
    ["Commit", "Schema", "New"],
  ] as const)(
    "replays %s failure and replacement of %s with %s",
    async (fault, path, bytes) => {
      const directory = await temporaryDirectory();

      const steps = [
        init,
        publish("Client", fault),
        publish("Client", "Commit"),
        publish("Client", "NoFault"),
        publish("Schema", fault),
        replace(path, bytes),
        publish("Schema", "NoFault"),
        publish("Client", "NoFault"),
      ];

      const events = [];

      for (const step of steps) {
        events.push({ ...step, state: await run(directory, step) });
      }

      await expect(checkTrace("publication", events)).resolves.toBeUndefined();
    }
  );
});
