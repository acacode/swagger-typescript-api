import { describe, expect, it } from "vitest";

import * as Sta from "../../src/index.ts";
import { compileConsumer, consumerDiagnostics } from "../consumer.ts";
import { contents, doc, pets } from "../support.ts";
import { javascript } from "./javascript.ts";

const wide = { type: "integer", format: "int64" };
const flags = { encoding: "text" };

const source = doc({
  openapi: "3.1.0",
  components: {
    schemas: {
      Counter: wide,
      Packet: {
        type: "object",
        required: ["sequence", "flags", "bytes", "ratio", "id"],
        properties: {
          sequence: { $ref: "#/components/schemas/Counter" },
          flags: { type: "array", items: { type: "boolean", "x-api": flags } },
          bytes: { type: "string", format: "byte" },
          ratio: { type: "number" },
          id: { type: "integer", format: "int32" },
        },
      },
    },
  },
  paths: {
    "/push": {
      post: {
        operationId: "push",
        parameters: [{ name: "offset", in: "query", schema: wide }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/Packet" },
            },
          },
        },
        responses: {
          "200": {
            description: "Done",
            content: { "application/json": { schema: wide } },
          },
        },
      },
    },
  },
});

describe("Custom transport types", () => {
  it("projects scalar types by direction, format, source and schema metadata", async () => {
    const seen: Sta.ScalarView[] = [];

    const result = await pets({
      client: false,
      source,
      plugins: [
        {
          name: "transport",
          mapScalar(s) {
            seen.push(s);

            if (s.defaultType === "bigint") {
              return s.direction === "input" ? "number" : "string";
            }

            if (s.schema["x-api"] !== undefined) {
              return "string";
            }

            if (s.format === "byte") {
              return "Blob";
            }

            return s.source.pointer.endsWith("/ratio") ? "boolean" : undefined;
          },
        },
        {
          name: "second",
          mapScalar: (s) => (s.type === "integer" ? "bigint" : undefined),
        },
      ],
    });

    const item = seen.find((s) => s.type === "boolean");
    expect(item).toMatchObject({
      client: false,
      defaultType: "boolean",
      schema: { "x-api": flags },
    });
    expect(Object.isFrozen(item?.schema["x-api"])).toBeTruthy();
    expect(Object.isFrozen(flags)).toBeFalsy();
    await compileConsumer(
      result,
      `
      type In = Assert<Equal<api.CounterInput,number>>;
      type Out = Assert<Equal<api.Counter,string>>;
      type Item = Assert<Equal<api.Packet["flags"],string[]>>;
      type Bytes = Assert<Equal<api.Packet["bytes"],Blob>>;
      type Ratio = Assert<Equal<api.Packet["ratio"],boolean>>;
      type Id = Assert<Equal<api.Packet["id"],bigint>>;
      type Offset = Assert<Equal<Required<api.PushInput>["query"]["offset"],number|undefined>>;
      type Body = Assert<Equal<api.PushInput["body"]["sequence"],number>>;
      type Reply = Assert<Equal<Extract<api.PushResult["body"], {kind:"decoded"}>["data"],string>>;
    `
    );
  });

  it("replaces whole schemas before scalar mapping in standalone contracts", async () => {
    const custom = doc({
      openapi: "3.1.0",
      paths: {},
      components: {
        schemas: {
          OptionsBag: { type: "object" },
          Records: {
            type: "object",
            required: ["meta", "items", "tag"],
            properties: {
              meta: { $ref: "#/components/schemas/OptionsBag" },
              items: { type: "array", items: { type: "boolean" } },
              tag: { type: "string", format: "custom" },
            },
          },
          Label: { type: "string", enum: ["a", "b"] },
        },
      },
    });

    const plugins: Sta.Plugin[] = [
      {
        name: "replace",
        mapSchema({ schema, source: location, direction }) {
          if (
            schema["type"] === "object" &&
            schema["properties"] === undefined
          ) {
            return "object";
          }

          if (schema["type"] === "array" && direction === "input") {
            return { from: "@app/records", name: "Records" };
          }

          if (location.pointer.endsWith("/Label")) {
            return "string";
          }

          return schema["format"] === "custom" ? "number" : undefined;
        },
        mapScalar: () => "unknown",
      },
    ];

    const result = await pets({ source: custom, client: false, plugins });

    const issues = await consumerDiagnostics(
      result,
      `
      type Bag = Assert<Equal<api.Records["meta"],object>>;
      type Items = Assert<Equal<api.Records["items"],unknown[]>>;
      type Incoming = Assert<Equal<api.RecordsInput["items"],string[]>>;
      type Tag = Assert<Equal<api.Records["tag"],number>>;
      type Label = Assert<Equal<api.Label,string>>;
    `,
      'declare module "@app/records" { export type Records = string[]; }'
    );

    expect(issues).toStrictEqual([]);

    const client = await pets({ source: custom, plugins });

    expect(contents(client, "contracts.ts")).toContain("export const Label");
    expect(contents(client, "contracts.ts")).not.toContain("@app/records");
  });

  it("matches individual references and replaces nullability only for whole schemas", async () => {
    const ref = { $ref: "#/components/schemas/Code" };
    const nullable = { type: ["string", "null"] };

    const result = await pets({
      client: false,
      source: doc({
        openapi: "3.1.0",
        paths: {},
        components: {
          schemas: {
            Code: nullable,
            Pair: {
              type: "object",
              required: ["left", "right", "label"],
              properties: { left: ref, right: ref, label: nullable },
            },
          },
        },
      }),
      plugins: [
        {
          name: "per-field",
          mapSchema({ schema, source: location }) {
            if (
              schema["$ref"] === ref.$ref &&
              location.pointer.endsWith("/left")
            ) {
              return "number";
            }

            return location.pointer.endsWith("/label") ? "boolean" : undefined;
          },
        },
        {
          name: "defaults",
          mapSchema: (s) =>
            s.source.pointer.endsWith("/label") ? "unknown" : undefined,
          mapScalar: () => "bigint",
        },
      ],
    });

    const issues = await consumerDiagnostics(
      result,
      `
      type Left = Assert<Equal<api.Pair["left"],number>>;
      type Right = Assert<Equal<api.Pair["right"],bigint|null>>;
      type Label = Assert<Equal<api.Pair["label"],boolean>>;
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("rejects invalid and asynchronous schema overrides at the source", async () => {
    for (const [mapSchema, code] of [
      [() => "invalid", "PLUGIN_SCHEMA"],
      [async () => await Promise.resolve("boolean"), "PLUGIN_ERROR"],
    ] as const) {
      const options = {
        source,
        client: false,
        plugins: [{ name: "invalid", mapSchema }],
      };

      const result = await javascript.generate(options);

      expect(result.diagnostics.at(-1)).toMatchObject({
        code,
        source: { pointer: "/paths/~1push/post/parameters/0/schema" },
      });
      expect(result).not.toHaveProperty("files");
    }
  });

  it("keeps incompatible primitive projections out of Fetch clients", async () => {
    const result = await Sta.generate({
      source,
      plugins: [
        {
          name: "unsafe",
          mapScalar: (s) => (s.defaultType === "bigint" ? "number" : undefined),
        },
      ],
    });

    expect(result.ok).toBeFalsy();
    expect(result.diagnostics.at(-1)).toMatchObject({
      code: "PLUGIN_SCALAR",
      source: { pointer: "/paths/~1push/post/parameters/0/schema" },
    });

    const safe = await pets({
      source,
      plugins: [
        {
          name: "defaults",
          mapScalar: (s) => (s.client ? s.defaultType : undefined),
        },
      ],
    });

    expect(contents(safe, "contracts.ts")).toContain("type Counter = bigint");
  });

  it("rejects unrecognised standalone projections", async () => {
    const options = {
      source,
      client: false,
      plugins: [{ name: "invalid", mapScalar: () => "Date; invalid" }],
    };

    const result = await javascript.generate(options);
    expect(result.diagnostics.at(-1)?.code).toBe("PLUGIN_SCALAR");
    expect(result).not.toHaveProperty("files");
  });
});

describe("Per-model enum styles", () => {
  it("applies the first proposal after naming and reports the effective style", async () => {
    const views: Sta.EnumView[] = [];
    const models: Sta.ModelView[] = [];

    const result = await pets({
      client: false,
      enumStyle: "union",
      source: doc({
        openapi: "3.1.0",
        paths: {},
        components: {
          schemas: {
            Status: { type: "string", enum: ["live", "done"] },
            Other: { enum: [1, 2] },
            Nullable: { enum: ["live", null] },
            Packet: { type: "object", properties: { size: { enum: [2, 4] } } },
          },
        },
      }),
      plugins: [
        {
          name: "policy",
          proposeName: (s) =>
            s.suggested === "Status" ? "Renamed" : undefined,
          selectEnumStyle(view) {
            views.push(view);

            if (view.inline) {
              return "const";
            }

            return view.name === "Other" ? undefined : "enum";
          },
          emitExtra(view) {
            models.push(...view.models);

            return [];
          },
        },
        {
          name: "fallback",
          selectEnumStyle: (s) => (s.name === "Other" ? undefined : "union"),
        },
      ],
    });

    expect(views.find((v) => v.name === "Renamed")).toMatchObject({
      suggested: "union",
      direction: "both",
      inline: false,
    });
    expect(
      views.every((v) => Object.isFrozen(v) && Object.isFrozen(v.source))
    ).toBeTruthy();
    expect(
      Object.fromEntries(models.map((m) => [m.name, m.enumStyle]))
    ).toMatchObject({ Renamed: "enum", Nullable: "const", Other: "union" });
    const inline = views.find((v) => v.inline);
    expect(contents(result)).toContain(`export const ${inline?.name} =`);
    await compileConsumer(
      result,
      `
      const live: api.Renamed = api.Renamed.Live;
      type Other = Assert<Equal<api.Other,1|2>>;
      type Nullable = Assert<Equal<api.Nullable,"live"|null>>;
    `
    );
  });
});
