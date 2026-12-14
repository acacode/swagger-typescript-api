import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { generateApi } from "../../../src/index.ts";
import { consumerDiagnostics } from "../../consumer.ts";
import { listen } from "../../http.ts";
import { success } from "../../support.ts";
import { temporaryDirectory } from "../../temporary.ts";
import { document, read, withReference } from "./helpers.ts";

describe("OpenAPI 3.1 schema resources", () => {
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
      await generateApi({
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
  ])("diagnoses an invalid %s at its declaration", async (keyword, value) => {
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
  });
});
