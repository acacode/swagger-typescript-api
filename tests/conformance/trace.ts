import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { assertConforms, SpockConformanceError } from "tear-spock";
import type { TraceState } from "tear-spock";
import { expect } from "vitest";
import * as z from "zod";

import type { JsonValue } from "../../src/ir.ts";
import { execute } from "../e2e/process.ts";
import { temporaryDirectory } from "../temporary.ts";

const coverage = {
  requireAllActions: true,
  requireAllFields: true,
  maxStutters: 0,
};

interface ActionCall {
  readonly action: string;
  readonly args: readonly unknown[];
}

export interface Observation extends ActionCall {
  readonly state: TraceState;
}

async function checkModelTypes(
  name: string,
  events: ActionCall[],
  target: "Call" | "Frame"
) {
  if (events.length === 0) {
    throw new Error(`No observations for ${name}`);
  }

  const directory = await temporaryDirectory();
  const spec = `spec/${name}.spock`;
  const lines = new Set(events.map((event) => JSON.stringify(event)));

  // Require every nested field. Intersect only the forbidden tags (?: never)
  // to keep type checking fast for large unions.
  const { stdout } = await execute("spock", ["x", "types", spec]);
  const consumer = join(directory, "trace.ts");

  await writeFile(
    consumer,
    `${stdout}
type Concrete<T> = T extends readonly unknown[]
  ? { [I in keyof T]: Concrete<T[I]> }
  : T extends object
    ? { [K in keyof T as T[K] extends undefined ? never : K]-?: Concrete<T[K]> }
      & { [K in keyof T as T[K] extends undefined ? K : never]?: never }
    : NonNullable<T>;
type Call = { [K in ActionName]: { action: K; args: ActionArgs[K] } }[ActionName];
type Frame = Call & { state: State };
${[...lines].map((line) => `(${line}) satisfies Concrete<${target}>;`).join("\n")}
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

export async function checkTypes(name: string, events: Observation[]) {
  await checkModelTypes(name, events, "Frame");
}

export async function checkCallTypes(name: string, calls: ActionCall[]) {
  await checkModelTypes(name, calls, "Call");
}

export async function checkTrace(name: string, ...traces: Observation[][]) {
  await checkTypes(name, traces.flat());

  for (const events of traces) {
    try {
      await assertConforms(events, { spec: `spec/${name}.spock`, ...coverage });
    } catch (error) {
      const path = process.env["STA_SPOCK_FAILURE"];

      if (path !== undefined && error instanceof SpockConformanceError) {
        await writeFile(path, JSON.stringify(error.report.outcome));
      }

      throw error;
    }
  }
}

export async function modelReport(name: string) {
  const spec = `spec/${name}.spock`;

  const { stdout } = await execute("spock", [
    "check",
    spec,
    "--exact",
    "--no-gpu",
    "--no-cache",
    "--ignore-expect",
    "--json",
  ]);

  return z
    .object({
      spec: z.literal(spec),
      model: z.literal(name),
      expected: z.literal("ok"),
      outcome: z.object({ kind: z.literal("ok") }),
      unchecked: z.tuple([]),
      distinct: z.int().positive(),
      generated: z.int().min(2),
    })
    .parse(JSON.parse(stdout));
}

export function traceKey(value: TraceState | readonly unknown[] | undefined) {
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

  // Exact BFS counts the initial state and every enabled successor, including
  // revisits. A repeated observation cannot replace a missing transition.
  expect(steps.size).toBe(generated);

  return steps.size - 1;
}
