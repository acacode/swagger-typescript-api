import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { runCommand, runMain } from "citty";
import { assert, expect, test, vi } from "vitest";

vi.mock(import("citty"), async (importOriginal) => ({
  ...(await importOriginal()),
  runMain: vi.fn(),
}));

test("generate uses the configured schema when --path is omitted", async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "sta-config-"));
  const originalCwd = process.cwd();
  try {
    const input = path.resolve(
      import.meta.dirname,
      "spec/moduleNameIndex/schema.json",
    );
    const config = path.join(cwd, "swagger-typescript-api.config.json");
    await fs.writeFile(config, JSON.stringify({ input }));
    await import("../index.js");
    const command = vi.mocked(runMain).mock.calls[0]?.[0];
    assert.isDefined(command);
    process.chdir(cwd);
    await runCommand(command, { rawArgs: ["generate"] });
    const client = await fs.readFile(path.join(cwd, "Api.ts"), "utf8");
    expect(client).toContain("export class Api");
  } finally {
    process.chdir(originalCwd);
    await fs.rm(cwd, { recursive: true, force: true });
  }
});
