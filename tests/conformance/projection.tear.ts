import { choice, host, serveTests } from "@anomaly/tear/host";
import type { SnapshotOf } from "@anomaly/tear/host";
import { runHostDrive, withSpock } from "tear-spock";

import { mapAction } from "./drive.ts";
import { initial, projection, submissions } from "./projection.ts";
import type { Submission } from "./projection.ts";

const open = await projection();

type Submit = ReturnType<typeof open>;

interface App {
  submit: Submit;
  state: typeof initial | Awaited<ReturnType<Submit>>;
}

const client = host({
  open(): App {
    return { submit: open(), state: initial };
  },
  async act(app, operation: Submission) {
    app.state = await app.submit(operation);
  },
  observe: (app): App["state"] => app.state,
});

const choices = submissions.map((step) => choice({ client: step }));

interface Snapshots {
  client: SnapshotOf<typeof client>;
}

const requests = withSpock(
  {
    kind: "tear-test",
    id: "projection",
    maxSteps: 12,
    hosts: { client },
    choices: () => choices,
  },
  {
    spec: "spec/projection.spock",
    action: (step: { client: Submission }) => step.client,
    observe: ({ snapshots }: { snapshots: Snapshots }): Snapshots["client"] =>
      snapshots.client,
  }
);

await (process.argv.includes("--spock")
  ? runHostDrive(client, { mapAction: mapAction(submissions) })
  : serveTests([requests]));
