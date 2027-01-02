import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import * as Sta from "../../../src/index.ts";
import type { Raw } from "../../../src/ir.ts";
import openapi32 from "../../../vendor/openapi/3.2.json" with { type: "json" };
import { temporaryDirectory } from "../../temporary.ts";
import { document, read } from "./helpers.ts";

const openapi = "3.2.1";
const owner = "/components/schemas/Record";
const uri = "memory:/openapi";
const resource = (index: number) => `https://example.test/r${index}`;

const reference = ($ref: string) => ({
  components: { schemas: { Record: { $ref } } },
});

describe("reference path bounds", () => {
  it.each(["3.0.4", "3.1.2", openapi])(
    "bounds oversized reference fragments in %s",
    async (version) => {
      for (const fragment of [
        "/x".repeat(180_000),
        "%2Fx".repeat(180_000),
        "x/".repeat(180_000),
      ]) {
        const source = document({
          openapi: version,
          ...reference(`#${fragment}`),
        });

        await expect(Sta.generate(source)).resolves.toMatchObject({
          ok: false,
          diagnostics: [
            { code: "REF_POINTER", source: { uri, pointer: `${owner}/$ref` } },
          ],
        });
      }
    }
  );

  it("counts decoded separators on mapping and dynamic references", async () => {
    const ref = `#${"%2f".repeat(513)}`;

    for (const [schema, suffix] of [
      [
        { discriminator: { propertyName: "kind", mapping: { other: ref } } },
        "discriminator/mapping/other",
      ],
      [{ $dynamicRef: ref }, "$dynamicRef"],
    ] as const) {
      await expect(
        read(document({ openapi, components: { schemas: { Record: schema } } }))
      ).rejects.toMatchObject({
        code: "REF_POINTER",
        source: { uri, pointer: `${owner}/${suffix}` },
      });
    }
  });

  it("reports the original source of oversized external references", async () => {
    const root = await temporaryDirectory();
    const entry = join(root, "api.json");
    const external = join(root, "external.json");
    await writeFile(
      entry,
      JSON.stringify({ openapi, ...reference("./external.json") })
    );
    await writeFile(
      external,
      JSON.stringify({ $ref: `./api.json#${"/x".repeat(180_000)}` })
    );
    await expect(
      read({ source: { kind: "file", path: entry } })
    ).rejects.toMatchObject({
      code: "REF_POINTER",
      source: { uri: pathToFileURL(external).href, pointer: "/$ref" },
    });
  });

  it("allows 512 decoded components, including array indices and empty and escaped keys", async () => {
    let value: Raw = { "a/b": { "": [{ type: "integer" }] } };

    for (let i = 0; i < 508; i += 1) {
      value = { x: value };
    }

    const ref = `#/x-tree${"/x".repeat(508)}%2Fa~1b//0`;

    const { graph } = await read(
      document({ openapi, "x-tree": value, ...reference(ref) })
    );

    const origin = graph.child(graph.root, "components", "schemas", "Record");
    expect(graph.resolve(origin, ref).value).toStrictEqual({ type: "integer" });
  });

  it("requires canonical decimal indices only when a pointer traverses an array", async () => {
    const items = Array.from({ length: 11 }, (_, index) => ({ const: index }));
    const target = { const: "named" };
    const source = { openapi, "x-items": items, "x-names": { "01": target } };

    for (const [ref, expected] of [
      ["#/x-items/10", { const: 10 }],
      ["#/x-names/01", target],
    ] as const) {
      const { graph } = await read(document({ ...source, ...reference(ref) }));
      expect(graph.resolve(graph.root, ref).value).toStrictEqual(expected);
    }

    for (const index of ["01", "-0", "1.0", "1e0"]) {
      const ref = `#/x-items/${index}`;
      await expect(
        read(document({ ...source, ...reference(ref) }))
      ).rejects.toMatchObject({
        code: "REF_NOT_FOUND",
        source: { uri, pointer: `${owner}/$ref` },
      });
    }
  });

  it.each(["api#", "api#name", "#"])(
    "rejects an OpenAPI document fragment %s",
    async ($self) => {
      expect(
        new RegExp(openapi32.properties.$self.pattern, "u").test($self)
      ).toBeFalsy();
      await expect(read(document({ openapi, $self }))).rejects.toMatchObject({
        code: "REF_INVALID",
        source: { uri, pointer: "/$self" },
      });
    }
  );

  it("distinguishes encoded hashes, local references and empty schema identifier fragments", async () => {
    const $self = "https://example.test/api%23name";
    const ref = "#/components/schemas/Value";

    const schemas = {
      Value: { $id: "value#", type: "string" },
      Local: { $ref: ref },
      Named: { $ref: $self + ref },
      ById: { $ref: "value#" },
    };

    const { graph } = await read(
      document({ openapi, $self, components: { schemas } })
    );

    for (const [key, target] of [
      ["Local", ref],
      ["Named", $self + ref],
      ["ById", "value#"],
    ] as const) {
      const entry = graph.child(graph.root, "components", "schemas", key);
      expect(graph.resolve(entry, target).location.pointer).toBe(
        "/components/schemas/Value"
      );
    }
  });

  it("indexes repeated positions in each resource and visits children before siblings", async () => {
    const shared = { $anchor: "item", type: "integer" };

    const first = {
      $id: "https://example.test/first",
      $defs: { inner: shared },
      $ref: "#item",
    };

    const second = {
      $id: "https://example.test/second",
      $defs: { inner: shared },
      $ref: "#item",
    };

    const schemas = { First: first, Second: second };

    const { graph } = await read(
      document({ openapi, components: { schemas } })
    );

    for (const key of ["First", "Second"]) {
      const entry = graph.child(graph.root, "components", "schemas", key);
      expect(graph.resolve(entry, "#item").location.pointer).toBe(
        `/components/schemas/${key}/$defs/inner`
      );
    }

    const duplicate = { First: { $defs: { inner: shared } }, Second: shared };
    await expect(
      read(document({ openapi, components: { schemas: duplicate } }))
    ).rejects.toMatchObject({
      code: "REF_AMBIGUOUS",
      source: { uri, pointer: "/components/schemas/Second/$anchor" },
    });
  });

  it("uses indexed dynamic anchors when reading many sibling schemas", async () => {
    let reads = 0;
    const schemas: Raw = {};

    function anchored(index: number) {
      return Object.defineProperty({ type: "string" }, "$dynamicAnchor", {
        enumerable: true,
        get() {
          reads += 1;

          return `name${index}`;
        },
      });
    }

    for (let index = 0; index < 128; index += 1) {
      schemas[`A${index}`] = anchored(index);
    }

    schemas["Alias"] = { $dynamicRef: "#name0" };

    const { graph } = await read(
      document({ openapi, components: { schemas } })
    );

    const registered = reads;

    for (const key of Object.keys(schemas)) {
      graph.child(graph.root, "components", "schemas", key);
    }

    expect(reads).toBe(registered);
  });

  it("bounds distinct dynamic scopes at the traversed resource", async () => {
    const schemas: Raw = {};

    for (let index = 0; index < 1500; index += 1) {
      const name = `anchor${index}`;
      schemas[`A${index}`] = {
        $id: resource(index),
        $dynamicAnchor: name,
        $defs: { entry: { $dynamicRef: `#${name}` } },
        $ref: resource(index + 1),
      };
    }

    schemas["A1500"] = { $id: resource(1500), type: "integer" };

    const { graph } = await read(
      document({ openapi, components: { schemas } })
    );

    function followScopes() {
      let current = graph.child(graph.root, "components", "schemas", "A0");

      for (let index = 1; index <= 1500; index += 1) {
        current = graph.resolve(current, resource(index));
      }
    }

    expect(followScopes).toThrow(
      expect.objectContaining({
        code: "SCHEMA_EXPANSION",
        source: { uri, pointer: "/components/schemas/A1412" },
      })
    );
  });

  it("keeps scoped nodes distinct from real property names containing internal suffixes", async () => {
    const ref = "base#/$defs/item";

    const keys = [
      "item\0scope:0",
      "item~scope:0",
      "item~u0000scope:0",
      "item\0model",
    ];

    const $defs = Object.fromEntries(
      keys.map((key) => [key, { type: "string" }])
    );

    const schemas = {
      Base: { $id: "base", $defs: { ...$defs, item: { type: "integer" } } },
      Owner: { $id: "owner", $dynamicAnchor: "point", $ref: ref },
      Trigger: { $dynamicRef: "owner#point" },
      Literal: { $ref: "base#/$defs/item%00scope:0" },
    };

    const { graph } = await read(
      document({ openapi, components: { schemas } })
    );

    const group = graph.child(graph.root, "components", "schemas");
    const scoped = graph.resolve(graph.child(group, "Owner"), ref);

    const physical = keys.map((key) =>
      graph.child(group, "Base", "$defs", key)
    );

    expect(new Set([scoped, ...physical].map((node) => node.id)).size).toBe(
      keys.length + 1
    );
    expect(physical.every((node) => !node.id.includes("\0"))).toBeTruthy();

    const literal = graph.resolve(
      graph.child(group, "Literal"),
      schemas.Literal.$ref
    );

    expect(literal.location.pointer).toBe(
      "/components/schemas/Base/$defs/item\0scope:0"
    );
    expect(literal.value).toStrictEqual({ type: "string" });
    expect(scoped.value).toStrictEqual({ type: "integer" });
  });
});
