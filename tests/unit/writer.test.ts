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

describe("generated files", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });

  it("scans each output directory once when regenerating siblings", async () => {
    const directory = await temporaryDirectory();

    const files: Record<string, string> = {};

    for (let index = 0; index < 32; index += 1) {
      files[`file${index}.ts`] = "root";
      files[`nested/file${index}.ts`] = "nested";
    }

    const result = output(files);
    await writeFiles(result, { directory });

    const scans = vi.spyOn(fs, "readdir");
    syncBuiltinESMExports();
    const report = await writeFiles(result, { directory });
    expect(report.written).toStrictEqual(Object.keys(files));
    expect(scans).toHaveBeenCalledTimes(2);
    expect(scans).toHaveBeenCalledWith(directory);
    expect(scans).toHaveBeenCalledWith(join(directory, "nested"));
  });

  it.each([
    ["I.ts", "ı.ts"],
    ["ı.ts", "I.ts"],
  ])(
    "rejects a second folded alias when the writer owns %s",
    async (owned, unowned) => {
      const directory = await temporaryDirectory();
      const options = { directory, clean: true };
      await writeFiles(output({ [owned]: "old" }), options);
      const other = join(directory, unowned);
      await fs.writeFile(other, "mine", { flag: "wx" });

      await expect(
        writeFiles(output({ "i.ts": "new" }), options)
      ).rejects.toThrow("Case conflict at i.ts");
      await expect(fs.readFile(other, "utf-8")).resolves.toBe("mine");
      await expect(fs.readFile(join(directory, owned), "utf-8")).resolves.toBe(
        "old"
      );
    }
  );

  it("prunes the obsolete file and leaves a third, unowned path alone", async () => {
    const directory = await temporaryDirectory();
    const options = { directory, clean: true };
    const additional = join(directory, "Additional");

    await writeFiles(output({ Client: "Old", Schema: "Old" }), options);
    await fs.writeFile(additional, "Mine");
    const report = await writeFiles(output({ Client: "New" }), options);

    expect(report).toStrictEqual({ written: ["Client"], removed: ["Schema"] });
    await expect(fs.readFile(additional, "utf-8")).resolves.toBe("Mine");
    await expect(fs.readFile(join(directory, "Client"), "utf-8")).resolves.toBe(
      "New"
    );
    await expect(fs.stat(join(directory, "Schema"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("refuses to combine an edited file's identity with a replacement's contents", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "model.ts");
    const replacement = join(directory, "replacement");
    await writeFiles(output({ "model.ts": "old" }), { directory });
    await fs.writeFile(path, "edited");
    await fs.writeFile(replacement, "old");

    const { lstat } = fs;

    vi.spyOn(fs, "lstat").mockImplementation(async (name, options) => {
      const info = await lstat(name, options);

      if (name === path) {
        await fs.rename(replacement, path);
      }

      return info;
    });
    syncBuiltinESMExports();

    await expect(
      writeFiles(output({ "model.ts": "new" }), { directory })
    ).rejects.toThrow(
      "Refusing to overwrite unowned or modified file model.ts"
    );
    await expect(fs.readFile(path, "utf-8")).resolves.toBe("old");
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

    const contents = await Promise.all(
      ["a.ts", "b.ts", "c.ts"].map(
        async (name) => await fs.readFile(join(directory, name), "utf-8")
      )
    );

    expect(contents).toStrictEqual(["new", "old", "new"]);

    const scans = vi.spyOn(fs, "readdir");
    syncBuiltinESMExports();
    await expect(writeFiles(next, options)).resolves.toStrictEqual({
      written: ["a.ts", "c.ts", "b.ts"],
      removed: ["stale.ts"],
    });
    expect(scans).toHaveBeenCalledExactlyOnceWith(directory);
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

  it("leaves manually restored names alone after an interrupted clean", async () => {
    const directory = await temporaryDirectory();
    const options = { directory, clean: true };

    const originals = {
      "Pet.ts": "pet1",
      "missing.ts": "old",
      "edited.ts": "old",
    };

    await writeFiles(output(originals), options);
    await fs.unlink(join(directory, "missing.ts"));
    await fs.writeFile(join(directory, "edited.ts"), "mine");

    await interrupt(
      directory,
      output({ "pet.ts": "pet2", "later.ts": "" }),
      "later.ts"
    );
    await fs.unlink(join(directory, "pet.ts"));

    for (const [name, content] of Object.entries(originals)) {
      await fs.writeFile(join(directory, name), content);
    }

    const report = await writeFiles(output({ "new.ts": "" }), options);
    expect(report.removed).toStrictEqual([]);

    for (const [name, content] of Object.entries(originals)) {
      await expect(fs.readFile(join(directory, name), "utf-8")).resolves.toBe(
        content
      );
    }
  });

  it.each(["first.ts", "pet.ts"])(
    "recovers a change of spelling interrupted at %s",
    async (target) => {
      const directory = await temporaryDirectory();
      const options = { directory, clean: true };
      await writeFiles(output({ "Pet.ts": "old" }), options);

      const next = output({ "first.ts": "", "pet.ts": "new" });
      await interrupt(directory, next, target);
      await expect(writeFiles(next, options)).resolves.toMatchObject({
        written: ["first.ts", "pet.ts"],
      });
      await expect(
        fs.readFile(join(directory, "pet.ts"), "utf-8")
      ).resolves.toBe("new");
    }
  );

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
