import { mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";

import { choice, host, serveTests } from "@anomaly/tear/host";
import type { SnapshotOf } from "@anomaly/tear/host";
import { withSpock } from "tear-spock";

import type { Operation } from "./publication.ts";
import {
  contents,
  faults,
  init,
  paths,
  publish,
  replace,
  run,
} from "./publication.ts";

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
  observe: (app) => app.state,
  close: async ({ directory }) => {
    await rm(directory, { recursive: true, force: true });
  },
});

const choices = paths.options.flatMap((path) => [
  ...faults.map((fault) =>
    choice({ writer: publish(path, fault) }, fault === "NoFault" ? 4 : 1)
  ),
  ...contents.options.map((bytes) => choice({ writer: replace(path, bytes) })),
]);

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
    observe: ({ snapshots }: { snapshots: Snapshots }) => snapshots.writer,
  }
);

await serveTests([publication]);
