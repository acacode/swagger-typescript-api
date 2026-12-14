import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";
import * as z from "zod";

import { WriteError, writeFiles } from "../../src/index.ts";
import { temporaryDirectory } from "../temporary.ts";
import type { Observation } from "./trace.ts";
import { checkTrace } from "./trace.ts";

const paths = z.enum(["Client", "Schema"]);
const contents = z.enum(["Old", "New", "Mine"]);

const digest = z
  .string()
  .transform((hash) =>
    contents.options.find(
      (value) => createHash("sha256").update(value).digest("hex") === hash
    )
  )
  .pipe(contents);

const manifest = ".sta-manifest.json";

const ownership = z.strictObject({
  version: z.literal(1),
  files: z.partialRecord(paths, digest),
  pending: z.partialRecord(paths, z.record(z.string(), digest)).optional(),
});

type Path = z.infer<typeof paths>;

type Fault = "Prepare" | "Install" | "Prune" | "Commit" | "NoFault";

async function observe(directory: string) {
  const entries = await fs.readdir(directory);

  const record = ownership.parse(
    JSON.parse(await fs.readFile(join(directory, manifest), "utf-8"))
  );

  const files = [];

  for (const path of paths.options) {
    const saved = record.files[path] ?? "Absent";

    if (!entries.includes(path)) {
      files.push([path, { bytes: "Absent", saved, candidate: "Absent" }]);
      continue;
    }

    const file = join(directory, path);
    const bytes = contents.parse(await fs.readFile(file, "utf-8"));
    const { dev, ino, mtimeNs } = await fs.lstat(file, { bigint: true });

    const candidate =
      record.pending?.[path]?.[`${dev}:${ino}:${mtimeNs}`] ?? "Absent";

    files.push([path, { bytes, saved, candidate }]);
  }

  return { files, pending: record.pending !== undefined };
}

async function publish(directory: string, target: Path, fault: Fault) {
  const { rename, unlink } = fs;
  const interruption = new Error(`Interrupted at ${fault}`);
  let prepared = false;
  vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
    if (to === join(directory, manifest)) {
      if (fault === (prepared ? "Commit" : "Prepare")) {
        throw interruption;
      }

      prepared = true;
    } else if (fault === "Install" && to === join(directory, target)) {
      throw interruption;
    }

    await rename(from, to);
  });
  vi.spyOn(fs, "unlink").mockImplementation(async (file) => {
    if (fault === "Prune") {
      throw interruption;
    }

    await unlink(file);
  });
  syncBuiltinESMExports();

  try {
    const report = await writeFiles(
      { ok: true, diagnostics: [], files: [{ path: target, content: "New" }] },
      { directory, clean: true }
    );

    return { outcome: "Published", ...report };
  } catch (error) {
    if (!(error instanceof WriteError)) {
      throw error;
    }

    if (error.cause === interruption) {
      return { outcome: "Interrupted", ...error.report };
    }

    if (
      error.message ===
      `Refusing to overwrite unowned or modified file ${target}`
    ) {
      return { outcome: "Refused", ...error.report };
    }

    throw error;
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  }
}

describe("publication", () => {
  it.each([
    ["Prepare", "Client", "Mine"],
    ["Install", "Schema", "New"],
    ["Install", "Client", "New"],
    ["Prune", "Client", "New"],
    ["Prune", "Schema", "New"],
    ["Prune", "Schema", "Old"],
    ["Commit", "Client", "New"],
    ["Commit", "Schema", "New"],
  ] as const)(
    "replays %s failure and replacement of %s with %s",
    async (fault, path, bytes) => {
      const directory = await temporaryDirectory();

      const initial = await writeFiles(
        {
          ok: true,
          diagnostics: [],
          files: paths.options.map((name) => ({ path: name, content: "Old" })),
        },
        { directory, clean: true }
      );

      const events: Observation[] = [
        {
          action: "init",
          args: [],
          state: {
            ...(await observe(directory)),
            report: { Some: { outcome: "Published", ...initial } },
          },
        },
      ];

      async function attempt(target: Path, at: Fault) {
        const report = await publish(directory, target, at);
        events.push({
          action: "publish",
          args: [target, at],
          state: { ...(await observe(directory)), report: { Some: report } },
        });
      }

      await attempt("Client", fault);
      await attempt("Client", "Commit");
      await attempt("Client", "NoFault");
      await attempt("Schema", fault);
      const replacement = join(directory, "replacement");
      await fs.writeFile(replacement, bytes);
      await fs.rename(replacement, join(directory, path));
      events.push({
        action: "replace",
        args: [path, bytes],
        state: { ...(await observe(directory)), report: null },
      });

      await attempt("Schema", "NoFault");
      await attempt("Client", "NoFault");
      await expect(checkTrace("publication", events)).resolves.toBeUndefined();
    }
  );
});
