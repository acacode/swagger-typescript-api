import type { MultipartPart } from "@remix-run/multipart-parser";
import { assert, describe, expect, it } from "vitest";

import * as Sta from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import { mark } from "../diagnostics.ts";
import { doc, schemaVersions } from "../support.ts";
import { call, formCall, partLiteral } from "./client.ts";
import type { PartValue } from "./client.ts";
import { validationIssues, invalidType } from "./issues.ts";
import type { Observation } from "./trace.ts";
import { checkAllTransitions } from "./trace.ts";
import { modelTransport, parts, transport } from "./transport.ts";

const media = "multipart/form-data";
const integer = { type: "integer" };

const record = {
  type: "object",
  properties: { id: integer },
  required: ["id"],
};

const array = (items: Raw) => ({ type: "array", items });
const binary = new Uint8Array([255, 0, 13, 10]);
const other = new Uint8Array([0, 128]);

const names = {
  Named: "n",
  Numeric: "i",
  Upload: "b",
  Structured: "p",
  Twice: "pq",
  NamedMatch: "pn",
  Other: "x",
};

const samples = {
  Integer: [0, -7],
  Record0: [{ id: 0 }, { id: 2 }],
  Record1: [{ id: 1 }, { id: 2 }],
  Record4: [{ id: 4 }, { id: 2 }],
  File: [new File([binary], "a.bin"), new File([other], "b.bin")],
  Text: ["one", "two"],
};

const multiplicities = [false, true];

function* submissions() {
  for (const [key, name] of Object.entries(names)) {
    for (const [sample, values] of Object.entries(samples)) {
      for (const pair of multiplicities) {
        const value = pair ? values : values[0];
        assert.isDefined(value);
        yield { key, name, sample, pair, value };
      }
    }
  }
}

function operations(repeated: boolean) {
  const field = (value: Raw) => (repeated ? array(value) : value);

  const constrained = (constraint: Raw) =>
    field({ ...record, properties: { id: { ...integer, ...constraint } } });

  const rules = {
    type: "object",
    properties: { n: field(integer), pn: constrained({ multipleOf: 2 }) },
    patternProperties: {
      "^i": field(integer),
      "^p": constrained({ minimum: 1 }),
      q$: constrained({ maximum: 2 }),
      "^b": field({}),
    },
  };

  const anchor = repeated ? "Lists" : "Values";

  return [
    {
      scope: "Local",
      repeated,
      schema: { ...rules, additionalProperties: field(integer) },
    },
    {
      scope: "Remaining",
      repeated,
      schema: { ...rules, unevaluatedProperties: field({}) },
    },
    {
      scope: "Referenced",
      repeated,
      schema: {
        type: "object",
        $defs: { rules: { ...rules, $anchor: anchor } },
        allOf: [{ $ref: `#${anchor}` }],
        unevaluatedProperties: field(record),
      },
    },
  ];
}

function operation(schema: Raw) {
  return { requestBody: { required: true, content: { [media]: { schema } } } };
}

function fieldType(name: string, scope: string) {
  if (name === "n" || name === "i" || (name === "x" && scope === "Local")) {
    return "number";
  }

  if (name === "b" || (name === "x" && scope === "Remaining")) {
    return "Blob";
  }

  return "object";
}

// Each record sample violates at most one rule. The second id is always 2.
const constraints = {
  Record0: { code: "too_small", minimum: 1, inclusive: true },
  Record1: { code: "not_multiple_of", divisor: 2 },
  Record4: { code: "too_big", maximum: 2, inclusive: true },
} as const;

function inspect(
  { scope, repeated }: ReturnType<typeof operations>[number],
  name: string,
  sample: string,
  pair: boolean
) {
  const below = sample === "Record0" && name.startsWith("p");
  const odd = sample === "Record1" && name === "pn";
  const above = sample === "Record4" && name === "pq";

  if (repeated === pair && (below || odd || above)) {
    const path = repeated ? [name, 0, "id"] : [name, "id"];

    return validationIssues({ ...constraints[sample], path });
  }

  const expected = repeated && !pair ? "array" : fieldType(name, scope);

  const issues =
    repeated && pair
      ? [invalidType(expected, name, 0), invalidType(expected, name, 1)]
      : [invalidType(expected, name)];

  // Both matching schemas report a shape mismatch independently.
  return name === "pq" || name === "pn"
    ? validationIssues(...issues, ...issues)
    : validationIssues(...issues);
}

const id = (bytes: Uint8Array, filename?: string) =>
  JSON.stringify([filename, ...bytes]);

const text = (value: string) => id(new TextEncoder().encode(value));

const payloads = new Map([
  [text("0"), "Zero"],
  [text("-7"), "Negative"],
  [text('{"id":0}'), "Id0"],
  [text('{"id":1}'), "Id1"],
  [text('{"id":2}'), "Id2"],
  [text('{"id":4}'), "Id4"],
  [id(binary, "a.bin"), "FirstFile"],
  [id(other, "b.bin"), "SecondFile"],
  [text("one"), "FirstText"],
  [text("two"), "SecondText"],
]);

const types = new Map([
  [undefined, "Plain"],
  ["application/json", "Json"],
  ["application/octet-stream", "Octets"],
]);

function observe({ name, bytes, filename, headers }: MultipartPart) {
  const key = Object.entries(names).find(([, value]) => name === value)?.[0];

  const payload = payloads.get(id(bytes, filename));
  const header = types.get(headers["content-type"]);
  assert.isDefined(key, name);
  assert.isDefined(payload, id(bytes, filename));
  assert.isDefined(header, headers["content-type"]);

  return [key, payload, header];
}

