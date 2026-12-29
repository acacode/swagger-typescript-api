import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";
import type * as z from "zod/mini";

import * as Sta from "../../../src/index.ts";
import { consumerDiagnostics } from "../../consumer.ts";
import { listen } from "../../http.ts";
import { success } from "../../support.ts";
import {
  temporaryClientDirectory,
  temporaryDirectory,
} from "../../temporary.ts";
import { document, read, withReference } from "./helpers.ts";

const derived = (name: string, type: string) => ({
  $id: name,
  $ref: "alias",
  $defs: { field: { $dynamicAnchor: "field", type } },
});

describe("OpenAPI 3.1 schema resources", () => {
  it("keeps a public base schema distinct from its recursively specialised form", async () => {
    const schemas = {
      Tree: {
        $id: "tree",
        $dynamicAnchor: "node",
        type: "object",
        properties: { next: { $dynamicRef: "#node" } },
      },
      Strict: {
        $id: "strict",
        $dynamicAnchor: "node",
        $ref: "tree",
        required: ["label"],
        properties: { label: { type: "string" } },
      },
    };

    const result = success(
      await Sta.generate({
        validation: "zod",
        ...document({ openapi: "3.1.1", components: { schemas } }),
        references: "document",
      })
    );

    const directory = await temporaryClientDirectory();
    await Sta.write(result, { directory });

    const { TreeSchema, StrictSchema } = await vi.importActual<{
      TreeSchema: z.ZodMiniType;
      StrictSchema: z.ZodMiniType;
    }>(pathToFileURL(path.join(directory, "index.ts")).href);

    const tree = { label: "root", next: {} };
    expect(TreeSchema.safeParse(tree).success).toBeTruthy();
    expect(StrictSchema.safeParse(tree).success).toBeFalsy();
    expect(
      StrictSchema.safeParse({ label: "root", next: { label: "leaf" } }).success
    ).toBeTruthy();
  });

  it("binds dynamic references to the outermost resource for each use of a recursive base", async () => {
    const schemas = {
      Base: {
        $id: "base",
        type: "object",
        properties: {
          value: { $dynamicRef: "#field" },
          fixed: { $dynamicRef: "#fixed" },
          next: { $ref: "#" },
        },
        $defs: {
          field: { $dynamicAnchor: "field", type: "boolean" },
          fixed: { $anchor: "fixed", type: "boolean" },
        },
      },
      Alias: { $id: "alias", $ref: "base" },
      Text: {
        ...derived("text", "string"),
        properties: { other: { $dynamicAnchor: "fixed", type: "number" } },
      },
      Count: derived("count", "integer"),
    };

    const result = success(
      await Sta.generate({
        validation: "zod",
        ...document({ openapi: "3.1.1", components: { schemas } }),
        references: "document",
      })
    );

    const directory = await temporaryClientDirectory();
    await Sta.write(result, { directory });

    const { BaseSchema, TextSchema, CountSchema } = await vi.importActual<{
      BaseSchema: z.ZodMiniType;
      TextSchema: z.ZodMiniType;
      CountSchema: z.ZodMiniType;
    }>(pathToFileURL(path.join(directory, "index.ts")).href);

    expect([
      TextSchema.safeParse({ value: "x", fixed: true, next: { value: "a" } })
        .success,
      TextSchema.safeParse({ fixed: 3 }).success,
    ]).toStrictEqual([true, false]);
    expect([
      CountSchema.safeParse({ value: 1, next: { value: 2 } }).success,
      CountSchema.safeParse({ next: { value: "x" } }).success,
    ]).toStrictEqual([true, false]);
    expect([
      BaseSchema.safeParse({ value: true }).success,
      BaseSchema.safeParse({ value: 1 }).success,
    ]).toStrictEqual([true, false]);

    await expect(
      consumerDiagnostics(
        result,
        `
      const base: api.Base = {value: true};
      const text: api.Text = {value: "x", fixed: false, next: {value: "a"}};
      const count: api.Count = {value: 2};
      type Bad = Assert<{value: string} extends api.Count ? false : true>;
    `
      )
    ).resolves.toStrictEqual([]);
  });

  it("reports a missing dynamic anchor on its source keyword", async () => {
    const schemas = { Missing: { $dynamicRef: "#absent" }, absent: true };

    await expect(
      read(document({ openapi: "3.1.1", components: { schemas } }))
    ).rejects.toMatchObject({
      code: "REF_NOT_FOUND",
      source: { pointer: "/components/schemas/Missing/$dynamicRef" },
    });
  });

  it("resolves forward anchors before legacy names and ignores identifiers in data", async () => {
    const schemas = {
      Alias: { $ref: "#%70et" },
      pet: { type: "number" },
      Other: {
        example: { $anchor: "pet" },
        default: { $anchor: "pet" },
        "x-data": { $anchor: "pet" },
      },
      Wrapper: { $defs: { Pet: { $anchor: "pet", type: "string" } } },
    };

    const components = {
      schemas,
      parameters: {
        Name: { name: "name", in: "query", schema: { type: "string" } },
        Ref: {
          $ref: "#/components/parameters/Name",
          schema: { $anchor: "pet", type: "number" },
        },
      },
    };

    const { graph, diagnostics } = await read(
      document({ openapi: "3.1.0", components })
    );

    expect(diagnostics).toStrictEqual([]);
    expect(graph.resolve(graph.root, "#%70et").location.pointer).toBe(
      "/components/schemas/Wrapper/$defs/Pet"
    );

    const legacy = await read(document({ openapi: "3.0.3", components }));
    expect(legacy.diagnostics).toMatchObject([{ code: "REF_LEGACY" }]);
    expect(
      legacy.graph.resolve(legacy.graph.root, "#%70et").value
    ).toStrictEqual(schemas.pet);
  });

  it("keeps identical pointers and anchors local to each embedded schema resource", async () => {
    const resource = {
      type: "object",
      required: ["id", "alias"],
      properties: { id: { $ref: "#/$defs/Key" }, alias: { $ref: "#key" } },
    };

    const schemas = {
      Alias: { $ref: "models/inner.json#key" },
      Outer: {
        ...resource,
        $id: "models/outer.json",
        $defs: {
          Key: { $anchor: "key", type: "string" },
          Nested: {
            ...resource,
            $id: "inner.json",
            $defs: { Key: { $anchor: "key", type: "integer" } },
          },
        },
      },
      Inner: { $ref: "#/components/schemas/Outer/$defs/Nested" },
    };

    const result = success(
      await Sta.generate({
        ...document({ openapi: "3.1.0", components: { schemas } }),
        references: "document",
        client: false,
      })
    );

    expect(result.diagnostics).toStrictEqual([]);
    await expect(
      consumerDiagnostics(
        result,
        `type Key = Assert<Equal<api.Alias, number>>;
         type Outer = Assert<Equal<api.Outer, { id: string; alias: string }>>;
         type Inner = Assert<Equal<api.Inner, { id: number; alias: number }>>;`
      )
    ).resolves.toStrictEqual([]);
  });

  it.each(["./pet.json#pet", "./pet.json#/$defs/Pet"])(
    "resolves a sibling of %s against the external schema's declared base",
    async (ref) => {
      const dir = await temporaryDirectory();
      const models = path.join(dir, "models");
      const entry = path.join(dir, "pet.json");
      const sibling = path.join(models, "sibling.json");
      await mkdir(models);
      await writeFile(
        entry,
        JSON.stringify({
          $id: "models/pet.json",
          $defs: { Pet: { $anchor: "pet", $ref: "sibling.json" } },
        })
      );
      await writeFile(sibling, JSON.stringify({ type: "integer" }));

      const source = {
        kind: "document",
        baseUri: pathToFileURL(path.join(dir, "api.yaml")).href,
        value: withReference(ref),
      } as const;

      const { graph } = await read({ source });
      const pet = graph.resolve(graph.root, ref);
      expect(pet.location).toStrictEqual({
        uri: pathToFileURL(entry).href,
        pointer: "/$defs/Pet",
      });
      expect(graph.resolve(pet, "sibling.json").location.uri).toBe(
        pathToFileURL(sibling).href
      );
      await expect(
        read({ source, references: "document" })
      ).rejects.toMatchObject({
        code: "REF_DENIED",
      });
    }
  );

  it("does not let an embedded file URI grant a remote document access to disk", async () => {
    const dir = await temporaryDirectory();
    const $id = pathToFileURL(path.join(dir, "model.json")).href;
    await writeFile(path.join(dir, "sibling.json"), "{}");
    const server = await listen(() => Response.json({ type: "integer" }));
    const schemas = { Model: { $id, $ref: "sibling.json" } };

    const source = {
      kind: "document",
      baseUri: server.href,
      value: { openapi: "3.1.0", components: { schemas } },
    } as const;

    await expect(
      read({ source, references: "allow-list" }, { roots: [dir] })
    ).rejects.toMatchObject({
      code: "REF_DENIED",
      source: { uri: server.href, pointer: "/components/schemas/Model/$ref" },
    });
  });

  it.each([
    ["bundle.json#/x-path", "bundle.json#typed"],
    ["bundle.json#/x-path", "bundle.json#/$defs/Id"],
    ["path.json", "bundle.json#typed"],
    ["path.json", "bundle.json#/$defs/Id"],
  ])(
    "keeps the schema base when a path uses %s and a schema uses %s",
    async (pathRef, ref) => {
      const requests: string[] = [];

      const server = await listen(({ pathname }) => {
        requests.push(pathname);

        if (pathname === "/path.json") {
          return Response.json({ $ref: "bundle.json#/x-path" });
        }

        if (pathname === "/bundle.json") {
          return Response.json({
            $schema: "https://json-schema.org/draft/2020-12/schema",
            $id: "models/schema.json",
            $defs: { Id: { $anchor: "typed", $ref: "id.json" } },
            "x-path": { get: { responses: {} } },
          });
        }

        return Response.json({
          type: pathname === "/models/id.json" ? "integer" : "string",
        });
      });

      const value = {
        ...withReference(ref),
        paths: { "/ping": { $ref: pathRef } },
      };

      const { graph, diagnostics } = await read({
        source: { kind: "document", value, baseUri: server.href },
      });

      const model = graph.resolve(graph.root, ref);

      expect(diagnostics).toStrictEqual([]);
      expect(graph.resolve(model, "id.json").value).toStrictEqual({
        type: "integer",
      });
      expect(requests).not.toContain("/id.json");
    }
  );

  it("indexes a fragment as a schema even when it was first a path item", async () => {
    const ref = "bundle.json#/part";

    const server = await listen(({ pathname }) => {
      if (pathname === "/bundle.json") {
        return Response.json({
          part: {
            $id: "models/schema.json",
            type: "object",
            properties: { id: { $ref: "id.json" } },
            get: { responses: {} },
          },
        });
      }

      return Response.json({ type: "integer" });
    });

    const value = {
      ...withReference(ref),
      paths: { "/ping": { $ref: ref } },
    };

    const { graph } = await read({
      source: { kind: "document", value, baseUri: server.href },
    });

    const field = graph.child(
      graph.resolve(graph.root, ref),
      "properties",
      "id"
    );

    expect(graph.resolve(field, "id.json").location.uri).toBe(
      new URL("/models/id.json", server).href
    );
  });

  it.each(["leaf first", "parent first", "leaves only"] as const)(
    "inherits schema identifiers along escaped dictionary pointers (%s)",
    async (order) => {
      const requests: string[] = [];

      const server = await listen(({ pathname }) => {
        if (pathname !== "/bundle.json") {
          requests.push(pathname);

          return Response.json({ type: "integer" });
        }

        return Response.json({
          "P/et~": {
            $id: "models/pet.json",
            example: { $id: "ignored data" },
            properties: {
              id: { $ref: "id.json" },
              box: {
                $id: "nested/box.json",
                allOf: [
                  {
                    properties: {
                      properties: { items: { $ref: "item.json" } },
                    },
                  },
                ],
              },
            },
          },
          Sample: { $id: "unrelated data" },
        });
      });

      const pet = "bundle.json#/P~1et~0";
      const parent = { Pet: { $ref: pet } };

      const leaves = {
        Key: { $ref: `${pet}/properties/id` },
        Item: {
          $ref: `${pet}/properties/box/allOf/0/properties/properties/items`,
        },
      };

      const choices = {
        "leaf first": { ...leaves, ...parent },
        "parent first": { ...parent, ...leaves },
        "leaves only": leaves,
      };

      const value = {
        openapi: "3.1.0",
        components: { schemas: choices[order] },
      };

      await read({ source: { kind: "document", value, baseUri: server.href } });
      expect(requests.toSorted()).toStrictEqual([
        "/models/id.json",
        "/models/nested/item.json",
      ]);
    }
  );

  it("allows an encoded schema identifier and preserves ordinary reference spelling", async () => {
    const ref = "models/a b.json";

    const schemas = {
      Model: { $id: "models/a%20b.json", type: "string" },
      Alias: { $ref: ref },
    };

    const { graph } = await read(
      document({ openapi: "3.1.0", components: { schemas } })
    );

    expect(graph.resolve(graph.root, ref).value).toStrictEqual(schemas.Model);
  });

  it("accepts identifiers with URI schemes and colons outside the first path segment", async () => {
    for (const $id of [
      "urn:example:pet",
      "./a:b",
      "/a:b",
      "v1/a:b",
      "query?key=a:b",
      "query?scheme=http:example",
      "https://[::1]/pet",
    ]) {
      const schemas = { Model: { $id, type: "string" }, Alias: { $ref: $id } };

      const { graph } = await read({
        ...document({ openapi: "3.1.0", components: { schemas } }),
        references: "document",
      });

      expect(graph.resolve(graph.root, $id).value).toStrictEqual(schemas.Model);
    }
  });

  it.each([{ $anchor: "item" }, { $id: "item.json" }])(
    "rejects a duplicate identifier %j within a resource",
    async (id) => {
      const schemas = { First: { ...id }, Second: { ...id } };
      await expect(
        read(document({ openapi: "3.1.0", components: { schemas } }))
      ).rejects.toMatchObject({ code: "REF_AMBIGUOUS" });
    }
  );

  it.each([
    ["$anchor", "/components/schemas/Target"],
    ["$dynamicAnchor", "bad name"],
    ["$id", "schema.json#fragment"],
    ["$id", "v\t1.json"],
    ["$id", "sibling\\schema.json"],
    ["$id", "v\u00001.json"],
    ["$id", "x%.json"],
    ["$id", "x%AB%0g.json"],
    ["$id", "x y.json"],
    ["$id", "schema<1>.json"],
    ["$id", "1foo:bar"],
    ["$id", "https:///example.test/model"],
    ["$id", "http:/example.test/model"],
    ["$id", "HTTPS:example.test"],
  ])(
    "diagnoses an invalid %s value %j at its declaration",
    async (keyword, value) => {
      const schemas = {
        Alias: { $ref: "#/components/schemas/Target" },
        Target: { type: "string" },
        Other: { [keyword]: value, type: "number" },
      };

      await expect(
        read(document({ openapi: "3.1.0", components: { schemas } }))
      ).rejects.toMatchObject({
        code: "REF_INVALID",
        source: { pointer: `/components/schemas/Other/${keyword}` },
      });
    }
  );
});
