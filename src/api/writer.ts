import { createHash } from "node:crypto";
import { constants } from "node:fs";
import type { BigIntStats } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import * as z from "zod";

import { entriesOf } from "../input/values.ts";
import { errorMessage } from "../ir.ts";
import type {
  GeneratedFile,
  Success,
  WriteOptions,
  WriteReport,
} from "./contracts.ts";
import { unknownOption, writeSchema } from "./options.ts";
import {
  checkFiles,
  checkPaths,
  generatedFiles,
  manifest,
  pathKey,
} from "./paths.ts";

export class WriteError extends Error {
  readonly report: WriteReport;
  constructor(cause: unknown, report: WriteReport) {
    super(errorMessage(cause), { cause });
    this.name = "WriteError";
    this.report = report;
  }
}

const hash = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");

const missing = z.object({ code: z.literal("ENOENT") });

const fileId = ({ dev, ino, mtimeNs }: BigIntStats) =>
  `${dev}:${ino}:${mtimeNs}`;

async function outputStat(file: string) {
  try {
    return await lstat(file, { bigint: true });
  } catch (error) {
    if (missing.safeParse(error).success) {
      return null;
    }

    throw error;
  }
}

// A volume can resolve aliases that Unicode case folding alone does not identify.
async function nativeConflict(base: string, part: string, alias?: string) {
  const target = await outputStat(join(base, part));

  if (!target) {
    return false;
  }

  if (alias === undefined) {
    return true;
  }

  const previous = await lstat(join(base, alias), { bigint: true });

  return previous.dev !== target.dev || previous.ino !== target.ino;
}

interface FileVersion {
  id: string;
  digest: string;
}

async function readOutput(file: string, expected?: FileVersion) {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );

  try {
    const info = await handle.stat({ bigint: true });
    const id = fileId(info);

    if (!info.isFile() || (expected && id !== expected.id)) {
      throw new Error(`Unsafe or changed output file ${file}`);
    }

    const content = await handle.readFile();
    const digest = hash(content);
    const entry = await lstat(file, { bigint: true });

    if (
      !entry.isFile() ||
      fileId(entry) !== id ||
      (expected && digest !== expected.digest)
    ) {
      throw new Error(`Unsafe or changed output file ${file}`);
    }

    return { id, content, digest };
  } finally {
    await handle.close();
  }
}

// Directory listings can be stale by the time earlier files are installed.
async function hasEntry(file: string, path: string, alias?: string) {
  const names = await readdir(dirname(file));
  const part = basename(file);

  if (names.includes(part)) {
    return true;
  }

  const key = pathKey(part);

  if (names.some((name) => name !== alias && pathKey(name) === key)) {
    throw new Error(`Case conflict at ${path}`);
  }

  return false;
}

type DirectoryIndex = Map<string, string[]>;

function outputInspector(directory: string) {
  const directories = new Map<string, DirectoryIndex>();
  const versions = new Map<string, FileVersion>();

  async function inspect(path: string, previous?: string) {
    let base = directory;
    const parts = path.split("/");

    for (const [index, part] of parts.entries()) {
      let entries = directories.get(base);

      if (!entries) {
        entries = Map.groupBy(await readdir(base), pathKey);
        directories.set(base, entries);
      }

      const names = entries.get(pathKey(part));

      if (names?.includes(part) !== true) {
        const alias =
          previous !== undefined && index === parts.length - 1
            ? basename(previous)
            : undefined;

        const conflict =
          names !== undefined && (names.length !== 1 || names[0] !== alias);

        if (conflict || (await nativeConflict(base, part, alias))) {
          throw new Error(`Case conflict at ${path}`);
        }

        return null;
      }

      base = join(base, part);

      if (index === parts.length - 1) {
        const file = await readOutput(base);
        versions.set(path, { id: file.id, digest: file.digest });

        return file;
      }

      const info = await lstat(base);

      if (!info.isDirectory()) {
        throw new Error(`Unsafe output path ${path}`);
      }
    }

    return null;
  }

  async function verify(path: string, original = path) {
    const expected = versions.get(original);
    let base = directory;

    for (const part of path.split("/").slice(0, -1)) {
      base = join(base, part);

      if (!expected && !(await hasEntry(base, path))) {
        await mkdir(base);
        continue;
      }

      const info = await outputStat(base);

      if (info?.isDirectory() !== true) {
        throw new Error(`Unsafe output path ${path}`);
      }
    }

    const file = join(directory, path);

    if (expected) {
      // Tools can restore the original timestamps after editing a file.
      await readOutput(file, expected);
    } else if ((await hasEntry(file, path)) || (await outputStat(file))) {
      throw new Error(`Output changed during publication: ${path}`);
    }
  }

  return { inspect, verify, versions };
}

