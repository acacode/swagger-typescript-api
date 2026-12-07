import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";

test("generate uses the configured schema when --path is omitted", async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "sta-config-"));
  try {
    const input = path.resolve(
      import.meta.dirname,
      "spec/moduleNameIndex/schema.json",
    );
    const cli = path.resolve(import.meta.dirname, "../dist/cli.mjs");
    await fs.writeFile(
      path.join(cwd, "swagger-typescript-api.config.json"),
      JSON.stringify({ input }),
    );
    await promisify(execFile)(
      process.execPath,
      [cli, "generate", "--output", "out"],
      { cwd },
    );
    const client = await fs.readFile(path.join(cwd, "out", "Api.ts"), "utf8");
    expect(client).toContain("export class Api");
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});
