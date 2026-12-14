import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import timers from "node:timers/promises";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { Success } from "../../src/index.ts";
import { writeFiles } from "../../src/index.ts";
import { temporaryDirectory } from "../temporary.ts";

const output = (files: Record<string, string>): Success => ({
  ok: true,
  diagnostics: [],
  files: Object.entries(files).map(([path, content]) => ({ path, content })),
});

async function interrupt(directory: string, result: Success, target: string) {
  const { rename } = fs;

  const move = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
    if (to === join(directory, target) && dirname(String(from)) !== directory) {
      throw new Error("Interrupted write");
    }

    await rename(from, to);
  });

  syncBuiltinESMExports();

  await expect(writeFiles(result, { directory, clean: true })).rejects.toThrow(
    "Interrupted write"
  );
  move.mockRestore();
  syncBuiltinESMExports();
}

describe("interrupted writes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });

  it("recovers replaced, new and untouched files after a partial write", async () => {
    const directory = await temporaryDirectory();
    const options = { directory, clean: true };
    await writeFiles(
      output({ "a.ts": "old", "b.ts": "old", "stale.ts": "" }),
      options
    );

    const next = output({ "a.ts": "new", "c.ts": "new", "b.ts": "new" });
    await interrupt(directory, next, "b.ts");
    await expect(fs.readFile(join(directory, "a.ts"), "utf-8")).resolves.toBe(
      "new"
    );
    await expect(fs.readFile(join(directory, "b.ts"), "utf-8")).resolves.toBe(
      "old"
    );
    await expect(fs.readFile(join(directory, "c.ts"), "utf-8")).resolves.toBe(
      "new"
    );

    await expect(writeFiles(next, options)).resolves.toStrictEqual({
      written: ["a.ts", "c.ts", "b.ts"],
      removed: ["stale.ts"],
    });
    await expect(fs.readFile(join(directory, "b.ts"), "utf-8")).resolves.toBe(
      "new"
    );
  });

  it("keeps edits and unowned files when the next generation changes", async () => {
    const directory = await temporaryDirectory();
    const options = { directory, clean: true };
    await writeFiles(
      output({ "edited.ts": "old", "saved.ts": "old" }),
      options
    );

    const next = output({
      "edited.ts": "new",
      "saved.ts": "new",
      "generated.ts": "",
      "missing.ts": "",
    });

    await interrupt(directory, next, "missing.ts");
    const replacement = join(directory, "replacement");
    await fs.writeFile(replacement, "old");
    await fs.rename(replacement, join(directory, "edited.ts"));
    await fs.writeFile(join(directory, "saved.ts"), "old");
    await fs.writeFile(join(directory, "missing.ts"), "");
    await expect(writeFiles(next, options)).rejects.toThrow(
      "modified file edited.ts"
    );

    const report = await writeFiles(output({ "latest.ts": "" }), options);
    expect(report.removed).toStrictEqual(["generated.ts"]);
    await expect(
      fs.readFile(join(directory, "edited.ts"), "utf-8")
    ).resolves.toBe("old");
    await expect(
      fs.readFile(join(directory, "saved.ts"), "utf-8")
    ).resolves.toBe("old");
    await expect(
      fs.readFile(join(directory, "missing.ts"), "utf-8")
    ).resolves.toBe("");
  });

  it("recovers a change of spelling interrupted before replacement", async () => {
    const directory = await temporaryDirectory();
    const options = { directory, clean: true };
    await writeFiles(output({ "Pet.ts": "old" }), options);

    const next = output({ "pet.ts": "new" });
    await interrupt(directory, next, "pet.ts");
    await expect(writeFiles(next, options)).resolves.toMatchObject({
      written: ["pet.ts"],
    });
    await expect(fs.readFile(join(directory, "pet.ts"), "utf-8")).resolves.toBe(
      "new"
    );
  });

  it("explains how to recover a stale lock without removing a live lock", async () => {
    const directory = await temporaryDirectory();
    const lock = join(directory, ".sta-lock");
    await fs.mkdir(lock);
    vi.spyOn(timers, "setTimeout").mockResolvedValue(undefined);
    syncBuiltinESMExports();
    await expect(
      writeFiles(output({ "a.ts": "" }), { directory })
    ).rejects.toThrow(`If no writer is running, remove ${lock} and retry`);
    await expect(fs.readdir(directory)).resolves.toStrictEqual([".sta-lock"]);
  });
});
