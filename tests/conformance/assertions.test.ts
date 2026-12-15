import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type { MultipartPart } from "@remix-run/multipart-parser";
import { assert, describe, expect, it, vi } from "vitest";

import { generateApi, writeFiles } from "../../src/index.ts";
import type { JsonValue, Raw } from "../../src/ir.ts";
import type { request } from "../../src/runtime/fetch.ts";
import type { ClientOptions } from "../../src/runtime/types.ts";
import { doc, pets, schemaVersions } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
import type { ExpectedIssue, ValidationCheck } from "./issues.ts";
import { validationIssues, invalidType } from "./issues.ts";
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

type Sample = (typeof samples)[keyof typeof samples];

type Value = Sample | Sample[];

type Inspect = (value: Value) => ValidationCheck;

const literal = (...values: JsonValue[]): ExpectedIssue => ({
  code: "invalid_value",
  path: [],
  values,
});

const union = (...errors: ExpectedIssue[][]): ExpectedIssue => ({
  code: "invalid_union",
  path: [],
  errors,
});

// Each union branch reports paths relative to its own value.
const at = (key: string | number, ...issues: ExpectedIssue[]) =>
  issues.map((issue) => ({ ...issue, path: [key, ...issue.path] }));

const field = (...issues: ExpectedIssue[]) =>
  validationIssues(...at("v", ...issues));

function perItem(failure: (value: Sample) => ExpectedIssue[]): Inspect {
  return (v) =>
    Array.isArray(v)
      ? field(...v.flatMap((item, index) => at(index, ...failure(item))))
      : field(...failure(v));
}

const unlessAccepted = (accepted: Sample[], issue: ExpectedIssue) =>
  perItem((value) => (accepted.includes(value) ? [] : [issue]));

const needsBlob = invalidType("Blob");
const blob = (value: Sample) => (value instanceof File ? [] : [needsBlob]);

const never = invalidType("never");
const empty = { code: "too_big" as const, path: ["v"], maximum: 0 };
const x = literal("x");
const one = literal(1);

const constantIssues = (value: Sample) => (value === "x" ? [] : [x]);

const declarations = [
  ["Raw", [{}, true], perItem(blob)],
  [
    "Bounded",
    [{ allOf: [{}, { maxLength: 1 }] }],
    perItem((value) => {
      if (!(value instanceof File)) {
        return [needsBlob, needsBlob];
      }

      return value.size > 1 ? [{ code: "custom", path: [] }] : [];
    }),
  ],
  // A directly impossible field rules out the required object. Impossible
  // items instead limit the array to zero entries.
  [
    "Impossible",
    [false, { not: true }, { not: {} }, { allOf: [false] }],
    (v) => validationIssues(Array.isArray(v) ? empty : never),
  ],
  [
    "Impossible",
    [{ anyOf: [false, false] }],
    perItem((value) => [...blob(value), union([never], [never])]),
  ],
  [
    "Impossible",
    [{ $ref: "#Never" }],
    perItem((value) => [...blob(value), never]),
  ],
  [
    "Constant",
    [
      constant,
      { ...text, ...constant },
      { $ref: "#Literal" },
      { ...letters, not: { const: "y" } },
    ],
    perItem(constantIssues),
  ],
  [
    "Constant",
    [{ allOf: [letters, constant] }],
    perItem((value) =>
      value === "x" || value === "y"
        ? constantIssues(value)
        : [literal("x", "y"), x]
    ),
  ],
  [
    "Letters",
    [letters, { allOf: [{ $ref: "#Letters" }] }],
    unlessAccepted(["x", "y"], literal("x", "y")),
  ],
  [
    "Mixed",
    [{ enum: ["x", 1, true] }],
    unlessAccepted(["x", 1, true], union([x], [one], [literal(true)])),
  ],
  ["Number", [{ const: 1 }], unlessAccepted([1], one)],
  [
    "Flag",
    [{ enum: [true, false] }],
    unlessAccepted([true, false], union([literal(true)], [literal(false)])),
  ],
  [
    "Record",
    [{ const: { id: 1 } }],
    unlessAccepted([samples.ObjectValue], invalidType("object")),
  ],
  ["NullOnly", [{ const: null }], unlessAccepted([null], literal(null))],
] satisfies [string, JsonValue[], Inspect][];

const definitions = {
  Literal: { $anchor: "Literal", ...constant },
  Letters: { $anchor: "Letters", ...letters },
  Never: {
    $anchor: "Never",
    $ref: "#/paths/~1op0/post/requestBody/content/multipart~1form-data/schema/$defs/False",
  },
  False: false,
};

// A tuple literal constrains the whole array. Report only the mismatched
// positions in each alternative, including the second x in [x, x].
const tuple = (v: Value, expected: string[]) =>
  expected.flatMap((item, index) =>
    Array.isArray(v) && v[index] === item ? [] : at(index, literal(item))
  );

