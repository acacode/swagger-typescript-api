import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { onTestFinished } from "vitest";

export async function temporaryDirectory() {
  const directory = await mkdtemp(join(tmpdir(), "sta-test-"));
  onTestFinished(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  return await realpath(directory);
}

export async function temporaryClientDirectory() {
  const directory = await temporaryDirectory();
  const modules = join(directory, "node_modules");
  await mkdir(modules);
  await symlink(resolve("node_modules/zod"), join(modules, "zod"), "junction");
  await symlink(
    resolve("node_modules/yaml"),
    join(modules, "yaml"),
    "junction"
  );
  await symlink(
    resolve("node_modules/@remix-run"),
    join(modules, "@remix-run"),
    "junction"
  );

  return directory;
}

export async function temporaryConfigDirectory() {
  const directory = await temporaryClientDirectory();
  // The source CLI and its config must use the same entry point before the first build.
  await symlink(
    resolve("src"),
    join(directory, "node_modules/swagger-typescript-api"),
    "junction"
  );

  return directory;
}
