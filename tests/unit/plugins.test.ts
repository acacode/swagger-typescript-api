import { describe, expect, it } from "vitest";

import * as Sta from "../../src/index.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { contents, doc, petApi, pets } from "../support.ts";
import { javascript } from "./javascript.ts";

describe("Plugin return values", () => {
  it.each([
    ["selectValidation", {}],
    ["mapScalar", { name: "Id", from: "ids" }],
    ["emitExtra", [{ path: "extra.txt", content: "extra" }]],
  ] as const)(
    "rejects thenable %s results even with valid data",
    async (hook, data) => {
      const result = await javascript.generate({
        source: doc(petApi),
        plugins: [
          {
            name: "later",
            // oxlint-disable-next-line unicorn/no-thenable -- Simulate an asynchronous hook wrapper.
            [hook]: () => Object.assign(data, { then() {} }),
          },
        ],
      });

      expect(result.diagnostics.at(-1)).toMatchObject({
        code: "PLUGIN_ERROR",
        message: `Plugin later failed. ${hook} must be synchronous.`,
      });
      expect(result).not.toHaveProperty("files");
    }
  );

  it("rejects unsupported validators returned by a plugin", async () => {
    const result = await javascript.generate({
      source: doc(petApi),
      plugins: [{ name: "custom", selectValidation: () => "unsupported" }],
    });

    expect(result.diagnostics[0]?.code).toBe("PLUGIN_VALIDATION");
    expect(result).not.toHaveProperty("files");
  });

  it("checks Fetch methods after plugins filter and transform operations", async () => {
    const operation = { responses: { 204: { description: "Done" } } };

    const source = doc({
      openapi: "3.1.0",
      paths: { "/items": { get: operation, trace: operation } },
    });

    const filter: Sta.Plugin = {
      name: "filter",
      transformOperation: (op) => (op.method === "trace" ? null : {}),
    };

    const trace: Sta.Plugin = {
      name: "trace",
      transformOperation: () => ({ method: "trace" }),
    };

    await expect(
      Sta.generate({ source, plugins: [filter] })
    ).resolves.toMatchObject({ ok: true });
    await expect(
      Sta.generate({ source, plugins: [filter, trace] })
    ).resolves.toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: "INPUT_OPERATION",
          severity: "error",
          source: { pointer: "/paths/~1items/get" },
        },
      ],
    });
  });

  it("rejects edits to read-only metadata even alongside an editable field", async () => {
    const plugin = {
      name: "metadata",
      transformOperation: () => ({ method: "post", wireMethod: "PUT" }),
    };

    const result = await javascript.generate({
      source: doc(petApi),
      plugins: [plugin],
    });

    expect(result.ok).toBeFalsy();
    expect(result.diagnostics[0]?.code).toBe("PLUGIN_ERROR");
    expect(result.diagnostics[0]?.message).toContain("wireMethod");
  });

  it("retains omitted fields and clears an explicitly unset operation ID", async () => {
    const seen: Sta.OperationView[] = [];
    await pets({
      plugins: [
        {
          name: "clear",
          transformOperation: () => ({ operationId: null }),
          emitExtra({ operations }) {
            seen.push(...operations);

            return [];
          },
        },
      ],
    });
    const update = seen.find((operation) => operation.method === "put");
    expect(update?.path).toBe("/pets/{id}");
    expect(update).not.toHaveProperty("operationId");
  });

  it.each(["query", "header"])(
    "rejects %s collisions introduced by a plugin",
    async (location) => {
      const parameters = [
        { in: location, name: "item", schema: { type: "integer" } },
        { in: location, name: "other", schema: { type: "string" } },
      ];

      const source = doc({
        openapi: "3.2.1",
        paths: { "/items": { get: { parameters } } },
      });

      const rename: Sta.Plugin = {
        name: "rename",
        transformOperation(op) {
          return {
            parameters: op.parameters.map((parameter) => ({
              ...parameter,
              name:
                parameter.name === "other" && location === "header"
                  ? "ITEM"
                  : "item",
            })),
          };
        },
      };

      const result = await Sta.generate({ source, plugins: [rename] });
      expect(result).toMatchObject({
        ok: false,
        diagnostics: [
          { code: "PLUGIN_ERROR", source: { pointer: "/paths/~1items/get" } },
        ],
      });
      expect(result.diagnostics[0]?.message).toContain(
        "Plugin rename failed. Duplicate"
      );
    }
  );

  it("keeps the plugin instance as the receiver of prototype methods", async () => {
    class Example {
      readonly name = "example";
      readonly #label = "stateful";

      emitExtra() {
        return [{ path: "extra.txt", content: this.#label }];
      }
    }

    const result = await pets({ plugins: [new Example()] });
    expect(contents(result, "extra.txt")).toBe("stateful");
  });

  it.each(["Extract", "NonNullable"])(
    "reserves %s for standalone utility types when naming operations",
    async (name) => {
      const closed = {
        type: "object",
        additionalProperties: false,
        properties: { toString: { type: "string" } },
      };

      const result = await pets({
        client: false,
        source: doc({
          ...petApi,
          components: {
            schemas: { ...petApi.components.schemas, Closed: closed },
          },
        }),
        plugins: [
          {
            name: "short",
            proposeName: ({ role }) =>
              role === "input" || role === "result" ? name : undefined,
          },
        ],
      });

      const issues = await consumerDiagnostics(
        result,
        `
      type Retry = Assert<Equal<api.ParsedEvent<{retry: bigint}>["retry"], bigint>>;
      const item: api.Closed = {};
      const own: api.Closed = { toString: "ok" };
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it.each(["as", "intrinsic", "infer", "keyof", "readonly", "unique"])(
    "rejects the type name %j before formatting",
    async (name) => {
      const result = await Sta.generate({
        source: doc(petApi),
        plugins: [
          {
            name: "rename",
            proposeName: ({ role }) => (role === "model" ? name : undefined),
          },
        ],
      });

      expect(result).toMatchObject({
        ok: false,
        diagnostics: [{ code: "PLUGIN_NAME" }],
      });
      expect(result).not.toHaveProperty("files");
    }
  );

  it("accepts contextual keywords as client method names", async () => {
    const names = [
      "get",
      "set",
      "type",
      "from",
      "string",
      "async",
      "as",
      "intrinsic",
      "keyof",
    ];

    const paths = Object.fromEntries(
      names.map((name) => [
        `/items/${name}`,
        {
          get: { operationId: name, responses: { 204: { description: "OK" } } },
        },
      ])
    );

    const result = await pets({
      source: doc({ openapi: "3.1.0", paths }),
      plugins: [
        {
          name: "identity",
          proposeName: ({ suggested }) => suggested,
        },
      ],
    });

    const calls = names.map((name) => `client.items.${name}();`).join("\n");

    const diagnostics = await consumerDiagnostics(
      result,
      `const client = api.createClient();\n${calls}`
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it.each([
    ["selectEnumStyle", "class", "PLUGIN_ENUM_STYLE"],
    ["proposeName", 42, "PLUGIN_NAME"],
    ["proposeName", "class", "PLUGIN_NAME"],
    ["proposeName", "implements", "PLUGIN_NAME"],
    ["proposeName", "await", "PLUGIN_NAME"],
    ["proposeName", "string", "PLUGIN_NAME"],
    ["proposeName", "__proto__", "PLUGIN_NAME"],
    ["proposeName", "A\u1C89", "PLUGIN_NAME"],
    ["mapScalar", "Blob", "PLUGIN_SCALAR"],
    ["mapScalar", { name: "Bad Name", from: "ids" }, "PLUGIN_SCALAR"],
    ["mapScalar", { name: "A\u1C89", from: "ids" }, "PLUGIN_SCALAR"],
    ["mapScalar", { name: "Id", from: "   " }, "PLUGIN_SCALAR"],
    ["mapScalar", { name: "Id", from: "a\0b" }, "PLUGIN_SCALAR"],
    ["emitExtra", "extra", "PLUGIN_ERROR"],
    ["emitExtra", [{ path: "extra.ts", content: false }], "PLUGIN_ERROR"],
    ["emitExtra", [{ path: 42, content: "" }], "PLUGIN_ERROR"],
    ["emitExtra", [{ path: "a\uD800.ts", content: "" }], "PLUGIN_ERROR"],
    ["emitExtra", [{ path: "extra.ts", content: "a\uDFFF" }], "PLUGIN_ERROR"],
  ])("rejects %s returning %j with %s", async (hook, value, code) => {
    const result = await Sta.generate({
      source: doc(petApi),
      plugins: [{ name: "example", [hook]: () => value }],
    });

    const diagnostic = result.diagnostics.at(-1);
    expect(diagnostic?.code).toBe(code);
    expect(diagnostic?.message).toContain("example");
    expect(result).not.toHaveProperty("files");
  });

  it.each([
    [
      "method",
      "connect",
      'OpenAPI 3.1 does not define the operation field "connect".',
    ],
    ["tags", [null], "Invalid operation ID or tags"],
    ["parameters", null, "Invalid operation view"],
    [
      "path",
      "/pets/{other}",
      'Expected a matching placeholder and required path parameter for "id".',
    ],
    ["path", "/pets/{id}/{extra}", "Missing path parameter for {extra}."],
    ["path", "/pets/{id}/{notify}", "Missing path parameter for {notify}."],
  ])("rejects an invalid operation %s of %j", async (key, value, reason) => {
    const result = await Sta.generate({
      source: doc(petApi),
      plugins: [
        {
          name: "example",
          transformOperation: () => ({ [key]: value }),
        },
      ],
    });

    expect(result.diagnostics.at(-1)).toMatchObject({
      code: "PLUGIN_ERROR",
      message: `Plugin example failed. ${reason}`,
    });
    expect(result).not.toHaveProperty("files");
  });
});

describe("Operation metadata", () => {
  it("shares frozen extension copies across operations in a single generation", async () => {
    const label = { name: "original" };
    const pair = [label, label];

    const source = doc({
      openapi: "3.1.0",
      paths: {
        "/a": { get: { "x-pair": pair, "x-label": label } },
        "/b": { get: { "x-pair": pair } },
      },
    });

    const views: Sta.OperationView[] = [];

    const plugin: Sta.Plugin = {
      name: "labels",
      emitExtra({ operations }) {
        views.push(...operations);

        return [];
      },
    };

    await pets({ source, plugins: [plugin] });
    const copy = views[0]?.extensions["x-pair"];
    expect(copy).toBe(views[1]?.extensions["x-pair"]);

    if (!Array.isArray(copy)) {
      throw new TypeError("Expected a pair");
    }

    expect(copy[0]).toBe(copy[1]);
    expect(copy[0]).toBe(views[0]?.extensions["x-label"]);

    label.name = "changed";
    await pets({ source, plugins: [plugin] });
    expect(views[2]?.extensions["x-label"]).toStrictEqual(label);
    expect(copy[0]).toStrictEqual({ name: "original" });
  });

  it.each([{ swagger: "2.0" }, { openapi: "3.1.0" }])(
    "preserves frozen extension data and deprecation across transforms (#529, #321) %j",
    async (version) => {
      const labels = [{ scope: "internal" }];

      const extensions = {
        "x-route": { labels, ["__proto__"]: null },
        "x-current": false,
      };

      const source = doc({
        ...version,
        paths: {
          "/v1": {
            get: { deprecated: true, operationId: "old", ...extensions },
            post: { operationId: "current" },
          },
        },
      });

      const result = await pets({
        source,
        plugins: [
          {
            name: "change",
            transformOperation(op) {
              if (!op.deprecated) {
                return {};
              }

              expect(op.extensions).toStrictEqual(extensions);
              expect(Object.isFrozen(op.extensions)).toBeTruthy();
              const route = op.extensions["x-route"];
              expect(Object.isFrozen(route)).toBeTruthy();
              expect(route).not.toBe(extensions["x-route"]);
              expect(Reflect.set(op.extensions, "x-current", true)).toBeFalsy();

              return { operationId: "renamed" };
            },
            emitExtra({ operations }) {
              const renamed = operations.find(
                (op) => op.operationId === "renamed"
              );

              expect(renamed?.deprecated).toBeTruthy();
              expect(
                operations.find((op) => op.method === "post")
              ).toMatchObject({ deprecated: false, extensions: {} });
              expect(renamed?.extensions).toStrictEqual(extensions);
              const route = renamed?.extensions["x-route"];

              if (!(route instanceof Object) || !("labels" in route)) {
                throw new Error("Missing labels");
              }

              const frozen = route["labels"];
              expect(Object.isFrozen(frozen)).toBeTruthy();
              expect(
                Array.isArray(frozen) && Object.isFrozen(frozen[0])
              ).toBeTruthy();

              return [];
            },
          },
        ],
      });

      expect(
        result.files.some(({ content }) => content.includes("x-route"))
      ).toBeFalsy();
      expect(Object.isFrozen(labels)).toBeFalsy();
      expect(Object.isFrozen(labels[0])).toBeFalsy();
    }
  );
});
