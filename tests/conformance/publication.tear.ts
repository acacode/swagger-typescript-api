import { mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";

import { choice, host, serveTests } from "@anomaly/tear/host";
import type { SnapshotOf } from "@anomaly/tear/host";
import { runHostDrive, withSpock } from "tear-spock";

import { mapAction, withCoverage } from "./drive.ts";
import type { Operation } from "./publication.ts";
import { init, operations, run } from "./publication.ts";

const writer = host({
  async open({ dataDir }) {
    const directory = await mkdtemp(
      join(await realpath(dataDir), "publication-")
    );

    return { directory, state: await run(directory, init) };
  },
  async act(app, operation: Operation) {
    app.state = await run(app.directory, operation);
  },
  observe: (app): Awaited<ReturnType<typeof run>> => app.state,
  close: async ({ directory }) => {
    await rm(directory, { recursive: true, force: true });
  },
});

const choices = operations.map((step) =>
  choice({ writer: step }, step.args[1] === "NoFault" ? 4 : 1)
);

interface Snapshots {
  writer: SnapshotOf<typeof writer>;
}

const publication = withSpock(
  {
    kind: "tear-test",
    id: "publication",
    maxSteps: 8,
    hosts: { writer },
    choices: () => choices,
  },
  {
    spec: "spec/publication.spock",
    action: (step: { writer: Operation }) => step.writer,
    observe: ({ snapshots }: { snapshots: Snapshots }): Snapshots["writer"] =>
      snapshots.writer,
  }
);

const covered = withCoverage(
  publication,
  { Replaced: 1, Published: 1, Interrupted: 1, Refused: 1 },
  (world) => {
    const { report } = world.snapshots.writer;
    world.collect(report === "None" ? "Replaced" : report.Some.outcome);
  }
);

await (process.argv.includes("--spock")
  ? runHostDrive(writer, { mapAction: mapAction(operations) })
  : serveTests([covered]));
