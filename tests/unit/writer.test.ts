import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import timers from "node:timers/promises";

import { afterEach, describe, expect, it, vi } from "vitest";

import * as Sta from "../../src/index.ts";
import { temporaryDirectory } from "../temporary.ts";

const output = (files: Record<string, string>): Sta.Success => ({
  ok: true,
  diagnostics: [],
  files: Object.entries(files).map(([path, content]) => ({ path, content })),
});

async function interrupt(
  directory: string,
  result: Sta.Success,
  target: string
) {
  const { rename } = fs;

  const move = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
    if (to === join(directory, target) && dirname(String(from)) !== directory) {
      throw new Error("Interrupted write");
    }

    await rename(from, to);
  });

  syncBuiltinESMExports();

  await expect(Sta.write(result, { directory, clean: true })).rejects.toThrow(
    "Interrupted write"
  );
  move.mockRestore();
  syncBuiltinESMExports();
}

function afterInstall(file: string, change: () => Promise<void>) {
  const { rename } = fs;

  const move = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
    await rename(from, to);

    if (to === file) {
      await change();
    }
  });

  syncBuiltinESMExports();

  return () => {
    move.mockRestore();
    syncBuiltinESMExports();
  };
}

describe("generated files", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });

  it.each([
    ["path", "a\uD800b.ts", "text"],
    ["content", "b.ts", "text\uDFFF"],
  ])(
    "rejects a lone surrogate in the %s before writing",
    async (_, path, text) => {
      const directory = await temporaryDirectory();
      const files = output({ "a.ts": "valid", [path]: text });

      await expect(Sta.write(files, { directory })).rejects.toThrow("Unicode");
      await expect(fs.readdir(directory)).resolves.toStrictEqual([]);
    }
  );

  it("rejects an ill-formed destination before creating it", async () => {
    const base = await temporaryDirectory();
    const directory = join(base, "out\uD800");
    await expect(
      Sta.write(output({ "a.ts": "" }), { directory })
    ).rejects.toThrow("destination directory");
    await expect(fs.readdir(base)).resolves.toStrictEqual([]);
  });

  it("preserves supplementary characters and literal replacement characters on retry", async () => {
    const directory = await temporaryDirectory();
    const path = "🚄\uFFFD.ts";
    const content = "🚀\uFFFD";
    const files = output({ [path]: content });

    await Sta.write(files, { directory });
    const report = await Sta.write(files, { directory });
    expect(report.written).toStrictEqual([path]);
    await expect(fs.readFile(join(directory, path), "utf-8")).resolves.toBe(
      content
    );
  });

  it("refuses malformed manifest bytes instead of treating them as a literal replacement character", async () => {
    const directory = await temporaryDirectory();
    const file = "note\uFFFD.ts";
    const manifest = join(directory, ".sta-manifest.json");
    await Sta.write(output({ [file]: "original" }), { directory });
    const original = await fs.readFile(manifest);
    const offset = original.indexOf("\uFFFD");
    expect(offset).toBeGreaterThan(0);

    const damaged = Buffer.concat([
      original.subarray(0, offset),
      Buffer.of(0xff),
      original.subarray(offset + 3),
    ]);

    await fs.writeFile(manifest, damaged);
    await expect(
      Sta.write(output({}), { directory, clean: true })
    ).rejects.toThrow("Invalid ownership manifest");
    await expect(fs.readFile(join(directory, file), "utf-8")).resolves.toBe(
      "original"
    );
    await expect(fs.readFile(manifest)).resolves.toStrictEqual(damaged);
  });

  it.each([
    ["replace", { "item.ts": "old" }, { "item.ts": "new" }],
    ["create", {}, { "item.ts": "new" }],
    ["prune", { "item.ts": "old" }, {}],
    ["rename", { "item.ts": "old" }, { "Item.ts": "new" }],
  ] as const)(
    "preserves a file changed during publication before %s",
    async (_, previous, incoming) => {
      const directory = await temporaryDirectory();
      const options = { directory, clean: true };
      const path = join(directory, "item.ts");
      await Sta.write(output(previous), options);
      const replacement = join(directory, "manual");
      await fs.writeFile(replacement, "edited");

      const restore = afterInstall(join(directory, "first.ts"), async () => {
        await fs.rename(replacement, path);
      });

      const next = output({ "first.ts": "done", ...incoming });
      await expect(Sta.write(next, options)).rejects.toMatchObject({
        name: "WriteError",
        report: { written: ["first.ts"], removed: [] },
      });
      restore();
      await expect(fs.readFile(path, "utf-8")).resolves.toBe("edited");

      await expect(Sta.write(output({}), options)).resolves.toStrictEqual({
        written: [],
        removed: ["first.ts"],
      });
      await expect(fs.readFile(path, "utf-8")).resolves.toBe("edited");
    }
  );

  it("preserves an in-place edit even when the file size and timestamp are restored", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "item.ts");
    const time = new Date("2000-01-01T00:00:00.000Z");
    await Sta.write(output({ "item.ts": "previous" }), { directory });
    await fs.utimes(path, time, time);

    afterInstall(join(directory, "first.ts"), async () => {
      await fs.writeFile(path, "personal");
      await fs.utimes(path, time, time);
    });

    const files = output({ "first.ts": "ok", "item.ts": "next" });
    await expect(Sta.write(files, { directory })).rejects.toMatchObject({
      name: "WriteError",
      report: { written: ["first.ts"], removed: [] },
    });
    await expect(fs.readFile(path, "utf-8")).resolves.toBe("personal");
  });

  it("does not commit over a manifest replaced during publication", async () => {
    const directory = await temporaryDirectory();
    const manifest = join(directory, ".sta-manifest.json");
    const replacement = join(directory, "manual");
    await fs.writeFile(replacement, "manual");
    afterInstall(join(directory, "item.ts"), async () => {
      await fs.rename(replacement, manifest);
    });
    await expect(
      Sta.write(output({ "item.ts": "new" }), { directory })
    ).rejects.toMatchObject({
      name: "WriteError",
      report: { written: ["item.ts"], removed: [] },
    });
    await expect(fs.readFile(manifest, "utf-8")).resolves.toBe("manual");
  });

  it("rechecks the parent directory before installing a new nested file", async () => {
    const directory = await temporaryDirectory();
    const other = await temporaryDirectory();
    const api = join(other, "api");
    await fs.mkdir(api);
    afterInstall(join(directory, "first.ts"), async () => {
      await fs.symlink(other, join(directory, "nested"), "dir");
    });
    const files = output({ "first.ts": "ok", "nested/api/index.ts": "new" });
    await expect(Sta.write(files, { directory })).rejects.toMatchObject({
      name: "WriteError",
      report: { written: ["first.ts"], removed: [] },
    });
    await expect(fs.readdir(api)).resolves.toStrictEqual([]);
  });

  it.each([
    ["I.ts", "ı.ts"],
    ["nested/I.ts", "nested/ı.ts"],
    ["I/index.ts", "ı/manual.ts"],
    ["api/index.ts", "Api/manual.ts"],
  ])(
    "rejects a folded alias added before installing %s",
    async (path, alias) => {
      const directory = await temporaryDirectory();
      const manual = join(directory, alias);
      afterInstall(join(directory, "first.ts"), async () => {
        await fs.mkdir(dirname(manual), { recursive: true });
        await fs.writeFile(manual, "mine");
      });

      const files = output({ "first.ts": "ok", [path]: "new" });
      await expect(Sta.write(files, { directory })).rejects.toMatchObject({
        name: "WriteError",
        report: { written: ["first.ts"], removed: [] },
      });
      await expect(fs.readFile(manual, "utf-8")).resolves.toBe("mine");
    }
  );

  it.each(["files", "pending"])(
    "rejects an ill-formed path in the manifest's %s before recovery",
    async (section) => {
      const directory = await temporaryDirectory();
      const manifest = join(directory, ".sta-manifest.json");
      const entry = section === "files" ? "0".repeat(64) : {};

      const original = JSON.stringify({
        version: 1,
        files: {},
        [section]: { "old\uD800.ts": entry },
      });

      await fs.writeFile(manifest, original);

      await expect(
        Sta.write(output({ "new.ts": "" }), { directory, clean: true })
      ).rejects.toThrow("Unicode");
      await expect(fs.readFile(manifest, "utf-8")).resolves.toBe(original);
      await expect(fs.readdir(directory)).resolves.toStrictEqual([
        ".sta-manifest.json",
      ]);
    }
  );

  it("scans each output directory once when regenerating siblings", async () => {
    const directory = await temporaryDirectory();

    const files: Record<string, string> = {};

    for (let index = 0; index < 32; index += 1) {
      files[`file${index}.ts`] = "root";
      files[`nested/file${index}.ts`] = "nested";
    }

    const result = output(files);
    await Sta.write(result, { directory });

    const scans = vi.spyOn(fs, "readdir");
    syncBuiltinESMExports();
    const report = await Sta.write(result, { directory });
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
      await Sta.write(output({ [owned]: "old" }), options);
      const other = join(directory, unowned);
      await fs.writeFile(other, "mine", { flag: "wx" });

      await expect(
        Sta.write(output({ "i.ts": "new" }), options)
      ).rejects.toThrow("Case conflict at i.ts");
      await expect(fs.readFile(other, "utf-8")).resolves.toBe("mine");
      await expect(fs.readFile(join(directory, owned), "utf-8")).resolves.toBe(
        "old"
      );
    }
  );

  it("rejects a second folded alias added during a case-only rename", async () => {
    const directory = await temporaryDirectory();
    const options = { directory, clean: true };
    await Sta.write(output({ "I.ts": "old" }), options);
    const manual = join(directory, "ı.ts");
    afterInstall(join(directory, "first.ts"), async () => {
      await fs.writeFile(manual, "mine", { flag: "wx" });
    });

    const next = output({ "first.ts": "ok", "i.ts": "new" });
    await expect(Sta.write(next, options)).rejects.toMatchObject({
      name: "WriteError",
      report: { written: ["first.ts"], removed: [] },
    });
    await expect(fs.readFile(manual, "utf-8")).resolves.toBe("mine");
    await expect(fs.readFile(join(directory, "I.ts"), "utf-8")).resolves.toBe(
      "old"
    );
  });

  it("prunes the obsolete file and leaves a third, unowned path alone", async () => {
    const directory = await temporaryDirectory();
    const options = { directory, clean: true };
    const additional = join(directory, "Additional");

    await Sta.write(output({ Client: "Old", Schema: "Old" }), options);
    await fs.writeFile(additional, "Mine");
    const report = await Sta.write(output({ Client: "New" }), options);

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
    await Sta.write(output({ "model.ts": "old" }), { directory });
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
      Sta.write(output({ "model.ts": "new" }), { directory })
    ).rejects.toThrow(
      "Refusing to overwrite unowned or modified file model.ts"
    );
    await expect(fs.readFile(path, "utf-8")).resolves.toBe("old");
  });

  it("recovers replaced, new and untouched files after a partial write", async () => {
    const directory = await temporaryDirectory();
    const options = { directory, clean: true };
    await Sta.write(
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
    await expect(Sta.write(next, options)).resolves.toStrictEqual({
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
    await Sta.write(output({ "edited.ts": "old", "saved.ts": "old" }), options);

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
    await expect(Sta.write(next, options)).rejects.toThrow(
      "modified file edited.ts"
    );

    const report = await Sta.write(output({ "latest.ts": "" }), options);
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

    await Sta.write(output(originals), options);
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

    const report = await Sta.write(output({ "new.ts": "" }), options);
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
      await Sta.write(output({ "Pet.ts": "old" }), options);

      const next = output({ "first.ts": "", "pet.ts": "new" });
      await interrupt(directory, next, target);
      await expect(Sta.write(next, options)).resolves.toMatchObject({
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
      Sta.write(output({ "a.ts": "" }), { directory })
    ).rejects.toThrow(`If no writer is running, remove ${lock} and retry`);
    await expect(fs.readdir(directory)).resolves.toStrictEqual([".sta-lock"]);
  });
});
