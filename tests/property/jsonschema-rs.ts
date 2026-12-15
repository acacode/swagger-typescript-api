import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";

import { afterAll } from "vitest";
import * as z from "zod";

import type { JsonValue } from "../../src/ir.ts";

export const useJsonSchemaRs = process.env["STA_JSONSCHEMA_RS"] === "1";

async function start() {
  const uv = process.platform === "win32" ? "uv.exe" : "uv";

  const child = spawn(
    uv,
    [
      "run",
      "--quiet",
      "--no-project",
      "--with",
      "jsonschema-rs==0.66.1",
      "python",
      "verification/schema/validate.py",
    ],
    { stdio: ["pipe", "pipe", "inherit"] }
  );

  await once(child, "spawn");
  const lines = createInterface({ input: child.stdout });

  return {
    child,
    replies: lines[Symbol.asyncIterator](),
    closed: once(child, "close"),
  };
}

// One interpreter also handles shrunk examples from the same property.
let session: ReturnType<typeof start> | undefined;

afterAll(async () => {
  if (session) {
    const { child, closed } = await session;
    child.stdin.end();
    await closed;

    if (child.exitCode !== 0) {
      throw new Error(
        `jsonschema-rs exited with ${child.exitCode ?? child.signalCode}`
      );
    }
  }
});

export async function validateBatch(
  schema: JsonValue,
  instances: readonly JsonValue[],
  draft: "4" | "2020-12" = "2020-12"
): Promise<boolean[]> {
  session ??= start();

  const { child, replies } = await session;
  child.stdin.write(`${JSON.stringify({ draft, schema, instances })}\n`);

  const reply = await replies.next();

  if (reply.done === true) {
    throw new Error("jsonschema-rs closed before returning the results");
  }

  return z
    .array(z.boolean())
    .length(instances.length)
    .parse(JSON.parse(reply.value));
}
