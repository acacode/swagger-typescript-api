import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type { MultipartPart } from "@remix-run/multipart-parser";
import { assert, describe, expect, it, vi } from "vitest";

import { generateApi, writeFiles } from "../../src/index.ts";
import type { JsonValue, Raw } from "../../src/ir.ts";
import type { ClientOptions, request } from "../../src/runtime/fetch.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { parts, transport } from "./transport.ts";

const multipart = "multipart/form-data";
const json = "application/json";
const text = { type: "string" };
const integer = { type: "integer" };
const letters = { enum: ["x", "y"] };
const constant = { const: "x" };
const array = (items: JsonValue) => ({ type: "array", items });

const form = (v: JsonValue) => ({
  type: "object",
  required: ["v"],
  properties: { v },
});

type Encoding = "default" | "json";

function operation(v: JsonValue, mode: Encoding = "json", definitions?: Raw) {
  const schema = { ...form(v), ...(definitions && { $defs: definitions }) };
  const encoding = { v: { contentType: json } };

  const content = {
    [multipart]: { schema, ...(mode === "json" && { encoding }) },
  };

  return { requestBody: { required: true, content } };
}

const file = (...bytes: number[]) =>
  new File([Uint8Array.from(bytes)], "raw.bin", { type: json });

const samples = {
  X: "x",
  Y: "y",
  One: 1,
  Truth: true,
  ObjectValue: { id: 1 },
  Nil: null,
  Byte: file(255),
  Double: file(195, 169),
};

const encoded = (value: string) => String(new TextEncoder().encode(value));

const payloads = new Map([
  [encoded('"x"'), "X"],
  [encoded('"y"'), "Y"],
  [encoded("1"), "One"],
  [encoded("true"), "Truth"],
  [encoded('{"id":1}'), "ObjectValue"],
  [encoded("null"), "Nil"],
  ["255", "Byte"],
  ["195,169", "Double"],
]);

function observe({ name, bytes, headers, filename }: MultipartPart) {
  const payload = payloads.get(String(bytes));
  assert.isDefined(payload, String(bytes));
  assert.strictEqual(name, "v");
  assert.strictEqual(headers["content-type"], json);
  assert.strictEqual(
    filename,
    payload === "Byte" || payload === "Double" ? "raw.bin" : undefined
  );

  return payload;
}

const declarations = {
  Raw: [{}, true],
  Bounded: [{ allOf: [{}, { maxLength: 1 }] }],
  Impossible: [
    false,
    { not: true },
    { not: {} },
    { allOf: [false] },
    { anyOf: [false, false] },
    { $ref: "#Never" },
  ],
  Constant: [
    constant,
    { ...text, ...constant },
    { $ref: "#Literal" },
    { allOf: [letters, constant] },
    { ...letters, not: { const: "y" } },
  ],
  Letters: [letters, { allOf: [{ $ref: "#Letters" }] }],
  Mixed: [{ enum: ["x", 1, true] }],
  Number: [{ const: 1 }],
  Flag: [{ enum: [true, false] }],
  Record: [{ const: { id: 1 } }],
  NullOnly: [{ const: null }],
} satisfies Record<string, JsonValue[]>;

const definitions = {
  Literal: { $anchor: "Literal", ...constant },
  Letters: { $anchor: "Letters", ...letters },
  Never: {
    $anchor: "Never",
    $ref: "#/paths/~1op0/post/requestBody/content/multipart~1form-data/schema/$defs/False",
  },
  False: false,
};

function cases() {
  const fields: { rule: string; repeated: boolean; value: JsonValue }[] =
    Object.entries(declarations).flatMap(([rule, schemas]) =>
      schemas.flatMap((value) => [
        { rule, repeated: false, value },
        { rule, repeated: true, value: array(value) },
      ])
    );

  for (const value of [
    { const: ["y", "x"] },
    {
      enum: [
        ["y", "x"],
        ["x", "y"],
      ],
    },
  ]) {
    fields.push({ rule: "Ordered", repeated: true, value });
  }

  return fields;
}

const initial = { input: "None", auth: false, sent: false, parts: [] };

