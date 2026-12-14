import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";

import { assert, describe, expect, it } from "vitest";

import { temporaryDirectory } from "../temporary.ts";
import { objectCases, observe } from "./objects.ts";
import { checkAllStates, checkTrace, modelReport } from "./trace.ts";

describe("Trace coverage", async () => {
  const files = await readdir("spec", { recursive: true });
  const models = files.filter((file) => file.endsWith(".spock"));
  const tests = await readdir("tests/conformance");

  if (models.length === 0) {
    throw new Error("No Spock models found in spec");
  }

  it("matches the models linked in tests/README.md", async () => {
    const guide = await readFile("tests/README.md", "utf-8");

    const links = guide.match(
      /(?<=\]\(\s*\.\.\/spec\/)[^\s)]+\.spock(?=\s*\))/gu
    );

    expect(new Set(models)).toStrictEqual(new Set(links));
  });

  it.each(models)("requires a finite model and test for %s", async (file) => {
    const name = file.slice(0, -".spock".length);
    expect(tests).toContain(`${name}.test.ts`);
    await modelReport(name);
  });

  it("rejects a run without any traces", async () => {
    await expect(checkTrace("projection")).rejects.toThrow(/no observations/iu);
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

    const record = {
      action: "record",
      args: [{ pair: { x: true } }],
      state: { seen: true },
    };

    await expect(checkTrace(name, [init, record])).rejects.toThrow(
      /missing.*y/iu
    );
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
