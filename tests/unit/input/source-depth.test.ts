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
    const uri = "https://example.test/dir/openapi.json";
    await expect(
      read({
        source: {
          kind: "document",
          baseUri: `${uri}?version=2#root`,
          value: { ...data, "x-a/b~": nested(shared, 212) },
        },
      })
    ).rejects.toMatchObject({
      code: "INPUT_DEPTH",
      source: {
        uri,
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

  it("counts numeric leaves in shared arrays at the expansion limit", async () => {
    const row = Array.from({ length: 999 }, (_, index) => index);
    const repeats = 1_000_000 / (row.length + 1);
    const rows = Array.from({ length: 1 + repeats }, () => row);
    const source = document({ openapi: "3.1.0", "x-rows": rows });
    await expect(read(source)).resolves.toMatchObject({ diagnostics: [] });

    rows.push(row);
    await expect(read(source)).rejects.toMatchObject({
      code: "INPUT_EXPANSION",
      source: { uri: "memory:/openapi", pointer: "/x-rows/1001" },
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
