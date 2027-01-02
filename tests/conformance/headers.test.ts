import { assert, describe, expect, it } from "vitest";

import type { JsonValue, Raw } from "../../src/ir.ts";
import { schemaVersions } from "../support.ts";
import { call } from "./client.ts";
import { validationIssues } from "./issues.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { transport } from "./transport.ts";

const samples = {
  Blank: "",
  Control: "\u0001",
  Delete: "\u007F",
  Wide: "\u0100",
  Visible: "x",
  Space: " ",
  Tab: "\t",
  Leading: " x",
  Trailing: "x\t",
  Interior: "x \tx",
  Opaque: "\u00A0",
  Return: "\r",
  Line: "\n",
  Broken: "x\r\nx",
  Nul: "\0",
};

// Exercise each byte as a complete field in addition to the compound cases.
const common = new Map(
  Object.entries(samples).map(([sample, x]) => [x, sample])
);

common.set("x\u0001x", "Broken");

const scalar = new Map(common);

for (let code = 0; code < 256; code += 1) {
  const x = String.fromCodePoint(code);

  if (!scalar.has(x)) {
    const data = code < 128 ? "Visible" : "Opaque";
    scalar.set(x, code < 32 ? "Control" : data);
  }
}

const text = { type: "string" };
const list = { type: "array", items: text };
const map = { type: "object", additionalProperties: text };
const tsv = { ...list, collectionFormat: "tsv" };
const nested = { type: "array", items: tsv };

interface Example {
  layout: string;
  rule: Raw;
  allBytes?: boolean;
  value?: (x: string) => JsonValue;
}

const openapi: Example[] = [
  { layout: "Nonempty", rule: { schema: { ...text, minLength: 1 } } },
  { layout: "Plain", rule: { schema: text }, allBytes: true },
  { layout: "Plain", rule: { schema: {} } },
  { layout: "Plain", rule: { content: { "text/plain": { schema: text } } } },
  {
    layout: "Json",
    allBytes: true,
    rule: { content: { "application/json": { schema: text } } },
  },
  { layout: "First", rule: { schema: list }, value: (x) => [x, "k"] },
  { layout: "Last", rule: { schema: list }, value: (x) => ["k", x] },
  { layout: "First", rule: { schema: map }, value: (x) => ({ [x]: "k" }) },
  { layout: "Last", rule: { schema: map }, value: (x) => ({ k: x }) },
  {
    layout: "Exploded",
    rule: { schema: map, explode: true },
    value: (x) => ({ k: x }),
  },
];

// The same tab may come from an outer parameter or an inner Items Object.
const swagger: Example[] = [
  { layout: "FirstTab", rule: tsv, value: (x) => [x, "k"] },
  { layout: "LastTab", rule: tsv, value: (x) => ["k", x] },
  { layout: "FirstTab", rule: nested, value: (x) => [[x, "k"]] },
  { layout: "LastTab", rule: nested, value: (x) => [["k", x]] },
];

// Match exact code points, including punctuation when it is data.
function observe(request: Request, x: string, sample: string, layout: string) {
  const value = request.headers.get("Value");
  assert.isNotNull(value);

  if (layout === "Json") {
    const ascii = /^[\u0020-\u007E]+$/u;
    const json = JSON.stringify(x);

    if (ascii.test(json)) {
      assert.strictEqual(value, json);
    } else {
      assert.match(value, ascii);
      assert.strictEqual(JSON.parse(value), x);
    }

    return [{ Quoted: sample }];
  }

  const tokens = new Map([
    ["k", "K"],
    [" ", "SP"],
    ["\t", "HT"],
    [",", "Comma"],
    ["=", "Equals"],
    [sample === "Visible" ? x : "x", "X"],
    [sample === "Opaque" ? x : "\u00A0", "High"],
  ]);

  return Array.from(value, (character) => {
    const token = tokens.get(character);
    assert.isDefined(
      token,
      `Unexpected header after authorisation: ${JSON.stringify(value)}`
    );

    return token;
  });
}

function rejection(layout: string, x: string) {
  if (layout !== "Nonempty" || x !== "") {
    return { reason: "Cannot encode header parameter Value" };
  }

  const issue = {
    code: "too_small" as const,
    origin: "string",
    minimum: 1,
    inclusive: true,
    path: [],
  };

  return {
    reason: "Invalid header parameter Value",
    inspect: validationIssues(issue),
  };
}

const initial = { input: "None", hooks: "Idle", wire: "None" };

async function record(
  version: Parameters<typeof transport>[0],
  cases: Example[],
  trace: Observation[]
) {
  const parameter = { in: "header", name: "Value", required: true };

  const send = await transport(
    version,
    cases.map(({ rule }) => ({
      parameters: [{ ...parameter, ...rule }],
    })),
    cases
      .flatMap(({ value }, index) => {
        const method = `wire.op${index}`;
        // Header bytes are checked by Fetch. The caller supplies the declared
        // shape even for a value which later fails a byte or length check.
        const headers = { Value: value ? value("x") : "x" };

        return [
          call(method, JSON.stringify({ headers })),
          call(method, "{headers: {}}", [2741, "headers"]),
          // Even schema: {} uses StyledParameter for a required header.
          // A null value cannot produce the required field.
          call(method, "{headers: {Value: null}}", [2322, "Value"]),
        ];
      })
      .join("\n")
  );

  for (const [index, { layout, value, allBytes }] of cases.entries()) {
    const inputs = allBytes === true ? scalar : common;

    for (const [x, sample] of inputs) {
      const headers = { Value: value ? value(x) : x };
      const { reason, inspect } = rejection(layout, x);

      const { hooks, request } = await send(
        index,
        { headers },
        reason,
        inspect
      );

      expect(hooks).toBe(request ? "authorize,fetch" : "");
      const input = { layout, sample };

      const state = {
        input: { Some: input },
        hooks: hooks === "authorize,fetch" ? "AuthorizeFetch" : "Rejected",
        wire: request ? { Some: observe(request, x, sample, layout) } : "None",
      };

      trace.push(
        { action: "run", args: [input], state },
        { action: "reset", args: [], state: initial }
      );
    }
  }
}

describe("Header values", () => {
  it(
    "preserves the complete expansion or rejects it before authorisation",
    { timeout: 60_000 },
    async () => {
      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      for (const version of schemaVersions) {
        await record(version, openapi, trace);
      }

      await record("3.0.4", openapi, trace);
      await record("2.0", swagger, trace);
      await expect(checkAllTransitions("headers", trace)).resolves.toBe(240);
    }
  );
});
