import { describe, expect, it } from "vitest";

import type { OperationView } from "../../src/index.ts";
import { generateApi } from "../../src/index.ts";
import { contents, doc, pets } from "../support.ts";

const openapi = "3.2.1";

describe("OpenAPI 3.2 tag metadata", () => {
  it("exposes a shared immutable tag hierarchy and the selected server to plugins", async () => {
    const tags = [
      {
        name: "jobs",
        parent: "platform",
        kind: "audience",
        summary: "For integrators",
        description: "Tools",
      },
      { name: "platform", kind: "nav" },
      { name: "__proto__", parent: "jobs", kind: "custom" },
    ];

    const operation = { tags: ["jobs", "undeclared"] };
    const servers = [{ name: "primary", url: "https://example.test" }];

    const paths = {
      "/items": {
        get: operation,
        post: {
          ...operation,
          servers: [{ name: "write", url: "https://write.example.test" }],
        },
      },
    };

    const views: OperationView[] = [];

    const result = await pets({
      source: doc({ openapi, tags, paths, servers }),
      plugins: [
        {
          apiVersion: 1,
          name: "audience",
          transformOperation(op) {
            views.push(op);

            return op;
          },
          emitExtra({ operations }) {
            views.push(...operations);

            return [];
          },
        },
      ],
    });

    const definitions = views[0]?.tagDefinitions;
    expect(views.map((op) => op.serverName)).toStrictEqual([
      "primary",
      "write",
      "primary",
      "write",
    ]);
    expect(
      views.every(
        (op) =>
          op.tagDefinitions === definitions &&
          Object.isFrozen(op.tagDefinitions)
      )
    ).toBeTruthy();
    expect(definitions).toStrictEqual(
      Object.fromEntries(tags.map((tag) => [tag.name, tag]))
    );
    expect(Object.isFrozen(definitions?.["jobs"])).toBeTruthy();
    expect(contents(result, "jobs.ts")).toContain("https://write.example.test");
  });

  it.each([
    { tags: [{ name: "a", parent: "b" }], pointer: "/tags/0/parent" },
    { tags: [{ name: "a", parent: "a" }], pointer: "/tags/0/parent" },
    {
      tags: [
        { name: "a", parent: "b" },
        { name: "b", parent: "c" },
        { name: "c", parent: "a" },
      ],
      pointer: "/tags/2/parent",
    },
    { tags: [{ name: "a" }, { name: "a" }], pointer: "/tags/1/name" },
    { tags: [{ name: "a", kind: 42 }], pointer: "/tags/0/kind" },
  ])("rejects malformed hierarchies at $pointer", async ({ tags, pointer }) => {
    await expect(
      generateApi({ source: doc({ openapi, tags }) })
    ).resolves.toMatchObject({
      ok: false,
      diagnostics: [{ code: "INPUT_TAG", source: { pointer } }],
    });
  });

  it("walks long chains iteratively and allows shared parents", async () => {
    const tags = Array.from({ length: 8000 }, (_, i) => ({
      name: String(i),
      parent: String(i + 1),
    }));

    const root = { name: "8000" };

    const source = doc({
      openapi,
      tags: [...tags, root, { name: "other", parent: "1000" }],
    });

    await expect(generateApi({ source })).resolves.toMatchObject({ ok: true });
  });

  it("ignores 3.2 tag and server fields in older descriptions", async () => {
    const tags = [{ name: "jobs", parent: "missing" }];
    const servers = [{ name: "primary", url: "https://example.test" }];

    const source = doc({
      openapi: "3.1.1",
      tags,
      servers,
      paths: { "/jobs": { get: { tags: ["jobs"] } } },
    });

    const views: OperationView[] = [];
    await pets({
      source,
      plugins: [
        {
          apiVersion: 1,
          name: "old",
          transformOperation(op) {
            views.push(op);

            return op;
          },
        },
      ],
    });
    expect(views[0]?.serverName).toBeUndefined();
    expect(views[0]?.tagDefinitions).toStrictEqual({});
  });
});
