import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

import * as z from "zod";

import * as Writer from "../../src/api/writer.ts";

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

const faults = ["NoFault", "Prepare", "Install", "Prune", "Commit"] as const;

type Fault = (typeof faults)[number];

export const init = { action: "init", args: [] } as const;

export const publish = (path: Path, fault: Fault) =>
  ({
    action: "publish",
    args: [path, fault],
  }) as const;

export const replace = (path: Path, bytes: z.infer<typeof contents>) =>
  ({
    action: "replace",
    args: [path, bytes],
  }) as const;

export type Operation = ReturnType<typeof publish | typeof replace>;

export const operations = paths.options.flatMap((path) => [
  ...faults.map((fault) => publish(path, fault)),
  ...contents.options.map((bytes) => replace(path, bytes)),
]);

async function observe(directory: string) {
  const entries = await fs.readdir(directory);

  const record = ownership.parse(
    JSON.parse(await fs.readFile(join(directory, manifest), "utf-8"))
  );

  const files = [];

  for (const path of paths.options) {
    const manifestDigest = record.files[path] ?? "Absent";

    if (!entries.includes(path)) {
      files.push([
        path,
        { bytes: "Absent", manifestDigest, pendingDigest: "Absent" },
      ]);
      continue;
    }

    const file = join(directory, path);
    const bytes = contents.parse(await fs.readFile(file, "utf-8"));
    const { dev, ino, mtimeNs } = await fs.lstat(file, { bigint: true });

    const pendingDigest =
      record.pending?.[path]?.[`${dev}:${ino}:${mtimeNs}`] ?? "Absent";

    files.push([path, { bytes, manifestDigest, pendingDigest }]);
  }

  return { files, pending: record.pending !== undefined };
}

async function write(directory: string, target: Path, fault: Fault) {
  const { rename, unlink } = fs;
  const interruption = new Error(`Interrupted at ${fault}`);
  let prepared = false;
  fs.rename = async (from, to) => {
    if (to === join(directory, manifest)) {
      if (fault === (prepared ? "Commit" : "Prepare")) {
        throw interruption;
      }

      prepared = true;
    } else if (fault === "Install" && to === join(directory, target)) {
      throw interruption;
    }

    await rename(from, to);
  };

  fs.unlink = async (file) => {
    if (
      fault === "Prune" &&
      paths.options.some((path) => file === join(directory, path))
    ) {
      throw interruption;
    }

    await unlink(file);
  };

  syncBuiltinESMExports();

  try {
    const report = await Writer.write(
      { ok: true, diagnostics: [], files: [{ path: target, content: "New" }] },
      { directory, clean: true }
    );

    return { outcome: "Published", ...report };
  } catch (error) {
    if (!(error instanceof Writer.WriteError)) {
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
    fs.rename = rename;
    fs.unlink = unlink;
    syncBuiltinESMExports();
  }
}

export async function run(directory: string, step: Operation | typeof init) {
  if (step.action === "replace") {
    const [path, bytes] = step.args;
    const replacement = join(directory, "replacement");
    await fs.writeFile(replacement, bytes);
    await fs.rename(replacement, join(directory, path));

    return { ...(await observe(directory)), report: "None" as const };
  }

  if (step.action === "init") {
    const files = paths.options.map((path) => ({ path, content: "Old" }));

    const initial = await Writer.write(
      { ok: true, diagnostics: [], files },
      { directory, clean: true }
    );

    return {
      ...(await observe(directory)),
      report: { Some: { outcome: "Published", ...initial } },
    };
  }

  const report = await write(directory, ...step.args);

  return { ...(await observe(directory)), report: { Some: report } };
}

export async function history(directory: string, steps: Operation[]) {
  const events = [];

  for (const step of [init, ...steps]) {
    events.push({ ...step, state: await run(directory, step) });
  }

  return events;
}
