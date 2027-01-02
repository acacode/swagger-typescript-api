import { describe, expect, it } from "vitest";

import { render, report } from "./report.ts";
import type { Surface } from "./surface.ts";

const method = { signature: "get(id: string)", serialization: "style=simple" };

const original: Surface = {
  types: new Map([["Id", "type Id = string"]]),
  operations: new Map([
    ["GET /pets", method],
    ["GET /owners", method],
    ["DELETE /old", method],
  ]),
};

const sample = {
  file: "spec/pets/schema.json",
  base: original,
  head: original,
  v13: original,
};

describe("API comparison", () => {
  it("separates route, type, signature and wire changes for each pair", () => {
    const head: Surface = {
      types: new Map([["Id", "type Id = number"]]),
      operations: new Map([
        ["GET /pets", { ...method, signature: "get(id: number)" }],
        ["GET /owners", { ...method, serialization: "style=matrix" }],
        ["POST /new", method],
      ]),
    };

    const { summary, failures } = report([{ ...sample, head }]);

    expect(failures).toStrictEqual([]);
    expect(summary).toContain(
      [
        "| base → head | 1 | 1 | 1 | 1 | 1 | 1 |",
        "| v13 → head | 1 | 1 | 1 | 1 | 1 | 1 |",
        "| v13 → base | 1 | 0 | 0 | 0 | 0 | 0 |",
      ].join("\n")
    );
    expect(summary).toContain(
      [
        "**added** `POST /new`",
        "**removed** `DELETE /old`",
        "**types** `Id`",
        "**signatures** `GET /pets`",
        "**serialization** `GET /owners`",
      ].join("<br>")
    );
    expect(render(head)).toContain(
      "// GET /owners\nget(id: string)\nstyle=matrix"
    );
  });

  it("excludes rejected inputs only from the affected comparisons", () => {
    const head = { code: "REF_DENIED", detail: "Outside the source policy." };

    const { summary, failures } = report([
      { ...sample, file: "spec/paths/schema.yaml", head },
    ]);

    expect(failures).toStrictEqual([]);
    expect(summary).toContain("REF_DENIED Outside the source policy.");
    expect(summary).toContain(
      [
        "| base → head | 0 | 0 | 0 | 0 | 0 | 0 |",
        "| v13 → head | 0 | 0 | 0 | 0 | 0 | 0 |",
        "| v13 → base | 1 | 0 | 0 | 0 | 0 | 0 |",
      ].join("\n")
    );
    expect(render(head)).toBe("ERROR REF_DENIED\nOutside the source policy.\n");
  });

  it("flags new errors, changed diagnostic codes and broken reference builds", () => {
    const denied = { code: "REF_DENIED", detail: "Bad | `value`\n</details>" };

    const rows = [
      { ...sample, head: denied },
      { ...sample, file: "spec/patch/schema.json", head: denied },
      { ...sample, file: "spec/paths/schema.yaml", v13: denied },
      { ...sample, base: { code: "EXCEPTION", detail: "Missing route" } },
    ];

    const { failures, summary } = report(rows);

    expect(failures).toStrictEqual(rows);
    expect(summary).toContain("Generation errors (4 unexpected)");
    expect(summary).not.toContain(denied.detail);
    expect(render(denied)).toContain(denied.detail);
  });
});
