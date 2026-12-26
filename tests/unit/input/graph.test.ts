import { mkdir, symlink, truncate, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import * as Sta from "../../../src/index.ts";
import type { JsonValue, Raw } from "../../../src/ir.ts";
import { consumerDiagnostics } from "../../consumer.ts";
import { success } from "../../support.ts";
import { temporaryDirectory } from "../../temporary.ts";
import { document, read, withReference } from "./helpers.ts";

function nestedArrays(depth: number) {
  let item: Raw = { type: "string" };

  for (let level = 3; level < depth; level += 1) {
    item = { type: "array", items: item };
  }

  return document({
    openapi: "3.1.0",
    components: { schemas: { Item: item } },
  });
}

describe("document references", () => {
  it("warns once at the source of a malformed property and keeps its type unknown (#603)", async () => {
    const dir = await temporaryDirectory();
    const model = path.join(dir, "record.yaml");
    await writeFile(model, "type: object\nproperties:\n  a/b~c: null\n");
    const ref = { $ref: "./record.yaml" };

    const result = success(
      await Sta.generate({
        client: false,
        source: {
          kind: "document",
          baseUri: pathToFileURL(path.join(dir, "api.json")).href,
          value: {
            openapi: "3.0.3",
            components: { schemas: { First: ref, Second: ref } },
          },
        },
      })
    );

    expect(result.diagnostics).toMatchObject([
      {
        code: "SCHEMA_INVALID",
        severity: "warning",
        source: {
          uri: pathToFileURL(model).href,
          pointer: "/properties/a~1b~0c",
        },
      },
    ]);

    const issues = await consumerDiagnostics(
      result,
      `
      declare const item: api.First;
      type Field = Assert<Equal<api.First["a/b~c"], unknown>>;
      // The malformed field must be narrowed before use.
      const /*TS2322*/text/*end*/: string = item["a/b~c"];
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("retains schema and security scheme names that match object prototype keys", async () => {
    const component = { type: "string" };
    const security = [{ ["__proto__"]: ["read"] }];

    const model = await read(
      document({
        openapi: "3.1.0",
        components: { schemas: { ["__proto__"]: component, Other: component } },
        paths: { "/pets": { get: { security, responses: {} } } },
      })
    );

    expect(model.schemas.get("__proto__")?.value).toStrictEqual(component);
    expect(model.operations[0]?.security).toStrictEqual(security);
  });

  it("follows long chains of references in event stream conditions", async () => {
    const schemas: Raw = { Always: true };
    let condition = { $ref: "#/components/schemas/Always" };

    for (let index = 0; index < 5000; index += 1) {
      schemas[`Guard${index}`] = { allOf: [condition] };
      condition = { $ref: `#/components/schemas/Guard${index}` };
    }

    const schema = { if: condition, else: { type: "integer" } };
    const content = { "text/event-stream": { schema } };
    const get = { responses: { 200: { description: "OK", content } } };

    const model = await read(
      document({
        openapi: "3.1.0",
        components: { schemas },
        paths: { "/events": { get } },
      })
    );

    expect(model.operations[0]?.responses[0]?.content[0]?.events).toBe("text");
  });

  it("checks each shared container once per document and rechecks later inputs", async () => {
    let reads = 0;
    let value = 1;

    let shared: JsonValue = {
      get id() {
        reads += 1;

        return value;
      },
    };

    for (let i = 0; i < 12; i += 1) {
      shared = [shared, shared];
    }

    const input = document({ openapi: "3.1.0", "x-data": shared });
    await read(input);
    expect(reads).toBe(1);

    value = Number.POSITIVE_INFINITY;
    await expect(read(input)).rejects.toMatchObject({ code: "INPUT_SHAPE" });
  });

  it("uses the validated value of each getter throughout reference resolution", async () => {
    let reads = 0;

    const shared = {
      get allOf() {
        reads += 1;

        return [
          { $ref: reads === 1 ? "#/components/schemas/Value" : "#/missing" },
        ];
      },
    };

    const schemas = {
      Value: { type: "string" },
      First: shared,
      Second: shared,
    };

    const { graph } = await read(
      document({ openapi: "3.1.0", components: { schemas } })
    );

    expect(
      graph.resolve(graph.root, "#/components/schemas/Value").value
    ).toStrictEqual(schemas.Value);
    expect(reads).toBe(1);
  });

  it("reads a schema named constructor only once even when the map is shared", async () => {
    let reads = 0;

    const schemas = {
      get constructor() {
        reads += 1;

        return { const: reads };
      },
    };

    const result = await read(
      document({ openapi: "3.1.0", components: { schemas }, "x-copy": schemas })
    );

    expect(result.schemas.get("constructor")?.value).toStrictEqual({
      const: 1,
    });
    expect(reads).toBe(1);
  });

  it("isolates each in-memory generation before its first asynchronous read", async () => {
    const shared = { type: "integer" };
    const members = [shared];

    const input = document({
      openapi: "3.1.0",
      components: { schemas: { A: { allOf: members }, ["__proto__"]: shared } },
    });

    const first = read(input);
    shared.type = "string";
    members.push({ type: "string" });
    const second = read(input);

    const { graph } = await first;
    const schemas = graph.child(graph.root, "components", "schemas");
    expect(graph.child(schemas, "A", "allOf").value).toStrictEqual([
      { type: "integer" },
    ]);
    expect(graph.child(schemas, "A", "allOf", 0).value).toBe(
      graph.child(schemas, "__proto__").value
    );
    const updated = await second;
    expect(updated.schemas.get("A")?.value).toStrictEqual({ allOf: members });
  });

  it("captures the array length before reading any of its entries", async () => {
    const values = [0];

    Object.defineProperty(values, 0, {
      get() {
        values.push(2);

        return 1;
      },
    });

    const { graph } = await read(
      document({ openapi: "3.1.0", "x-values": values })
    );

    expect(graph.child(graph.root, "x-values").value).toStrictEqual([1]);
    expect(values).toHaveLength(2);
  });

  it("does not fill holes in a document array with inherited values", async () => {
    const values: number[] = [];
    values.length = 1;
    Object.setPrototypeOf(values, [42]);

    await expect(
      read(document({ openapi: "3.1.0", "x-values": values }))
    ).rejects.toMatchObject({ code: "INPUT_SHAPE" });
  });

  it("rejects cyclic and non-JSON document values at the input boundary", async () => {
    const cyclic = { openapi: "3.1.0" };
    Object.assign(cyclic, { parent: cyclic });

    for (const value of [cyclic, { openapi: "3.1.0", ["__proto__"]: 1n }]) {
      await expect(
        read({ source: { kind: "document", value } })
      ).rejects.toMatchObject({
        code: "INPUT_SHAPE",
        source: { uri: "memory:/openapi", pointer: "" },
      });
    }
  });

  it("keeps relative references, pointer escapes, aliases and cycles in their containing files", async () => {
    const dir = await temporaryDirectory();
    const entry = path.join(dir, "api.yaml");
    const nested = path.join(dir, "sub");
    await mkdir(nested);
    await Promise.all([
      writeFile(
        entry,
        `
openapi: 3.1.0
components:
  schemas:
    First:
      $ref: "./sub/nodes.json#/A%20B~1~0"
      not: { enum: [hidden] }
    Second:
      $ref: "./sub/../sub/nodes.json#/A%20B~1~0"
    Third:
      $ref: "./sub/nodes.json/#/A%20B~1~0"
`
      ),
      writeFile(
        path.join(nested, "nodes.json"),
        JSON.stringify({
          "A B/~": {
            type: "object",
            properties: { next: { $ref: "../tail.yaml" } },
          },
        })
      ),
      writeFile(
        path.join(dir, "tail.yaml"),
        'type: object\nproperties:\n  prev: { $ref: "./api.yaml#/components/schemas/First" }'
      ),
    ]);

    const { graph, schemas } = await read({
      source: { kind: "file", path: entry },
    });

    const target = graph.resolve(graph.root, "./sub/nodes.json#/A%20B~1~0");
    expect(target.location).toStrictEqual({
      uri: pathToFileURL(path.join(nested, "nodes.json")).href,
      pointer: "/A B~1~0",
    });

    for (const alias of ["./sub/../sub/nodes.json", "./sub/nodes.json/"]) {
      expect(graph.resolve(graph.root, `${alias}#/A%20B~1~0`).id).toBe(
        target.id
      );
    }

    const tail = graph.resolve(target, "../tail.yaml");
    expect(schemas.get("First")).toMatchObject({
      id: graph.resolve(tail, "./api.yaml#/components/schemas/First").id,
      value: { not: { enum: ["hidden"] } },
    });
    expect(schemas.get("Second")?.value).not.toHaveProperty("not");
    expect(target.value).not.toHaveProperty("not");
  });

  it("distinguishes schema dictionary entries from referenced document versions", async () => {
    const dir = await temporaryDirectory();
    const lookup = path.join(dir, "lookup.yaml");
    const ref = "./lookup.yaml#/Sku";

    const source = {
      kind: "document",
      baseUri: pathToFileURL(path.join(dir, "api.yaml")).href,
      value: withReference(ref),
    } as const;

    await writeFile(
      lookup,
      "openapi: {type: string}\nswagger: {type: string}\nSku: {type: integer}"
    );
    const { graph } = await read({ source });
    expect(graph.resolve(graph.root, ref).value).toStrictEqual({
      type: "integer",
    });

    await writeFile(lookup, 'swagger: "2.0"\nSku: {type: integer}');
    await expect(read({ source })).rejects.toMatchObject({
      code: "INPUT_MIXED",
    });
  });

  it("denies references to neighbouring files in document mode", async () => {
    const dir = await temporaryDirectory();
    const entry = path.join(dir, "api.json");
    await writeFile(entry, JSON.stringify(withReference("./model.yaml")));
    await writeFile(path.join(dir, "model.yaml"), "type: string");

    await expect(
      read({ source: { kind: "file", path: entry }, references: "document" })
    ).rejects.toMatchObject({ code: "REF_DENIED" });
  });

  it("isolates missing allow-list roots from the entry and other roots", async () => {
    const dir = await temporaryDirectory();
    const entry = path.join(dir, "spec", "api.json");
    const shared = path.join(dir, "shared");
    const missing = path.join(dir, "missing");
    await mkdir(path.dirname(entry));
    await mkdir(shared);
    await writeFile(
      entry,
      JSON.stringify(withReference("../shared/model.yaml"))
    );
    await writeFile(path.join(shared, "model.yaml"), "type: string");

    const input = {
      source: { kind: "file", path: entry },
      references: "allow-list",
    } as const;

    await expect(read(input, { roots: [missing] })).rejects.toMatchObject({
      code: "REF_DENIED",
    });
    const { graph } = await read(input, { roots: [missing, shared] });
    expect(
      graph.resolve(graph.root, "../shared/model.yaml").value
    ).toStrictEqual({
      type: "string",
    });
  });

  it("hides whether a file outside the permitted roots exists", async () => {
    const dir = await temporaryDirectory();
    const spec = path.join(dir, "spec");
    await mkdir(spec);
    await writeFile(path.join(spec, "local.yaml"), "type: string");
    await writeFile(path.join(dir, "present.yaml"), "type: string");
    await symlink(dir, path.join(spec, "parent"), "dir");
    await symlink(path.join(dir, "missing.yaml"), path.join(spec, "broken"));
    const baseUri = pathToFileURL(path.join(spec, "api.yaml")).href;

    const load = async (ref: string) =>
      await read({
        source: { kind: "document", baseUri, value: withReference(ref) },
      });

    for (const ref of [
      "../present.yaml",
      "../present.yaml/model.yaml",
      "../missing.yaml",
      "./parent/present.yaml",
      "./parent/missing.yaml",
      "./broken",
      "./broken/",
    ]) {
      await expect(load(ref)).rejects.toMatchObject({
        code: "REF_DENIED",
        source: { uri: baseUri, pointer: "/components/schemas/Record/$ref" },
      });
    }

    for (const ref of ["./missing/model.yaml", "./local.yaml/model.yaml"]) {
      await expect(load(ref)).rejects.toMatchObject({ code: "INPUT_READ" });
    }
  });

  it("enforces real roots for parent paths and symlink targets, including virtual entries", async () => {
    const dir = await temporaryDirectory();
    const outside = path.join(dir, "outside.yaml");
    const inside = path.join(dir, "spec");
    await Promise.all([mkdir(inside), writeFile(outside, "type: string")]);
    await symlink(outside, path.join(inside, "link.yaml"));
    const baseUri = pathToFileURL(path.join(inside, "virtual.yaml")).href;

    const source = {
      baseUri,
      kind: "document",
      value: withReference("./link.yaml"),
    } as const;

    await expect(read({ source })).rejects.toMatchObject({
      code: "REF_DENIED",
    });
    await expect(
      read({ source: { ...source, value: withReference("../outside.yaml") } })
    ).rejects.toMatchObject({ code: "REF_DENIED" });

    const { graph } = await read(
      { source, references: "allow-list" },
      { roots: [dir] }
    );

    expect(graph.resolve(graph.root, "./link.yaml").location.uri).toBe(
      pathToFileURL(outside).href
    );
    await expect(read(document(source.value))).rejects.toMatchObject({
      code: "REF_BASE",
    });
  });

  it("retains the source pointer of a missing target in an external path item", async () => {
    const dir = await temporaryDirectory();
    await writeFile(
      path.join(dir, "path.yml"),
      `
get:
  responses:
    200:
      content:
        application/json:
          schema: { $ref: "#/missing" }
`
    );

    const source = {
      kind: "document",
      baseUri: pathToFileURL(path.join(dir, "api.json")).href,
      value: { openapi: "3.1.0", paths: { "/users": { $ref: "./path.yml" } } },
    } as const;

    await expect(read({ source })).rejects.toMatchObject({
      code: "REF_NOT_FOUND",
      source: {
        uri: pathToFileURL(path.join(dir, "path.yml")).href,
        pointer: "/get/responses/200/content/application~1json/schema/$ref",
      },
    });
  });

  it("accepts unambiguous short fragments in the expected section and warns", async () => {
    const value = {
      openapi: "3.0.3",
      components: {
        schemas: { Shared: { type: "string" }, Alias: { $ref: "#Shared" } },
        responses: {
          Shared: { description: "No body" },
          Alias: { $ref: "#Shared" },
        },
      },
    };

    const { graph, diagnostics } = await read(document(value));
    expect(diagnostics.map((issue) => issue.code)).toStrictEqual([
      "REF_LEGACY",
      "REF_LEGACY",
    ]);
    expect(graph.resolve(graph.root, "#Shared").value).toStrictEqual({
      type: "string",
    });
    expect(
      graph.resolve(graph.root, "#Shared", "responses").value
    ).toStrictEqual({
      description: "No body",
    });
    await expect(
      read(document({ ...value, Shared: { type: "number" } }))
    ).rejects.toMatchObject({
      code: "REF_AMBIGUOUS",
    });
  });

  it("reports a missing discriminator name without reading it as a file", async () => {
    const Pet = {
      discriminator: { propertyName: "kind", mapping: { dog: "Dog" } },
    };

    await expect(
      read(document({ openapi: "3.0.3", components: { schemas: { Pet } } }))
    ).rejects.toMatchObject({ code: "REF_NOT_FOUND" });
  });

  it("reports the same broken reference first when schema keys are reordered", async () => {
    const missing = { $ref: "#/components/schemas/Absent" };
    const fields = { items: missing, allOf: [missing], oneOf: [missing] };

    for (const schema of [
      fields,
      Object.fromEntries(Object.entries(fields).toReversed()),
    ]) {
      const components = { schemas: { Entry: schema } };

      await expect(
        read(document({ openapi: "3.1.0", components }))
      ).rejects.toMatchObject({
        code: "REF_NOT_FOUND",
        source: { pointer: "/components/schemas/Entry/oneOf/0/$ref" },
      });
    }
  });

  it("rejects alias cycles and unsupported or mixed dialects", async () => {
    const cycle = {
      openapi: "3.0.1",
      components: {
        schemas: {
          A: { $ref: "#/components/schemas/B" },
          B: { $ref: "#/components/schemas/A" },
        },
      },
    };

    await expect(read(document(cycle))).rejects.toMatchObject({
      code: "REF_CYCLE",
    });
    await expect(
      read(document({ ...cycle, swagger: "2.0" }))
    ).rejects.toMatchObject({
      code: "INPUT_MIXED",
    });
    await expect(read(document({ openapi: "3.3.0" }))).rejects.toMatchObject({
      code: "INPUT_DIALECT",
    });
  });

  it("accepts 512 JSON Pointer segments and rejects the next level", async () => {
    await expect(read(nestedArrays(512))).resolves.toMatchObject({
      diagnostics: [],
    });
    await expect(read(nestedArrays(513))).rejects.toMatchObject({
      code: "INPUT_DEPTH",
    });
  });

  it("rejects malformed JSON Pointers and prevents prototype traversal", async () => {
    await expect(
      read(document(withReference("#/bad~2id")))
    ).rejects.toMatchObject({
      code: "REF_POINTER",
    });
    await expect(read(document(withReference("#/%zz")))).rejects.toMatchObject({
      code: "REF_POINTER",
    });
    await expect(
      read(document(withReference("#/constructor")))
    ).rejects.toMatchObject({
      code: "REF_NOT_FOUND",
    });
  });

  it("uses a legacy encoded component key only when the decoded target is absent", async () => {
    const ref = "#/components/schemas/Pick.%22x%22";

    const value = {
      openapi: "3.0.3",
      components: {
        schemas: { "Pick.%22x%22": { type: "string" }, Alias: { $ref: ref } },
      },
    };

    const { graph, diagnostics } = await read(document(value));
    expect(graph.resolve(graph.root, ref).value).toStrictEqual({
      type: "string",
    });
    expect(diagnostics[0]?.code).toBe("REF_LEGACY");

    const mixed = {
      openapi: "3.0.3",
      components: {
        schemas: {
          ...value.components.schemas,
          'Pick."x"': { type: "number" },
        },
      },
    };

    const normal = await read(document(mixed));
    expect(normal.graph.resolve(normal.graph.root, ref).value).toStrictEqual({
      type: "number",
    });
    expect(normal.diagnostics).toStrictEqual([]);
  });

  it.each(["parameters", "responses", "requestBodies", "pathItems"])(
    "detects a pure %s cycle before walking operations",
    async (section) => {
      const component = { $ref: `#/components/${section}/Loop` };
      await expect(
        read(
          document({
            openapi: "3.1.0",
            components: { [section]: { Loop: component } },
          })
        )
      ).rejects.toMatchObject({ code: "REF_CYCLE" });
    }
  );

  it.each(["\n", "\r\n", "\r"])(
    "joins escaped YAML continuations with %j line endings only in double quotes",
    async (newline) => {
      const file = path.join(await temporaryDirectory(), "doc.yaml");
      await writeFile(
        file,
        [
          "openapi: 3.0.3",
          "info:",
          '  title: "a \\',
          "  - item \\",
          '  \\"quoted\\" \\',
          '  title"',
          '  version: "1.\\',
          '  0"',
          "  description: |-",
          "    keep\\",
          "    this",
        ].join(newline)
      );

      const { graph } = await read({ source: { kind: "file", path: file } });
      expect(graph.child(graph.root, "info").value).toStrictEqual({
        title: 'a - item "quoted" title',
        version: "1.0",
        description: "keep\\\nthis",
      });
    }
  );

  it("folds indented YAML lines with mixed line endings and preserves literal backslashes", async () => {
    const file = path.join(await temporaryDirectory(), "doc.yaml");
    await writeFile(
      file,
      'openapi: 3.0.3\r\ninfo:\n  title: "literal\\\\\r    next"\n' +
        "  version: 'single\\\r\n    quoted'\r" +
        '  description: "before\\rafter"'
    );

    const { graph } = await read({ source: { kind: "file", path: file } });
    expect(graph.child(graph.root, "info").value).toStrictEqual({
      title: "literal\\ next",
      version: "single\\ quoted",
      description: "before\rafter",
    });
  });

  it.each([
    ["an unterminated double quote", '"unterminated'],
    ["an unterminated single quote", "'unterminated"],
    ["an invalid escape", '"bad\\q"'],
    ["an under-indented line after two backslashes", '"literal\\\\\n  next"'],
    ["an under-indented line in single quotes", "'single\\\n  quoted'"],
  ])("rejects a YAML title with %s", async (_, title) => {
    const file = path.join(await temporaryDirectory(), "doc.yaml");
    await writeFile(file, `openapi: 3.0.3\ninfo:\n  title: ${title}`);

    await expect(
      read({ source: { kind: "file", path: file } })
    ).rejects.toMatchObject({
      code: "INPUT_PARSE",
    });
  });

  it("bounds the size of file resources before parsing", async () => {
    const dir = await temporaryDirectory();
    const file = path.join(dir, "large.json");
    await writeFile(file, "{}");
    await truncate(file, 32 * 1024 * 1024 + 1);
    await expect(
      read({ source: { kind: "file", path: file } })
    ).rejects.toMatchObject({
      code: "INPUT_SIZE",
    });
  });
});
