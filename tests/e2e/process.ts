import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { text } from "node:stream/consumers";

export async function execute(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
) {
  const child = spawn(command, args, {
    ...options,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const [stdout, stderr] = await Promise.all([
    text(child.stdout),
    text(child.stderr),
    once(child, "close"),
  ]);

  const code = child.exitCode;

  if (code !== 0) {
    throw Object.assign(new Error(stderr || stdout), { code, stdout, stderr });
  }

  return { stdout, stderr };
}

const cli = resolve("src/cli.ts");

export async function runCli(cwd: string, ...args: string[]) {
  return await execute("bun", [cli, ...args], { cwd });
}

export async function runExample(cwd: string, source: string) {
  await writeFile(join(cwd, "package.json"), '{"type":"module"}');
  await writeFile(join(cwd, "demo.ts"), source);

  return await execute(process.execPath, ["demo.ts"], { cwd });
}
