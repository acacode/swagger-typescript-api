import { assert, describe, expect, it } from "vitest";

import type { JsonValue, Raw } from "../../src/ir.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { transport } from "./transport.ts";

const samples = {
  Blank: "",
  Letter: "x",
  Space: " ",
  Tab: "\t",
  Leading: " x",
  Trailing: "x\t",
  Interior: "x \tx",
  Nonbreaking: "\u00A0",
  Return: "\r",
  Line: "\n",
  Broken: "x\r\nx",
  Nul: "\0",
};

const text = { type: "string" };
const list = { type: "array", items: text };
const map = { type: "object", additionalProperties: text };
const tsv = { ...list, collectionFormat: "tsv" };
const nested = { type: "array", items: tsv };

interface Example {
  layout: string;
  rule: Raw;
  value?: (x: string) => JsonValue;
}

const openapi: Example[] = [
  { layout: "Nonempty", rule: { schema: { ...text, minLength: 1 } } },
  { layout: "Plain", rule: { schema: text } },
  { layout: "Plain", rule: { schema: {} } },
  { layout: "Plain", rule: { content: { "text/plain": { schema: text } } } },
  {
    layout: "Json",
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

const quoted = new Map(
  Object.entries(samples).map(([sample, value]) => [
    JSON.stringify(value),
    sample,
  ])
);

const tokens = new Map([
  ["x", "X"],
  ["k", "K"],
  [" ", "SP"],
  ["\t", "HT"],
  ["\u00A0", "NBSP"],
  [",", "Comma"],
  ["=", "Equals"],
]);

function observe(request: Request) {
  const value = request.headers.get("Value");
  assert.isNotNull(value);
  const sample = quoted.get(value);

  if (sample !== undefined) {
    return [{ Quoted: sample }];
  }

  return Array.from(value, (character) => {
    const token = tokens.get(character);
    assert.isDefined(token, JSON.stringify(value));

    return token;
  });
}

// Native error messages include the offending value and can vary by platform.
// Use the platform only to identify the exception, never to decide admissibility.
function rejection(layout: string, x: string) {
  if (layout === "Nonempty" && x === "") {
    return "Invalid header parameter Value";
  }

  if (layout !== "Json" && (x === samples.Broken || x === samples.Nul)) {
    const values = new Map([
      ["First", `${x},k`],
      ["Last", `k,${x}`],
      ["Exploded", `k=${x}`],
      ["FirstTab", `${x}\tk`],
      ["LastTab", `k\t${x}`],
    ]);

    try {
      new Headers().set("Value", values.get(layout) ?? x);
    } catch (error) {
      assert.instanceOf(error, TypeError);

      return error.message;
    }

    assert.fail("Expected an invalid header value");
  }

  return "Fetch would change header parameter Value";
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
    }))
  );

  for (const [index, { layout, value }] of cases.entries()) {
    for (const [sample, x] of Object.entries(samples)) {
      const headers = { Value: value ? value(x) : x };

      const { hooks, request } = await send(
        index,
        { headers },
        rejection(layout, x)
      );

      expect(hooks).toBe(request ? "authorize,fetch" : "");
      const input = { layout, sample };

      const state = {
        input: { Some: input },
        hooks: hooks === "authorize,fetch" ? "AuthorizeFetch" : "Rejected",
        wire: request ? { Some: observe(request) } : "None",
      };

      trace.push(
        { action: "run", args: [input], state },
        { action: "reset", args: [], state: initial }
      );
    }
  }
}

describe("Header parameter values", () => {
  it("preserves the complete expansion or rejects it before authorisation", async () => {
    const trace: Observation[] = [{ action: "init", args: [], state: initial }];
    await record("3.1.2", openapi, trace);
    await record("3.0.4", openapi, trace);
    await record("2.0", swagger, trace);
    await expect(checkAllTransitions("headers", trace)).resolves.toBe(192);
  });
});