const transfer = { type: "string", contentEncoding: "base64" };

function fieldCall(
  index: number,
  { name, sample, value }: { name: string; sample: string; value: PartValue },
  repeated: boolean,
  reject: boolean
) {
  const body = { [name]: value };

  if (!reject) {
    return formCall(index, body);
  }

  // When both items have the wrong type, TypeScript reports each one.
  const key = `[${JSON.stringify(name)}]`;

  if (repeated && Array.isArray(value)) {
    const items = value.map((item) => mark(2322, partLiteral(item)));

    return call(`wire.op${index}`, `{body: {${key}: [${items.join(", ")}]}}`);
  }

  if (repeated && sample.startsWith("Record")) {
    return formCall(index, body, [2353, '"id"']);
  }

  return formCall(index, body, [2322, key]);
}

const initial = { input: "None", auth: false, sent: false, parts: [] };

describe.each(schemaVersions)("Multipart field schemas in %s", (openapi) => {
  it(
    "checks names, codecs, repeated parts and validation before authorisation",
    { timeout: 60_000 },
    async () => {
      const cases = multiplicities.flatMap(operations);

      const calls = new Set<string>();

      const { send, check } = await modelTransport(
        openapi,
        cases.map(({ schema }) => operation(schema))
      );

      const events: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      for (const [index, entry] of cases.entries()) {
        const { scope, repeated } = entry;

        for (const submission of submissions()) {
          const { key, name, sample, pair, value } = submission;
          const input = { scope, key, repeated, sample, pair };
          const body = { [name]: value };

          const { hooks, request } = await send(
            index,
            { body },
            "Invalid request body",
            inspect(entry, name, sample, pair)
          );

          const fields = request ? await parts(request) : [];

          // Named fields retain their own types even with an open index.
          // Numeric bounds on id and regex membership are runtime checks.
          if (request || key === "Named" || key === "NamedMatch") {
            const correct =
              key === "Named"
                ? sample === "Integer"
                : sample.startsWith("Record");

            const reject = !request && (pair !== repeated || !correct);
            calls.add(fieldCall(index, submission, repeated, reject));
          }

          const state = {
            input: { Some: input },
            auth: hooks === "authorize,fetch",
            sent: request !== undefined,
            parts: fields.map(observe),
          };

          events.push(
            { action: "run", args: [input], state },
            { action: "reset", args: [], state: initial }
          );
        }
      }

      await expect(checkAllTransitions("fields", events)).resolves.toBe(1008);
      await check([...calls].join("\n"));
    }
  );

  it("resolves only applicable rules, rejecting ambiguous codecs before auth", async () => {
    const rules = [
      {
        allOf: [{ additionalProperties: true }],
        unevaluatedProperties: record,
      },
      {
        allOf: [{ properties: { n: {} } }, { additionalProperties: integer }],
      },
      {
        patternProperties: {
          "[": { type: "string", contentEncoding: "base64" },
          "^p": { type: ["object", "null"] },
          i$: { type: ["integer", "null"] },
        },
        additionalProperties: array(integer),
      },
    ];

    const send = await transport(
      openapi,
      rules.map((rule) => operation({ type: "object", ...rule }))
    );

    // null satisfies both patterns, but neither codec can be chosen safely.
    await expect(
      send(
        2,
        { body: { pi: null } },
        "Conflicting multipart representations for pi"
      )
    ).resolves.toStrictEqual({ hooks: "" });

    const calls = [
      { body: { x: "one" }, expected: [["Other", "FirstText", "Plain"]] },
      { body: { n: 0 }, expected: [["Named", "Zero", "Plain"]] },
      {
        body: { p: { id: 1 }, i: -7, x: [0, -7] },
        expected: [
          ["Structured", "Id1", "Json"],
          ["Numeric", "Negative", "Plain"],
          ["Other", "Zero", "Plain"],
          ["Other", "Negative", "Plain"],
        ],
      },
    ];

    for (const [index, { body, expected }] of calls.entries()) {
      const { request } = await send(index, { body });
      assert.isDefined(request, JSON.stringify(body));
      const actual = await parts(request);
      expect(actual.map(observe)).toStrictEqual(expected);
    }
  });

  // Unsupported transfers are a client restriction. OAS 3.1.2, Encoding
  // multipart Media Types equates contentEncoding with Content-Transfer-Encoding.
  // A raw dictionary must not turn a typed field into e.g. number & Blob.
  it.each([
    ["patternProperties/v", { patternProperties: { v: transfer } }],
    ["unevaluatedProperties", { unevaluatedProperties: transfer }],
    [
      "patternProperties/n",
      { properties: { n: integer }, patternProperties: { n: {} } },
    ],
    [
      "patternProperties/n/items",
      {
        properties: { n: array(integer) },
        patternProperties: { n: array({}) },
      },
    ],
    [
      "allOf/0/additionalProperties",
      { properties: { n: array({}) }, allOf: [{ additionalProperties: {} }] },
    ],
  ] satisfies [string, Raw][])(
    "diagnoses an unsupported representation at %s",
    async (path, rules) => {
      const schema = { type: "object", ...rules };

      const post = {
        ...operation(schema),
        responses: { 204: { description: "Done" } },
      };

      const source = doc({ openapi, paths: { "/p": { post } } });
      const result = await Sta.generate({ source });
      const pointer = `/paths/~1p/post/requestBody/content/multipart~1form-data/schema/${path}`;
      expect(result).toMatchObject({
        ok: false,
        diagnostics: [{ code: "INPUT_MULTIPART", source: { pointer } }],
      });
    }
  );
});
