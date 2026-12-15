import { assert, describe, expect, it } from "vitest";

import { generateApi } from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import { doc, schemaVersions } from "../support.ts";
import type { ExpectedIssue } from "./issues.ts";
import { validationIssues, invalidType, objectUnion } from "./issues.ts";
import { parts, transport } from "./transport.ts";

const multipart = "multipart/form-data";
const branch = (key: "then" | "else", schema: Raw) => ({ [key]: schema });
const text = { type: "string" };
const list = { type: "array", items: text };
const integer = { type: "integer" };
const json = { contentType: "application/json" };

const record = {
  type: "object",
  properties: { id: integer },
  required: ["id"],
};

const choice = { oneOf: [text, record] };
const items = { oneOf: [text, integer] };

function operation(schema: Raw, encoding: Raw) {
  const content = { [multipart]: { schema, encoding } };

  return { requestBody: { required: true, content } };
}

function alternatives(path: (string | number)[], other: ExpectedIssue) {
  return validationIssues({
    code: "invalid_union",
    path,
    errors: [[invalidType("string")], [other]],
  });
}

function part(name: string, value: string, type?: string) {
  return {
    headers: {
      "content-disposition": `form-data; name="${name}"`,
      ...(type !== undefined && { "content-type": type }),
    },
    bytes: new TextEncoder().encode(value),
  };
}

async function observe({
  request,
  hooks,
}: {
  request?: Request;
  hooks: string;
}) {
  expect(hooks).toBe("authorize,fetch");
  assert.isDefined(request);

  const fields = await parts(request);

  return fields.map(({ headers, bytes }) => ({
    headers: { ...headers },
    bytes: new Uint8Array(bytes),
  }));
}

describe.each(schemaVersions)("Multipart properties in %s", (openapi) => {
  it("follows conditional and dependent declarations through references", async () => {
    const schema = {
      type: "object",
      if: { required: ["tag"] },
      ...branch("then", { properties: { v: list }, required: ["v"] }),
      else: { properties: { w: { $ref: "#Strings" } }, required: ["w"] },
      dependentSchemas: { tag: { $ref: "#Extra" } },
      $defs: {
        Strings: { $anchor: "Strings", ...list },
        Extra: {
          $anchor: "Extra",
          properties: { x: integer },
          required: ["x"],
        },
      },
    };

    const send = await transport(openapi, [
      operation(schema, { v: { style: "form" }, w: json, x: json }),
    ]);

    for (const [body, inspect] of [
      [
        { tag: "yes", v: ["a"] },
        validationIssues(objectUnion(invalidType("number", "x"))),
      ],
      [
        { tag: "yes", v: [1], x: 0 },
        validationIssues(objectUnion(invalidType("string", "v", 0))),
      ],
      [
        { w: [1] },
        validationIssues(objectUnion(invalidType("string", "w", 0))),
      ],
    ] as const) {
      await expect(
        send(0, { body }, "Invalid request body", inspect)
      ).resolves.toStrictEqual({ hooks: "" });
    }

    const body = { tag: "yes", v: ["a&b", "水"], x: 0 };
    await expect(observe(await send(0, { body }))).resolves.toStrictEqual([
      part("tag", "yes"),
      part("v", "a&b"),
      part("v", "水"),
      part("x", "0", "application/json"),
    ]);

    const other = await send(0, { body: { w: ["a", "b"] } });
    await expect(observe(other)).resolves.toStrictEqual([
      part("w", '"a"', "application/json"),
      part("w", '"b"', "application/json"),
    ]);
  });

  it("keeps the fallback for fields outside a conditional declaration", async () => {
    const schema = {
      type: "object",
      properties: { tag: text },
      additionalProperties: integer,
      if: { required: ["tag"] },
      ...branch("then", {
        properties: { v: integer },
        additionalProperties: text,
      }),
    };

    const send = await transport(openapi, [operation(schema, { v: json })]);
    const result = await send(0, { body: { other: 12 } });
    await expect(observe(result)).resolves.toStrictEqual([part("other", "12")]);
  });
});

describe("Multipart JSON alternatives", () => {
  it.each(["3.0.4", ...schemaVersions] as const)(
    "serialises one part per outer array item in OpenAPI %s",
    async (version) => {
      const type = "application/vnd.list+json";
      const file = version === "3.0.4" ? { ...text, format: "binary" } : {};

      const schema = {
        type: "object",
        required: ["v", "w"],
        properties: { v: choice, w: { type: "array", items }, file },
      };

      const send = await transport(version, [
        operation(schema, { v: json, w: { contentType: type }, file: json }),
      ]);

      for (const [body, inspect] of [
        [{ v: true, w: [1] }, alternatives(["v"], invalidType("object"))],
        [
          { v: "a", w: [1, false] },
          alternatives(["w", 1], invalidType("number")),
        ],
        [
          { v: "a", w: [1], file: "text" },
          validationIssues(invalidType("Blob", "file")),
        ],
        [
          { v: { id: 1, toJSON: () => ({}) }, w: [1] },
          alternatives(["v"], invalidType("number", "id")),
        ],
      ] as const) {
        await expect(
          send(0, { body }, "Invalid request body", inspect)
        ).resolves.toStrictEqual({ hooks: "" });
      }

      await expect(
        send(
          0,
          { body: { v: "a", w: [] } },
          "Expected at least one multipart value for w"
        )
      ).resolves.toStrictEqual({ hooks: "" });

      const body = { v: { id: 1 }, w: ["2", 2, "水", 2] };
      await expect(observe(await send(0, { body }))).resolves.toStrictEqual([
        part("v", '{"id":1}', "application/json"),
        part("w", '"2"', type),
        part("w", "2", type),
        part("w", '"水"', type),
        part("w", "2", type),
      ]);

      const raw = new File(['{ "id": 1 }'], "data.json");
      const other = await send(0, { body: { v: "text", w: [0], file: raw } });
      await expect(observe(other)).resolves.toStrictEqual([
        part("v", '"text"', "application/json"),
        part("w", "0", type),
        {
          headers: {
            "content-disposition":
              'form-data; name="file"; filename="data.json"',
            "content-type": "application/json",
          },
          bytes: new TextEncoder().encode('{ "id": 1 }'),
        },
      ]);
    }
  );

  it("ignores request-only JSON encoding on a multipart response", async () => {
    const schema = { type: "object", properties: { v: choice } };
    const content = { [multipart]: { schema, encoding: { v: json } } };
    const responses = { 200: { description: "Result", content } };
    const post = { requestBody: { content }, responses };
    const source = doc({ openapi: "3.1.2", paths: { "/send": { post } } });
    const result = await generateApi({ source });

    expect(result.diagnostics).toMatchObject([
      {
        code: "INPUT_MULTIPART",
        source: {
          pointer:
            "/paths/~1send/post/responses/200/content/multipart~1form-data/schema/properties/v/oneOf/1",
        },
      },
    ]);
  });
});