type Inspect = ReturnType<typeof outputInspector>["inspect"];

const successfulGeneration = z.object({
  ok: z.literal(true),
  files: generatedFiles,
});

const digestSchema = z.string().regex(/^[\da-f]{64}$/u);
const candidates = z.record(z.string(), digestSchema);

const ownership = z.object({
  version: z.literal(1),
  files: entriesOf(digestSchema),
  pending: entriesOf(candidates).optional(),
});

const busy = z.object({ code: z.literal("EEXIST") });

function decodeManifest(bytes: Buffer) {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);

    return ownership.safeParse(JSON.parse(text));
  } catch (error) {
    throw new Error("Invalid ownership manifest", { cause: error });
  }
}

async function readManifest(inspect: Inspect) {
  const file = await inspect(manifest);

  if (!file) {
    return new Map<string, string>();
  }

  const parsed = decodeManifest(file.content);

  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    throw new Error(
      issue && issue.path.length > 1
        ? "Invalid manifest hash"
        : "Invalid ownership manifest"
    );
  }

  const owned = new Map(parsed.data.files);
  checkPaths(owned.keys());

  const { pending } = parsed.data;

  if (!pending) {
    return owned;
  }

  checkPaths(pending.values().map(([path]) => path));

  const previous = new Map(
    owned.keys().map((path) => [pathKey(path), path] as const)
  );

  for (const [path, hashes] of pending) {
    const alias = previous.get(pathKey(path));
    let actual = path;
    let existing = await inspect(path, alias);

    if (alias !== undefined) {
      owned.delete(alias);

      if (!existing && alias !== path) {
        actual = alias;
        existing = await inspect(alias);
      }
    }

    if (!existing) {
      continue;
    }

    const expected = hashes[existing.id];

    if (expected !== undefined) {
      owned.set(actual, expected);
    }
  }

  return owned;
}

async function prepare(
  inspect: Inspect,
  stage: string,
  files: readonly GeneratedFile[],
  clean: boolean
) {
  const owned = await readManifest(inspect);
  const original = new Map(owned);
  const pending = new Map<string, z.infer<typeof candidates>>();
  const stale = new Map<string, string>();
  const renames = new Map<string, string>();

  if (clean) {
    const incoming = new Set(files.values().map((file) => file.path));

    for (const [path, digest] of owned) {
      if (incoming.has(path)) {
        continue;
      }

      const existing = await inspect(path);

      if (existing && existing.digest === digest) {
        stale.set(pathKey(path), path);
        pending.set(path, { [existing.id]: digest });
      } else {
        original.delete(path);
      }

      owned.delete(path);
    }
  }

  for (const { path, content } of files) {
    const key = pathKey(path);
    const previous = stale.get(key);
    const existing = await inspect(path, previous);
    const hashes: z.infer<typeof candidates> = {};

    if (existing) {
      if (owned.get(path) !== existing.digest) {
        throw new Error(
          `Refusing to overwrite unowned or modified file ${path}`
        );
      }

      hashes[existing.id] = existing.digest;
    }

    const target = join(stage, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, { flag: "wx" });
    const next = hash(content);
    hashes[fileId(await lstat(target, { bigint: true }))] = next;

    if (previous !== undefined) {
      Object.assign(hashes, pending.get(previous));
      pending.delete(previous);
      renames.set(path, previous);
      stale.delete(key);
    }

    pending.set(path, hashes);
    owned.set(path, next);
  }

  checkPaths(owned.keys());

  return {
    stale: stale.values(),
    renames,
    original: Object.fromEntries(original),
    pending: Object.fromEntries(pending),
    next: Object.fromEntries(owned),
  };
}

