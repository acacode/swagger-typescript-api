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

export async function checkTrace(name: string, ...traces: Observation[][]) {
  const directory = await temporaryDirectory();
  const spec = `spec/${name}.spock`;
  const lines = traces.flat().map((event) => JSON.stringify(event));

  // Spock treats null as a wildcard. Its field coverage is per trace.
  const { stdout } = await execute("spock", ["types", spec]);
  const consumer = join(directory, "trace.ts");

  await writeFile(
    consumer,
    `${stdout}
type Concrete<T> = T extends object ? { [K in keyof T]: Concrete<T[K]> } : NonNullable<T>;
type Frame = { [K in ActionName]: { action: K; args: ActionArgs[K]; state: State } }[ActionName];
[
${lines.join(",\n")}
] satisfies Concrete<Frame>[];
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

  for (const events of traces) {
    await expect(events).toConformTo(spec, coverage);
  }
}

export async function checkAllStates(name: string, ...traces: Observation[][]) {
  await checkTrace(name, ...traces);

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
    .object({
      outcome: z.object({ kind: z.literal("ok") }),
      unchecked: z.tuple([]),
      distinct: z.int().positive(),
      generated: z.int().positive(),
    })
    .parse(JSON.parse(stdout));

  const observed = new Set(
    traces.flat().map(({ state }) => JSON.stringify(state))
  );

  expect(observed.size).toBe(report.distinct);

  return report;
}