function cases() {
  const fields = declarations.flatMap(([rule, schemas, inspect]) =>
    schemas.flatMap((value) => [
      { rule, repeated: false, value, inspect },
      { rule, repeated: true, value: array(value), inspect },
    ])
  );

  const first = ["y", "x"];
  const last = ["x", "y"];

  return [
    ...fields,
    {
      rule: "Ordered",
      repeated: true,
      value: { const: first },
      inspect: (v: Value) => field(...tuple(v, first)),
    },
    {
      rule: "EitherOrder",
      repeated: true,
      value: { enum: [first, last] },
      inspect: (v: Value) => field(union(tuple(v, first), tuple(v, last))),
    },
  ];
}

function* inputs(repeated: boolean) {
  const entries = Object.entries(samples);

  for (const [first, value] of entries) {
    if (repeated) {
      for (const [second, item] of entries) {
        yield { first, second: { Some: second }, v: [value, item] };
      }
    } else {
      yield { first, second: "None", v: value };
    }
  }
}

const initial = { input: "None", auth: false, sent: false, parts: [] };

describe.each(schemaVersions)("Multipart assertions in %s", (openapi) => {
  it("distinguishes JSON literals from files before authorisation", async () => {
    const fields = cases();

    const send = await transport(
      openapi,
      fields.map(({ value }, index) =>
        operation(value, "json", index === 0 ? definitions : undefined)
      )
    );

    const trace: Observation[] = [{ action: "init", args: [], state: initial }];

    expect(fields).toHaveLength(44);

    for (const [index, { rule, repeated, inspect }] of fields.entries()) {
      for (const { first, second, v } of inputs(repeated)) {
        const input = { rule, first, second };

        const { hooks, request } = await send(
          index,
          { body: { v } },
          "Invalid request body",
          inspect(v)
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

    expect(trace).toHaveLength(1 + 2 * 1640);
    await expect(checkAllTransitions("assertions", trace)).resolves.toBe(1696);
  });

  it("discards alternatives excluded by an intersecting type", async () => {
    const list = invalidType("array");
    const string = invalidType("string");
    const number = invalidType("number");
    const either = union([string], [list]);

    const examples = [
      [
        { type: "array", anyOf: [text, array(integer)] },
        [1, 2],
        field(either, list),
      ],
      [
        { type: ["string", "array"], allOf: [text] },
        "x",
        field(string, either),
      ],
      [
        { type: "integer", anyOf: [text, integer] },
        1,
        field(union([string], [number]), number),
      ],
      [
        { type: "array", enum: [["x", 1], "x"] },
        ["x", 1],
        field(union([invalidType("tuple")], [x]), list),
      ],
    ] satisfies [JsonValue, JsonValue, ValidationCheck][];

    const send = await transport(
      openapi,
      examples.map(([schema]) => operation(schema))
    );

    for (const [index, [, v, inspect]] of examples.entries()) {
      await expect(
        send(index, { body: { v: file(0) } }, "Invalid request body", inspect)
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

      const number = field(invalidType("number", 0));
      const single = field(...at(0, one));
      const alternatives = union(at(0, one), at(0, x));
      const either = field(alternatives);

      // The last two columns describe the failures for ["x"] and [2].
      const schemas = [
        [{ ...integers, ...choices }, number, either],
        [{ allOf: [choices, integers] }, number, either],
        [
          { ...integers, oneOf: [{ const: ["x"] }, { const: [1] }] },
          number,
          field(union(at(0, x), at(0, one))),
        ],
        [
          { ...integers, oneOf: [array(text), { const: [1] }] },
          number,
          field(union([invalidType("string", 0)], at(0, one))),
        ],
        [
          { ...integers, allOf: [{ items: { enum: ["x", 1] } }] },
          number,
          field(...at(0, literal("x", 1))),
        ],
        [
          { ...array({ enum: [1, "x"], not: constant }), ...choices },
          single,
          field(alternatives, ...at(0, one)),
        ],
        [{ ...array({ anyOf: [integer, text] }), enum: [[1]] }, single, single],
      ] satisfies [JsonValue, ValidationCheck, ValidationCheck][];

      const send = await transport(
        openapi,
        schemas.map(([schema]) => operation(schema, mode))
      );

      for (const [index, [, badText, badNumber]] of schemas.entries()) {
        for (const [v, inspect] of [
          [["x"], badText],
          [[2], badNumber],
        ] as const) {
          await expect(
            send(index, { body: { v } }, "Invalid request body", inspect)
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

      const source = doc({ openapi, paths: { "/p": { post } } });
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
    const source = doc({ openapi, paths: { "/p": { get } } });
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