async function acquire(directory: string) {
  const lock = join(directory, ".sta-lock");

  for (let attempt = 0; ; attempt += 1) {
    try {
      await mkdir(lock);

      return lock;
    } catch (error) {
      if (!busy.safeParse(error).success) {
        throw error;
      }

      if (attempt >= 400) {
        throw new Error(
          `Output directory is locked. If no writer is running, remove ${lock} and retry.`,
          { cause: error }
        );
      }

      await delay(25);
    }
  }
}

async function publish(
  directory: string,
  files: readonly GeneratedFile[],
  clean: boolean,
  report: { written: string[]; removed: string[] }
) {
  const stage = await mkdtemp(join(directory, ".sta-stage-"));
  const { inspect, verify, versions } = outputInspector(directory);

  const commit = async (
    snapshot: Record<string, string>,
    pending?: Record<string, z.infer<typeof candidates>>
  ) => {
    const data = { version: 1, files: snapshot, pending };
    const target = join(stage, manifest);
    const content = `${JSON.stringify(data, null, 2)}\n`;
    await writeFile(target, content, {
      flag: "wx",
    });
    const id = fileId(await lstat(target, { bigint: true }));
    await verify(manifest);
    await rename(target, join(directory, manifest));
    versions.set(manifest, { id, digest: hash(content) });
  };

  try {
    const { stale, renames, original, pending, next } = await prepare(
      inspect,
      stage,
      files,
      clean
    );

    await commit(original, pending);

    for (const { path } of files) {
      const dest = join(directory, path);
      const previous = renames.get(path);

      if (previous !== undefined) {
        // Replacing a file on a case-insensitive volume can retain its old spelling.
        await verify(previous);

        const alias = basename(previous);

        if (
          (await hasEntry(dest, path, alias)) ||
          (await nativeConflict(dirname(dest), basename(dest), alias))
        ) {
          throw new Error(`Case conflict at ${path}`);
        }

        await rename(join(directory, previous), dest);
        report.removed.push(previous);
      }

      await verify(path, previous);
      await rename(join(stage, path), dest);
      report.written.push(path);
    }

    for (const path of stale) {
      await verify(path);
      await unlink(join(directory, path));
      report.removed.push(path);
    }

    await commit(next);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function write(
  result: Success,
  options: WriteOptions
): Promise<WriteReport> {
  const written: string[] = [];
  const removed: string[] = [];
  const report = { written, removed };

  try {
    const settings = writeSchema.safeParse(options);

    if (!settings.success) {
      const [issue] = settings.error.issues;
      throw new Error(
        issue?.code === "unrecognized_keys"
          ? unknownOption("output", String(issue.keys[0]))
          : "Expected successful generation and a destination directory"
      );
    }

    const parsed = successfulGeneration.safeParse(result);

    if (!parsed.success) {
      throw new Error("Expected a successful generation");
    }

    const { files } = parsed.data;
    checkFiles(files);
    const dest = resolve(settings.data.directory);
    await mkdir(dest, { recursive: true });

    const info = await lstat(dest);

    if (info.isSymbolicLink()) {
      throw new Error("Refusing to write through a directory symlink");
    }

    const directory = await realpath(dest);
    const lock = await acquire(directory);

    try {
      await publish(directory, files, settings.data.clean, report);
    } finally {
      await rmdir(lock);
    }

    return report;
  } catch (error) {
    throw new WriteError(error, report);
  }
}
