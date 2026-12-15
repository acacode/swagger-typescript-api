import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";

import { assert, beforeAll, describe, expect, it } from "vitest";
import * as z from "zod";

import { execute } from "../e2e/process.ts";
import { temporaryDirectory } from "../temporary.ts";
import { objectCases, observe } from "./objects.ts";
import { initial } from "./projection.ts";
import {
  checkAllStates,
  checkCallTypes,
  checkTrace,
  checkTypes,
  modelReport,
  traceKey,
} from "./trace.ts";

// Keep the existing comparison counts as a floor even as models change.
const comparisonCounts = new Map([
  ["binary", 14],
  ["equivalence", 2],
  ["exchange", 4],
  ["indices", 4],
  ["linebreaks", 12],
  ["multipart", 2],
  ["names", 12],
  ["projection", 4],
  ["records", 4],
  ["replies", 4],
]);

const opportunity = z.object({
  action: z.string(),
  id: z.string().min(1),
  kind: z.enum(["guard", "write"]),
  facts: z.object({
    operator: z.string().optional(),
    form: z.string().optional(),
  }),
  source: z.object({ text: z.string() }),
  status: z.string(),
  replay: z.unknown().optional(),
});

// A null anywhere in a Spock observation stands for an unknown value.
const concrete: z.ZodType = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.array(concrete),
    z.record(z.string(), concrete),
  ])
);

const call = z.object({
  action: z.string(),
  args: z.array(concrete),
});

const witness = z.object({
  expected: z.enum(["allowed", "refused"]),
  prefix: z.array(call),
  trigger: call,
});

const inventory = z.object({
  spec: z.string(),
  model: z.string(),
  actions: z.record(z.string(), z.int().nonnegative()),
  reachability: z.object({
    distinct: z.int().positive(),
    generated: z.int().positive(),
  }),
  opportunities: z.array(opportunity).min(1),
});

function comparison({ kind, facts }: z.infer<typeof opportunity>) {
  return (
    kind === "write" &&
    (facts.operator === "boundary" || facts.operator === "flip")
  );
}

function targets({ model, actions, opportunities }: z.infer<typeof inventory>) {
  const guards = opportunities.filter(({ kind }) => kind === "guard");
  const comparisons = opportunities.filter(comparison);

  if (Object.hasOwn(actions, "State::reset")) {
    const guarded = new Set(guards.map(({ action }) => action));
    expect(guarded).toContain("State::reset");
    expect(guarded.size).toBeGreaterThanOrEqual(2);
  }

  expect(comparisons.length).toBeGreaterThanOrEqual(
    comparisonCounts.get(model) ?? 0
  );

  return [...guards, ...comparisons];
}

async function checkWitnesses(
  list: z.infer<typeof inventory>,
  report: Awaited<ReturnType<typeof modelReport>>,
  reset: boolean
) {
  expect(list).toMatchObject({ spec: report.spec, model: report.model });
  expect(report).toMatchObject(list.reachability);
  expect(Object.hasOwn(list.actions, "State::reset")).toBe(reset);
  const { model, actions } = list;
  const found = targets(list);
  expect(found.filter(({ status }) => status !== "reached")).toStrictEqual([]);

  const uniqueGuards = new Set<string>();
  const calls: z.infer<typeof call>[] = [];

  for (const { id, action, kind, facts, replay } of found) {
    const { prefix, trigger, expected: outcome } = witness.parse(replay);
    assert.strictEqual(outcome, kind === "guard" ? "refused" : "allowed", id);
    assert.strictEqual(trigger.action, action, id);
    const steps = [...prefix, trigger];

    // A refused reset can be a single call with no arguments.
    if (kind === "write") {
      assert.isNotEmpty(
        steps.flatMap(({ args }) => args),
        id
      );
    } else {
      assert.strictEqual(facts.form, "unique_cause", id);
      const key = traceKey([prefix, trigger]);
      assert.isFalse(uniqueGuards.has(key), `Reused guard witness for ${id}`);
      uniqueGuards.add(key);
    }

    for (const step of steps) {
      assert.strictEqual(step.args.length, actions[step.action], id);
      calls.push(step);
    }
  }

  if (calls.length > 0) {
    await checkCallTypes(model, calls);
  }
}

