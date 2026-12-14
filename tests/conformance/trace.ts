import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { expect } from "vitest";
import "vitest-spock/node/setup";
import * as z from "zod";

import type { JsonValue } from "../../src/ir.ts";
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

export async function checkTypes(name: string, events: Observation[]) {
  const directory = await temporaryDirectory();
  const spec = `spec/${name}.spock`;
  const lines = new Set(events.map((event) => JSON.stringify(event)));

  // Spock treats null as a wildcard. Its field coverage is per trace.
  const { stdout } = await execute("spock", ["types", spec]);
  const consumer = join(directory, "trace.ts");

  await writeFile(
    consumer,
    `${stdout}
type Concrete<T> = T extends object ? { [K in keyof T]: Concrete<T[K]> } : NonNullable<T>;
type CompleteArgs<T extends readonly unknown[]> = { [I in keyof T]: Required<T[I]> };
type Frame = { [K in ActionName]: { action: K; args: CompleteArgs<ActionArgs[K]>; state: State } }[ActionName];
${[...lines].map((line) => `(${line}) satisfies Concrete<Frame>;`).join("\n")}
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
}

export async function checkTrace(name: string, ...traces: Observation[][]) {
  await checkTypes(name, traces.flat());

  for (const events of traces) {
    await expect(events).toConformTo(`spec/${name}.spock`, coverage);
  }
}

export async function modelReport(name: string) {
  const { stdout } = await execute("spock", [
    "check",
    `spec/${name}.spock`,
    "--exact",
    "--no-gpu",
    "--no-cache",
    "--ignore-expect",
    "--json",
  ]);

  return z
    .object({
      outcome: z.object({ kind: z.literal("ok") }),
      unchecked: z.tuple([]),
      distinct: z.int().positive(),
      generated: z.int().positive(),
    })
    .parse(JSON.parse(stdout));
}

export function traceKey(value: Observation["state"] | undefined) {
  return JSON.stringify(value, (_, field: JsonValue) => {
    if (!z.util.isPlainObject(field)) {
      return field;
    }

    return Object.fromEntries(
      Object.keys(field)
        .toSorted()
        .map((key) => [key, field[key]])
    );
  });
}

export async function checkAllStates(name: string, ...traces: Observation[][]) {
  await checkTrace(name, ...traces);
  const report = await modelReport(name);

  const observed = new Set(traces.flat().map(({ state }) => traceKey(state)));

  expect(observed.size).toBe(report.distinct);

  return report;
}

export function transitionKey(
  before: Observation["state"] | undefined,
  { action, args, state }: Observation
) {
  return traceKey([before, action.replace(/^State::/u, ""), args, state]);
}

export async function checkAllTransitions(
  name: string,
  ...traces: Observation[][]
) {
  const { generated } = await checkAllStates(name, ...traces);
  const steps = new Set<string>();

  for (const trace of traces) {
    for (const [index, step] of trace.entries()) {
      steps.add(transitionKey(trace[index - 1]?.state, step));
    }
  }

  expect(steps.size).toBe(generated);

  return steps.size - 1;
}
