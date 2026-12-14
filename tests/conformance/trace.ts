import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { expect } from "vitest";
import "vitest-spock/node/setup";
import * as z from "zod";

import { execute } from "../e2e/process.ts";
import { temporaryDirectory } from "../temporary.ts";

const coverage = {
  requireAllActions: true,
  requireAllFields: true,
  maxStutters: 0,
};

// The package's Assertion<T> declaration targets Vitest 4.
declare module "vitest" {
  interface Matchers<R, T> {
    toConformTo(spec: string, options: typeof coverage): Promise<void>;
  }
}

export interface Observation {
  readonly action: string;
  readonly args: readonly unknown[];
  readonly state: object;
}

export async function checkTrace(name: string, events: readonly Observation[]) {
  const directory = await temporaryDirectory();
  const spec = `spec/${name}.spock`;
  const lines = events.map((event) => JSON.stringify(event));

  // Spock permits partial observations. Require a complete state at every
  // step, even when a field has already been observed earlier in the trace.
  const { stdout } = await execute("spock", ["types", spec]);
  const consumer = join(directory, "trace.ts");

  await writeFile(
    consumer,
    `${stdout}
type Frame = { [K in ActionName]: { action: K; args: ActionArgs[K]; state: State } }[ActionName];
[
${lines.join(",\n")}
] satisfies Frame[];
`
  );

  await execute(process.execPath, [
    resolve("node_modules/typescript/bin/tsc"),
    "--ignoreConfig",
    "--noEmit",
    "--lib",
    "esnext",
    consumer,
  ]);

  await expect(events).toConformTo(spec, coverage);
}

export async function checkAllStates(
  name: string,
  events: readonly Observation[]
) {
  await checkTrace(name, events);

  const { stdout } = await execute("spock", [
    "check",
    `spec/${name}.spock`,
    "--exact",
    "--no-gpu",
    "--no-cache",
    "--ignore-expect",
    "--json",
  ]);

  const report = z
    .object({ distinct: z.int().positive() })
    .parse(JSON.parse(stdout));

  const observed = new Set(events.map(({ state }) => JSON.stringify(state)));

  expect(observed.size).toBe(report.distinct);
}
