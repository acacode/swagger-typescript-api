import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type * as Sta from "../../src/index.ts";
import type { JsonValue } from "../../src/ir.ts";
import { compileExample, writeClient } from "../consumer.ts";
import { annotate } from "../diagnostics.ts";
import type { Rejection } from "../diagnostics.ts";
import { pets } from "../support.ts";

// Different declarations can produce identical files. Share a checked module
// within a trace only when both the output and the consumer are identical.
export function checkedModules() {
  const entries = new Map<string, string>();

  return async (result: Sta.Success, example: string) => {
    const key = JSON.stringify([result.files, example]);
    const existing = entries.get(key);

    if (existing !== undefined) {
      return existing;
    }

    const directory = await writeClient(result);
    await compileExample(directory, example);
    const entry = pathToFileURL(join(directory, "index.ts")).href;
    entries.set(key, entry);

    return entry;
  };
}

// Compile against the very files imported by the trace driver. Its deliberately
// broad mock types must never be visible to the TypeScript consumer.
export async function modelClient(source: Sta.Source) {
  const directory = await writeClient(await pets({ source }));
  const url = pathToFileURL(join(directory, "index.ts")).href;

  async function check(example: string) {
    if (!example.trim()) {
      throw new Error("Missing client checks");
    }

    await compileExample(
      directory,
      `
      const client = api.createClient();
      type Body<M extends (...args: never[]) => unknown> =
        Parameters<M>[0] extends {body: infer T} ? T : never;
      type Data<R> = R extends {body: infer B}
        ? B extends {kind: "decoded"; data: infer T} ? T : never
        : never;
      type Reply<M extends (...args: never[]) => unknown> = Data<Awaited<ReturnType<M>>>;
      ${example}
    `
    );
  }

  return { url, check };
}

export function call(
  method: string,
  input: string,
  ...rejections: (Rejection | undefined)[]
) {
  let argument = input;

  for (const rejection of rejections) {
    if (rejection) {
      argument = annotate(argument, rejection);
    }
  }

  return `client.${method}(${argument});`;
}

// JSON.stringify would silently turn File samples into empty object literals.
export type PartValue = JsonValue | Blob | (JsonValue | Blob)[];

export function partLiteral(value: PartValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(partLiteral).join(", ")}]`;
  }

  return value instanceof Blob ? "new Blob()" : JSON.stringify(value);
}

export function formCall(
  index: number,
  fields: Record<string, PartValue>,
  rejection?: Rejection
) {
  const entries = Object.entries(fields).map(
    ([key, value]) => `[${JSON.stringify(key)}]: ${partLiteral(value)}`
  );

  return call(`wire.op${index}`, `{body: {${entries.join(", ")}}}`, rejection);
}