describe("Trace coverage", async () => {
  const files = await readdir("spec", { recursive: true });
  const models = files.filter((file) => file.endsWith(".spock"));
  const tests = await readdir("tests/conformance");

  // The Rust job also checks every guard and comparison against concrete calls.
  const inventoryPath = process.env["STA_SPOCK_INVENTORY"];

  const coverage =
    inventoryPath === undefined
      ? undefined
      : z
          .object({ models: z.record(z.string(), inventory) })
          .parse(JSON.parse(await readFile(inventoryPath, "utf-8"))).models;

  if (models.length === 0) {
    throw new Error("No Spock models found in spec");
  }

  const guide = await readFile("tests/README.md", "utf-8");

  const links = [
    ...guide.matchAll(
      /\]\(\s*\.\.\/spec\/(?<file>[^\s)]+\.spock)\s*\)(?:\s*\|\s*(?<inputs>\d+)\s*\|)?/gu
    ),
  ];

  it("matches the models linked in tests/README.md", () => {
    for (const name of comparisonCounts.keys()) {
      expect(models).toContain(`${name}.spock`);
    }

    expect(new Set(models)).toStrictEqual(
      new Set(links.map(([, file]) => file))
    );
  });

  describe.each(models)("%s", (file) => {
    const name = file.slice(0, -".spock".length);

    const counts = links.flatMap(([, source, count]) =>
      source === file && count !== undefined ? [Number(count)] : []
    );

    let report: Awaited<ReturnType<typeof modelReport>>;

    beforeAll(async () => {
      report = await modelReport(name);
    }, 30_000);

    it("requires a finite model and test", { timeout: 30_000 }, async () => {
      expect(tests).toContain(`${name}.test.ts`);
      const spec = `spec/${file}`;

      const { stdout } = await execute("spock", [
        "lint",
        spec,
        "--model",
        name,
        "--json",
      ]);

      // The CLI succeeds even when it finds dead branches or redundant guards.
      expect(JSON.parse(stdout)).toMatchObject({
        spec,
        model: name,
        lints: [],
      });

      if (counts.length === 0) {
        return;
      }

      // One idle state, then one result state and two transitions per input.
      const inputs = report.distinct - 1;
      expect(counts, "Inputs in tests/README.md").toStrictEqual([inputs]);
      expect(report.generated).toBe(1 + 2 * inputs);
    });

    it.skipIf(coverage === undefined)(
      "checks guard and comparison witnesses and call types with STA_SPOCK_INVENTORY",
      { timeout: 30_000 },
      async () => {
        const list = coverage?.[name];
        assert.isDefined(list, `Missing Spock inventory for ${name}`);
        await checkWitnesses(list, report, counts.length === 1);
      }
    );
  });

  it("rejects a run without any traces", async () => {
    await expect(checkTrace("projection")).rejects.toThrow(/no observations/iu);
  });

  it("rejects a valid trace that never exercises a required action", async () => {
    const idle = { action: "init", args: [], state: initial };

    await expect(checkTrace("projection", [idle])).rejects.toMatchObject({
      report: { outcome: { kind: "coverage" } },
    });
  });

  it("requires every field of a nested action argument", async () => {
    const directory = await temporaryDirectory();
    const name = relative("spec", join(directory, "nested"));
    await writeFile(
      join(directory, "nested.spock"),
      `
struct Pair { x: Bool, y: Bool }
struct Input { pair: Pair }
struct State { seen: Bool }
impl State {
    action init() -> State { State { seen: false } }
    action record(self, input: Input) -> State { State { seen: input.pair.x || input.pair.y } }
    action next(self) -> State {
        any x: Bool, y: Bool { self.record(Input { pair: Pair { x, y } }) }
    }
}
model nested { init = State::init; next = State::next; }
`
    );

    const init = { action: "init", args: [], state: { seen: false } };

    const record = { action: "record", args: [{ pair: { x: true } }] };
    const frame = { ...record, state: { seen: true } };
    const missing = /Property '"y"' is missing in type/u;

    await expect(checkCallTypes(name, [record])).rejects.toThrow(missing);
    await expect(checkTrace(name, [init, frame])).rejects.toThrow(missing);
  });

  it("requires explicit options and mutually exclusive action tags", async () => {
    const path = { Path: "Enabled" };
    const lists = { Lists: ["Operation", "Same"] };
    const run = { action: "run", args: [path] };
    const result = { PathRequired: [true, false] };

    await checkTypes("sources", [
      { ...run, state: { input: { Some: path }, result } },
      {
        action: "run",
        args: [lists],
        state: { input: { Some: lists }, result: { Duplicate: "Operation" } },
      },
    ]);

    for (const input of [null, {}]) {
      const frame = { ...run, state: { input, result } };
      await expect(checkTypes("sources", [frame])).rejects.toThrow(/TS2322/u);
    }

    const mixed = { ...run, args: [{ ...path, ...lists }] };
    await expect(checkCallTypes("sources", [mixed])).rejects.toThrow(/TS2322/u);
  });

  it("counts a state once when nested fields change order", async () => {
    const cases = await objectCases();

    const events = cases.map((sample, index) =>
      observe(sample, index === 0 ? "init" : "parse")
    );

    const [, sample] = cases;
    assert.isDefined(sample);
    const { additional, ...fields } = sample.input;

    const repeated = observe(
      { ...sample, input: { additional, ...fields } },
      "parse"
    );

    await checkAllStates("objects", [...events, repeated]);
  });
});
