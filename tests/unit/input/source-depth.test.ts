import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import type { JsonValue } from "../../../src/ir.ts";
import { temporaryDirectory } from "../../temporary.ts";
import { document, read } from "./helpers.ts";

function nested(value: JsonValue, depth: number) {
  let current = value;

  for (let level = 0; level < depth; level += 1) {
    current = [current];
  }

  return current;
}

describe("source resource limits", () => {
  it("checks depth even on the second path to a shared object", async () => {
    const shared = nested({}, 300);
    const data = { openapi: "3.1.0", "x-first": shared };
    await expect(
      read(document({ ...data, "x-second": nested(shared, 211) }))
    ).resolves.toMatchObject({ diagnostics: [] });
    await expect(
      read(document({ ...data, "x-a/b~": nested(shared, 212) }))
    ).rejects.toMatchObject({
      code: "INPUT_DEPTH",
      source: {
        uri: "memory:/openapi",
        pointer: `/x-a~1b~0${"/0".repeat(212)}`,
      },
    });
  });

  it("rejects excessive nesting before host recursion in memory and on disk", async () => {
    const value = nested({}, 20_000);
    const pointer = `/x-data${"/0".repeat(512)}`;
    await expect(
      read(document({ openapi: "3.1.0", "x-data": value }))
    ).rejects.toMatchObject({
      code: "INPUT_DEPTH",
      source: { uri: "memory:/openapi", pointer },
    });
    const path = join(await temporaryDirectory(), "deep.json");
    await writeFile(
      path,
      `{"openapi":"3.1.0","x-data":${"[".repeat(20_000)}{}${"]".repeat(20_000)}}`
    );
    await expect(
      read({ source: { kind: "file", path } })
    ).rejects.toMatchObject({
      code: "INPUT_DEPTH",
      source: { uri: pathToFileURL(path).href, pointer },
    });
  });

  it("bounds repeated expansion separately from circular inputs", async () => {
    let shared: JsonValue = { type: "string" };

    for (let i = 0; i < 21; i += 1) {
      shared = { anyOf: [shared, shared] };
    }

    await expect(
      read(
        document({
          openapi: "3.1.0",
          components: { schemas: { Tree: shared } },
        })
      )
    ).rejects.toMatchObject({
      code: "INPUT_EXPANSION",
      source: {
        uri: "memory:/openapi",
        pointer: "/components/schemas/Tree/anyOf/0/anyOf/0/anyOf/0/anyOf/1",
      },
    });
  });
});
