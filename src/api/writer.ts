import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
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
import type {
  GeneratedFile,
  Success,
  WriteOptions,
  WriteReport,
} from "./contracts.ts";
import { unknownOption, writeSchema } from "./options.ts";
import { checkPaths, generatedFiles, manifest, pathKey } from "./paths.ts";

export class WriteError extends Error {
  readonly report: WriteReport;
  constructor(cause: unknown, report: WriteReport) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "WriteError";
    this.report = report;
  }
}

const hash = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");

const missing = z.object({ code: z.literal("ENOENT") });

// A volume can resolve aliases that Unicode case folding alone does not identify.
async function nativeConflict(base: string, part: string, alias?: string) {
  let target;

  try {
    target = await lstat(join(base, part), { bigint: true });
  } catch (error) {
    if (missing.safeParse(error).success) {
      return false;
    }

    throw error;
  }

  if (alias === undefined) {
    return true;
  }

  const previous = await lstat(join(base, alias), { bigint: true });

  return previous.dev !== target.dev || previous.ino !== target.ino;
}

async function inspect(directory: string, path: string, previous?: string) {
  let base = directory;
  const parts = path.split("/");

  for (const [index, part] of parts.entries()) {
    const entries = await readdir(base);

    if (!entries.includes(part)) {
      const alias =
        previous !== undefined && index === parts.length - 1
          ? basename(previous)
          : undefined;

      if (
        entries.some(
          (name) => name !== alias && pathKey(name) === pathKey(part)
        ) ||
        (await nativeConflict(base, part, alias))
      ) {
        throw new Error(`Case conflict at ${path}`);
      }

      return null;
    }

    base = join(base, part);
    const info = await lstat(base);

    if (index === parts.length - 1 ? !info.isFile() : !info.isDirectory()) {
      throw new Error(`Unsafe output path ${path}`);
    }
  }

  return await readFile(base);
}

const successfulGeneration = z.object({
  ok: z.literal(true),
  files: generatedFiles,
});

const ownership = z.object({
  version: z.literal(1),
  files: entriesOf(z.string().regex(/^[\da-f]{64}$/u)),
});

const busy = z.object({ code: z.literal("EEXIST") });

async function readManifest(directory: string) {
  const content = await inspect(directory, manifest);

  if (!content) {
    return new Map<string, string>();
  }

  const parsed = ownership.safeParse(JSON.parse(content.toString()));

  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    throw new Error(
      issue && issue.path.length > 1
        ? "Invalid manifest hash"
        : "Invalid ownership manifest"
    );
  }

  const owned = new Map(parsed.data.files);
  checkPaths([...owned.keys()].map((path) => ({ path, content: "" })));

  return owned;
}

async function plan(
  directory: string,
  files: readonly GeneratedFile[],
  clean: boolean
) {
  const owned = await readManifest(directory);
  const incoming = new Set(files.map((file) => file.path));
  const stale = new Map<string, string>();
  const renames = new Map<string, string>();

  if (clean) {
    for (const [path, digest] of owned) {
      if (incoming.has(path)) {
        continue;
      }

      const existing = await inspect(directory, path);

      if (existing && hash(existing) === digest) {
        stale.set(pathKey(path), path);
      }

      owned.delete(path);
    }
  }

  for (const { path, content } of files) {
    const key = pathKey(path);
    const previous = stale.get(key);
    const existing = await inspect(directory, path, previous);

    if (existing && owned.get(path) !== hash(existing)) {
      throw new Error(`Refusing to overwrite unowned or modified file ${path}`);
    }

    if (previous !== undefined) {
      renames.set(path, previous);
      stale.delete(key);
    }

    owned.set(path, hash(content));
  }

  checkPaths([...owned.keys()].map((path) => ({ path, content: "" })));

  return {
    stale: stale.values(),
    renames,
    content: `${JSON.stringify({ version: 1, files: Object.fromEntries(owned) }, null, 2)}\n`,
  };
}

async function acquire(directory: string) {
  const lock = join(directory, ".sta-lock");

  for (let attempt = 0; ; attempt += 1) {
    try {
      await mkdir(lock);

      return lock;
    } catch (error) {
      if (attempt >= 400 || !busy.safeParse(error).success) {
        throw error;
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
  const { stale, renames, content } = await plan(directory, files, clean);
  const stage = await mkdtemp(join(directory, ".sta-stage-"));

  try {
    for (const file of [...files, { path: manifest, content }]) {
      const target = join(stage, file.path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, file.content, { flag: "wx" });
    }

    for (const { path } of files) {
      const dest = join(directory, path);
      await mkdir(dirname(dest), { recursive: true });
      const previous = renames.get(path);

      if (previous !== undefined) {
        // Replacing a file on a case-insensitive volume can retain its old spelling.
        await rename(join(directory, previous), dest);
        report.removed.push(previous);
      }

      await rename(join(stage, path), dest);
      report.written.push(path);
    }

    for (const path of stale) {
      await unlink(join(directory, path));
      report.removed.push(path);
    }

    await rename(join(stage, manifest), join(directory, manifest));
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function writeFiles(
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
          ? unknownOption("write", String(issue.keys[0]))
          : "Expected successful generation and a destination directory"
      );
    }

    const parsed = successfulGeneration.safeParse(result);

    if (!parsed.success) {
      throw new Error("Expected a successful generation");
    }

    const { files } = parsed.data;
    checkPaths(files);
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