describe("OpenAPI 3.1.2 multipart field assertions", () => {
  it("distinguishes JSON literals from files before authorisation", async () => {
    const fields = cases();

    const send = await transport(
      "3.1.2",
      fields.map(({ value }, index) =>
        operation(value, "json", index === 0 ? definitions : undefined)
      )
    );

    const trace: Observation[] = [{ action: "init", args: [], state: initial }];

    for (const [index, { rule, repeated }] of fields.entries()) {
      for (const [sample, first] of Object.entries(samples)) {
        const input = { rule, repeated, sample };
        const v = repeated ? [first, first === "y" ? "x" : first] : first;

        const { hooks, request } = await send(
          index,
          { body: { v } },
          "Invalid request body"
        );

        const fieldsSent = request ? await parts(request) : [];

        const state = {
          input: { Some: input },
          auth: hooks === "authorize,fetch",
          sent: request !== undefined,
          parts: fieldsSent.map(observe),
        };

        trace.push(
          { action: "send", args: [input], state },
          { action: "reset", args: [], state: initial }
        );
      }
    }

    await expect(checkAllTransitions("assertions", trace)).resolves.toBe(336);
  });

  it("discards alternatives excluded by an intersecting type", async () => {
    const send = await transport("3.1.2", [
      operation({ type: "array", anyOf: [text, array(integer)] }),
      operation({ type: ["string", "array"], allOf: [text] }),
      operation({ type: "integer", anyOf: [text, integer] }),
      operation({ type: "array", enum: [["x", 1], "x"] }),
    ]);

    for (const [index, v] of [[1, 2], "x", 1, ["x", 1]].entries()) {
      await expect(
        send(index, { body: { v: file(0) } }, "Invalid request body")
      ).resolves.toStrictEqual({ hooks: "" });
      const { request } = await send(index, { body: { v } });
      assert.isDefined(request);
      const actual = await parts(request);
      expect(
        actual.map((part) => [
          part.name,
          part.headers["content-type"],
          part.text,
        ])
      ).toStrictEqual(
        [v].flat().map((item) => ["v", json, JSON.stringify(item)])
      );
    }
  });

  // OAS 3.1.2, Encoding Object. The default part type follows items.
  // JSON Schema Validation §6.1.2 still constrains the complete array.
  it.each(["default", "json"] as const)(
    "uses the intersected item type with %s encoding",
    async (mode) => {
      const integers = array(integer);
      const choices = { enum: [[1], ["x"]] };

      const schemas = [
        { ...integers, ...choices },
        { allOf: [choices, integers] },
        { ...integers, oneOf: [{ const: ["x"] }, { const: [1] }] },
        { ...integers, oneOf: [array(text), { const: [1] }] },
        { ...integers, allOf: [{ items: { enum: ["x", 1] } }] },
        { ...array({ enum: [1, "x"], not: constant }), ...choices },
        { ...array({ anyOf: [integer, text] }), enum: [[1]] },
      ];

      const send = await transport(
        "3.1.2",
        schemas.map((schema) => operation(schema, mode))
      );

      for (const index of schemas.keys()) {
        for (const v of [["x"], [2]]) {
          await expect(
            send(index, { body: { v } }, "Invalid request body")
          ).resolves.toStrictEqual({ hooks: "" });
        }

        const { request } = await send(index, { body: { v: [1] } });
        assert.isDefined(request);
        const actual = await parts(request);
        expect(
          actual.map(({ name, bytes, headers, filename }) => [
            name,
            [...bytes],
            headers["content-type"],
            filename,
          ])
        ).toStrictEqual([
          ["v", [0x31], mode === "json" ? json : undefined, undefined],
        ]);
      }
    }
  );

  // OAS 3.1.2, Encoding multipart Media Types. Fetch cannot set
  // Content-Transfer-Encoding. A single field must also have known repetition.
  it.each([
    ["", { contentEncoding: "base64" }],
    ["/items", array({ ...letters, contentEncoding: "base64" })],
    ["", { ...array({}), contentEncoding: "base64" }],
    ["/allOf/0", { allOf: [{ contentEncoding: "base64" }, constant] }],
    ["", { enum: ["x", ["y"]] }],
    ["", { enum: [[1], ["x"]] }, "default"],
    ["/oneOf/1", { oneOf: [array(integer), { const: ["x"] }] }, "default"],
  ] satisfies [string, Raw, Encoding?][])(
    "diagnoses unsupported fields at v%s (#%#)",
    async (suffix, v, mode: Encoding = "json") => {
      const post = {
        ...operation(v, mode),
        responses: { 204: { description: "Sent" } },
      };

      const source = doc({ openapi: "3.1.2", paths: { "/p": { post } } });
      const result = await generateApi({ source });
      const pointer = `/paths/~1p/post/requestBody/content/multipart~1form-data/schema/properties/v${suffix}`;
      expect(result).toMatchObject({
        ok: false,
        diagnostics: [{ code: "INPUT_MULTIPART", source: { pointer } }],
      });
    }
  );

  it("validates a repeated literal in a multipart reply", async () => {
    const content = { [multipart]: { schema: form({ const: ["y", "x"] }) } };
    const responses = { 200: { description: "Letters", content } };
    const get = { tags: ["wire"], operationId: "read", responses };
    const source = doc({ openapi: "3.1.2", paths: { "/p": { get } } });
    const directory = await temporaryClientDirectory();
    await writeFiles(await pets({ source }), { directory });

    const { createClient } = await vi.importActual<{
      createClient: (options: ClientOptions) => {
        wire: { read: () => ReturnType<typeof request> };
      };
    }>(pathToFileURL(join(directory, "index.ts")).href);

    const reply = async (values: string[]) => {
      const body = new FormData();

      for (const value of values) {
        body.append("v", value);
      }

      const client = createClient({
        baseUrl: "https://wire.test",
        fetch: async () => await Promise.resolve(new Response(body)),
      });

      const { body: result } = await client.wire.read();

      return result;
    };

    await expect(reply(["y", "x"])).resolves.toStrictEqual({
      kind: "decoded",
      data: { v: ["y", "x"] },
      contentType: multipart,
    });
    await expect(reply(["x", "y"])).resolves.toMatchObject({ kind: "invalid" });
  });
});
