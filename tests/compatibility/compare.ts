import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  appendFile,
  mkdir,
  mkdtemp,
  open,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { withCompiler } from "../../src/typescript.ts";
import { regressionDocuments } from "../corpus.ts";
import { fixtureFetch, generator } from "./generate.ts";
import { render, report } from "./report.ts";
import type { Sample } from "./report.ts";
import type { Result } from "./surface.ts";

async function run(
  build: Awaited<ReturnType<typeof generator>>,
  file: string
): Promise<Result> {
  try {
    return await build(resolve("tests", file));
  } catch (error) {
    return { code: "EXCEPTION", detail: String(error) };
  }
}

async function writeSurface(directory: string, file: string, result: Result) {
  const target = join(directory, `${file}.txt`);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, render(result));
}

async function writeDiff(
  work: string,
  output: string,
  from: string,
  to: string
) {
  await using diff = await open(join(output, `${from}-to-${to}.diff`), "w");

  const result = spawnSync(
    "/usr/bin/git",
    [
      "diff",
      "--no-index",
      "--no-color",
      "--no-ext-diff",
      "--no-renames",
      "--",
      from,
      to,
    ],
    {
      cwd: work,
      stdio: ["ignore", diff.fd, "inherit"],
    }
  );

  // git diff --no-index returns 1 for an ordinary difference.
  if (result.status !== 0 && result.status !== 1) {
    throw result.error ?? new Error("Failed to compare generated APIs");
  }
}

async function compare(
  base: string,
  v13: string,
  output: string,
  work: string
) {
  const files = regressionDocuments.filter((file) =>
    [base, v13].every((root) => existsSync(resolve(root, "tests", file)))
  );

  if (!files.length) {
    throw new Error("No common specifications");
  }

  const baseline = await generator(base, join(work, "base-output"));
  const candidate = await generator(".", join(work, "head-output"));
  const released = await generator(v13, join(work, "v13-output"));

  const samples: Sample[] = [];
  globalThis.fetch = fixtureFetch();

  for (const file of files) {
    const sample = {
      file,
      base: await run(baseline, file),
      head: await run(candidate, file),
      v13: await run(released, file),
    };

    for (const key of ["base", "head", "v13"] as const) {
      await writeSurface(join(work, key), file, sample[key]);
    }

    samples.push(sample);
  }

  const { summary, failures } = report(samples);
  await mkdir(output, { recursive: true });
  await writeFile(join(output, "summary.md"), summary);
  const github = process.env["GITHUB_STEP_SUMMARY"];

  if (github !== undefined && github !== "") {
    await appendFile(github, summary);
  }

  await writeDiff(work, output, "base", "head");
  await writeDiff(work, output, "v13", "head");
  await writeDiff(work, output, "v13", "base");

  if (failures.length) {
    throw new Error(
      `Unexpected generation errors affected ${failures.length} of ${samples.length} specifications. See the API comparison artifact.`
    );
  }
}

const [basePath = "", releasePath = "", artifactPath = ""] =
  process.argv.slice(2);

if (!basePath || !releasePath || !artifactPath) {
  throw new Error(
    "Expected paths to the built PR base, v13.15.0 and artifact directory"
  );
}

const work = await mkdtemp(join(tmpdir(), "sta-comparison-"));

try {
  await withCompiler(async () => {
    await compare(basePath, releasePath, artifactPath, work);
  });
} finally {
  await rm(work, { recursive: true, force: true });
}
