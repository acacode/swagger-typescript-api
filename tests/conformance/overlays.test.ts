import type { MultipartPart } from "@remix-run/multipart-parser";
import { assert, describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { schemaVersions } from "../support.ts";
import { formCall } from "./client.ts";
import type { ValidationCheck } from "./issues.ts";
import {
  validationIssues,
  invalidType,
  objectUnion,
  oneOfOverlap,
} from "./issues.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { modelTransport, parts } from "./transport.ts";

const text = { type: "string" };

const file = (...bytes: number[]) =>
  new File([Uint8Array.from(bytes)], "x.bin");

const two = file(195, 169);

// JSON Schema Validation §§6.3–6.5. Every kind has the same three regions
// under its pair of bounds. Lists start at one to keep a field on the wire.
const fields = {
  Text: {
    base: text,
    upper: { maxLength: 2 },
    lower: { minLength: 1 },
    samples: { Below: "", Overlap: "a", Above: "abc", Wrong: two },
  },
  List: {
    base: { type: "array", items: text },
    upper: { maxItems: 2 },
    lower: { minItems: 2 },
    samples: {
      Below: ["a"],
      Overlap: ["a", "b"],
      Above: ["a", "b", "c"],
      Wrong: two,
    },
  },
  Record: {
    base: { type: "object" },
    upper: { maxProperties: 2 },
    lower: { minProperties: 1 },
    samples: {
      Below: {},
      Overlap: { a: 1 },
      Above: { a: 1, b: 2, c: 3 },
      Wrong: two,
    },
  },
  File: {
    base: {},
    upper: { maxLength: 2 },
    lower: { not: { maxLength: 0 } },
    samples: {
      Below: file(),
      Overlap: two,
      Above: file(228, 184, 173),
      Wrong: "a",
    },
  },
};

const rules = ["One", "Any", "All", "Active", "Inactive"] as const;

type Rule = (typeof rules)[number];

const conditionalRule = (rule: Rule) =>
  rule === "Active" || rule === "Inactive";

const branch = (key: "then" | "else", schema: Raw) => ({ [key]: schema });
const keywords = { One: "oneOf", Any: "anyOf", All: "allOf" };

function operation(rule: Rule, base: Raw, upper: Raw, lower: Raw) {
  const first = { properties: { x: upper } };
  const second = { properties: { x: { ...base, ...lower } } };
  const conditional = conditionalRule(rule);

  const application = conditional
    ? {
        if: { properties: { flag: { const: true } } },
        ...branch("then", first),
      }
    : { [keywords[rule]]: [first, second] };

  const schema = {
    type: "object",
    required: conditional ? ["x", "flag"] : ["x"],
    properties: { x: base, ...(conditional && { flag: { type: "boolean" } }) },
    ...application,
  };

  const content = { "multipart/form-data": { schema } };

  return { requestBody: { required: true, content } };
}

function examples(explicit: boolean) {
  return Object.entries(fields).flatMap(
    ([kind, { base, upper, lower, samples }]) =>
      rules.map((rule) => ({
        kind,
        explicit,
        expected: "type" in base ? base.type : "Blob",
        rule,
        condition: conditionalRule(rule) ? { flag: rule === "Active" } : {},
        samples,
        operation: operation(
          rule,
          base,
          explicit ? { ...base, ...upper } : upper,
          lower
        ),
      }))
  );
}

type Example = ReturnType<typeof examples>[number];

function wrongType({ rule, expected, explicit }: Example) {
  const issue = invalidType(expected, "x");

  // The outer and lower schemas check the field type. For raw files,
  // binary inference supplies Blob in both schemas and the upper bound.
  // Other upper bounds check the type only when explicitly declared.
  const typedUpper = explicit || expected === "Blob";

  if (rule === "All") {
    return typedUpper
      ? validationIssues(issue, issue, issue)
      : validationIssues(issue, issue);
  }

  if (!typedUpper || rule === "Inactive") {
    return validationIssues(issue);
  }

  const alternative = objectUnion(issue);

  if (rule === "Active") {
    return validationIssues(issue, alternative);
  }

  return validationIssues(
    { code: "invalid_union", path: [], errors: [[alternative], [alternative]] },
    issue
  );
}

function inspect(entry: Example, sample: string): ValidationCheck | undefined {
  const { rule, expected, explicit } = entry;

  if (sample === "Wrong") {
    return wrongType(entry);
  }

  if (rule === "One" && sample === "Overlap") {
    return validationIssues(oneOfOverlap);
  }

  if (rule === "All" && sample === "Below") {
    return validationIssues({
      code: expected === "Blob" ? "custom" : "too_small",
      path: ["x"],
    });
  }

  if ((rule === "Active" || rule === "All") && sample === "Above") {
    // File and inherited text/list limits use custom checks.
    const tooBig = expected === "object" || (explicit && expected !== "Blob");
    const path = ["x"];
    const issue = { code: tooBig ? "too_big" : "custom", path } as const;

    return validationIssues(rule === "Active" ? objectUnion(issue) : issue);
  }

  return undefined;
}

// Invert complete observed parts. A plain Fetch string carries no Content-Type.
const payloads = new Map([
  ["", "Blank"],
  ["a", "A"],
  ["b", "B"],
  ["c", "C"],
  ["abc", "ABC"],
  ["{}", "EmptyRecord"],
  ['{"a":1}', "OneKey"],
  ['{"a":1,"b":2,"c":3}', "ThreeKeys"],
  ["true", "Enabled"],
  ["false", "Disabled"],
]);

const files = new Map([
  ["", "EmptyFile"],
  ["c3a9", "TwoBytes"],
  ["e4b8ad", "ThreeBytes"],
]);

function observe({ bytes, headers, filename }: MultipartPart) {
  const data = Buffer.from(bytes);
  const disposition = 'form-data; name="x"';

  if (filename !== undefined) {
    assert.deepStrictEqual(
      { ...headers },
      {
        "content-disposition": `${disposition}; filename="x.bin"`,
        "content-type": "application/octet-stream",
      }
    );
    const token = files.get(data.toString("hex"));
    assert.isDefined(token);

    return token;
  }

  const value = data.toString("latin1");
  const token = payloads.get(value);
  assert.isDefined(token, value);
  const flag = token === "Enabled" || token === "Disabled";

  expect({ ...headers }).toStrictEqual({
    "content-disposition": flag ? 'form-data; name="flag"' : disposition,
    ...(value.startsWith("{") && { "content-type": "application/json" }),
  });

  return token;
}

const initial = { input: "None", auth: false, sent: false, parts: [] };

describe.each(schemaVersions)("Multipart constraints in %s", (openapi) => {
  it.each(["explicit", "inherited"])(
    "checks %s field types across form branches before authorisation",
    { timeout: 60_000 },
    async (mode) => {
      const cases = examples(mode === "explicit");

      const calls = [];

      const { send, check } = await modelTransport(
        openapi,
        cases.map((entry) => entry.operation)
      );

      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      for (const [index, entry] of cases.entries()) {
        const { kind, rule, samples, condition } = entry;

        for (const [sample, x] of Object.entries(samples)) {
          const input = { rule, kind, sample };
          const body = { x, ...condition };

          const failure = inspect(entry, sample);

          const { hooks, request } = await send(
            index,
            { body },
            failure ? "Invalid request body" : undefined,
            failure
          );

          assert.strictEqual(
            hooks,
            failure ? "" : "authorize,fetch",
            JSON.stringify(input)
          );

          const actual = request ? await parts(request) : [];

          // Check shape separately from the overlapping size constraints.
          if (request || sample === "Wrong") {
            calls.push(
              formCall(index, body, request ? undefined : [2322, '["x"]'])
            );
          }

          const state = {
            input: { Some: input },
            auth: hooks === "authorize,fetch",
            sent: request !== undefined,
            parts: actual.map(observe),
          };

          trace.push(
            { action: "submit", args: [input], state },
            { action: "reset", args: [], state: initial }
          );
        }
      }

      expect(trace).toHaveLength(161);
      await expect(checkAllTransitions("overlays", trace)).resolves.toBe(160);
      await check(calls.join("\n"));
    }
  );
});
