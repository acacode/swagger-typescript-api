import { assert, describe, expect, it } from "vitest";

import type { JsonValue } from "../../src/ir.ts";
import { call } from "./client.ts";
import type { ValidationCheck } from "./issues.ts";
import { validationIssues, invalidType } from "./issues.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { modelTransport } from "./transport.ts";

const media = "application/x-www-form-urlencoded";
const name = "c+";
const text = { type: "string" };
const record = { type: "object", properties: { "x+": text, "é&": text } };
const pair = { "x+": "a,b", "é&": "c/+&=" };

function samples(legacy: boolean) {
  const nullable = legacy
    ? { ...text, nullable: true }
    : { type: ["string", "null"] };

  const changed = { ...pair, toJSON: () => ({}) };
  const strings = { type: "array", items: text };

  return {
    Text: [text, "/?%2b%26%zz+&=水#[] *~"],
    Blank: [text, ""],
    Decimal: [{ type: "number" }, -1.25],
    Integer: [{ type: "integer" }, 0],
    Boolean: [{ type: "boolean" }, false],
    Strings: [strings, ["a,b", "c/+&="]],
    Object: [record, pair],
    Objects: [{ type: "array", items: record }, [pair, {}]],
    EmptyList: [strings, []],
    EmptyMap: [record, {}],
    NullValue: [nullable, null],
    Converted: [record, changed],
    LostKey: [{ ...record, required: ["x+"] }, changed],
    Missing: [text, undefined],
  } satisfies Record<string, [JsonValue, unknown]>;
}

const types = {
  Default: {},
  Empty: {},
  Headers: { headers: { "X-Ignored": { schema: text } } },
  Plain: { contentType: "text/plain" },
  Json: { contentType: "application/json" },
  Vendor: { contentType: 'application/vnd.colour+json; profile="a,b"' },
};

const styles = {
  Absent: {},
  Form: { style: "form" },
  Explode: { explode: true },
  Compact: { explode: false },
  FormExplode: { style: "form", explode: true },
  FormCompact: { style: "form", explode: false },
  Allow: { allowReserved: true },
  Forbid: { allowReserved: false },
  Pipe: { style: "pipeDelimited" },
  PipeCompact: { style: "pipeDelimited", explode: false },
  Space: { style: "spaceDelimited" },
  SpaceCompact: { style: "spaceDelimited", explode: false },
  Deep: { style: "deepObject", explode: true },
};

type Sample = keyof ReturnType<typeof samples>;

type Style = keyof typeof styles;

function rows(
  fields: Sample[],
  contents: (keyof typeof types)[],
  modes: Style[] = ["Absent"],
  required = true
) {
  return fields.flatMap((sample) =>
    contents.flatMap((content) =>
      modes.map((style) => ({ sample, content, style, required }))
    )
  );
}

const possiblyOmitted: Sample[] = ["EmptyList", "EmptyMap", "NullValue"];

const invalidBodies = new Map<Sample, ValidationCheck>([
  ["Missing", validationIssues(invalidType("string", name))],
  ["LostKey", validationIssues(invalidType("string", name, "x+"))],
  ["EmptyMap", validationIssues(invalidType("object", name))],
  ["EmptyList", validationIssues(invalidType("array", name))],
  [
    "NullValue",
    validationIssues({
      code: "invalid_union",
      path: [name],
      errors: [
        [invalidType("string")],
        [{ code: "invalid_value", values: [null], path: [] }],
      ],
    }),
  ],
]);

const structured: Sample[] = [
  "Strings",
  "Object",
  "Objects",
  "Converted",
  "LostKey",
];

const form: Style[] = ["Form", "Explode", "Compact", "Allow", "Forbid"];

const delimited: Style[] = [
  ...form,
  "FormExplode",
  "FormCompact",
  "Pipe",
  "PipeCompact",
  "Space",
  "SpaceCompact",
];

const rules = [
  ...rows(["Decimal", "Integer", "Boolean", "Missing"], ["Default"]),
  ...rows(
    ["Text", "Blank", ...structured, ...possiblyOmitted],
    ["Default", "Json", "Vendor"]
  ),
  ...rows(["Text", "Strings"], ["Plain"]),
  ...rows(["Object"], ["Empty", "Headers"]),
  ...rows(["Strings", "Object"], ["Default", "Json"], delimited),
  ...rows(["Object"], ["Default", "Json"], ["Deep"]),
  ...rows(["Text"], ["Vendor"], form),
  ...rows(
    ["Blank", "Missing", ...possiblyOmitted],
    ["Default"],
    ["Absent"],
    false
  ),
  ...[true, false].flatMap((required) =>
    rows(["EmptyList", "EmptyMap"], ["Json"], ["Form", "Compact"], required)
  ),
];

type Rule = (typeof rules)[number];

function expectedRejection({ sample, content, style, required }: Rule) {
  // With no explicit style, JSON preserves [], {} and null.
  // An object also defaults to JSON without a declared content type.
  const json = content === "Json" || content === "Vendor";

  const preserved =
    style === "Absent" &&
    possiblyOmitted.includes(sample) &&
    (json || sample === "EmptyMap");

  return required && !preserved ? invalidBodies.get(sample) : undefined;
}

function operation({ content, style, required }: Rule, property: JsonValue) {
  const schema = {
    type: "object",
    properties: { [name]: property },
    ...(required && { required: [name] }),
  };

  const entry = {
    schema,
    ...((content !== "Default" || style !== "Absent") && {
      encoding: { [name]: { ...types[content], ...styles[style] } },
    }),
  };

  return { requestBody: { required: true, content: { [media]: entry } } };
}

// Literal fields preserve escaped data commas, bare form delimiters and percent triples.
const fields = new Map([
  ["c%2B=%2F%3F%252b%2526%25zz%2B%26%3D%E6%B0%B4%23%5B%5D+*%7E", "ContentText"],
  ["c%2B=%2F%3F%252b%2526%25zz%2B%26%3D%E6%B0%B4%23%5B%5D%20%2A~", "Escaped"],
  ["c%2B=/?%2b%26%25zz%2B%26%3D%E6%B0%B4%23%5B%5D%20*~", "Expanded"],
  [
    "c%2B=%22%2F%3F%252b%2526%25zz%2B%26%3D%E6%B0%B4%23%5B%5D+*%7E%22",
    "Quoted",
  ],
  ["c%2B=", "BlankText"],
  ["c%2B=%22%22", "QuotedBlank"],
  ["c%2B=-1.25", "Fraction"],
  ["c%2B=0", "Zero"],
  ["c%2B=false", "FalseText"],
  ["c%2B=a%2Cb", "First"],
  ["c%2B=c%2F%2B%26%3D", "Second"],
  ["c%2B=a,b", "FirstReserved"],
  ["c%2B=c/%2B%26%3D", "SecondReserved"],
  ["x%2B=a%2Cb", "KeyA"],
  ["%C3%A9%26=c%2F%2B%26%3D", "KeyB"],
  ["x%2B=a,b", "KeyAReserved"],
  ["%C3%A9%26=c/%2B%26%3D", "KeyBReserved"],
  ["c%2B%5Bx%2B%5D=a%2Cb", "DeepA"],
  ["c%2B%5B%C3%A9%26%5D=c%2F%2B%26%3D", "DeepB"],
  ["c%2B=a%2Cb,c%2F%2B%26%3D", "CommaList"],
  ["c%2B=x%2B,a%2Cb,%C3%A9%26,c%2F%2B%26%3D", "CommaMap"],
  ["c%2B=a%2Cb%20c%2F%2B%26%3D", "SpaceList"],
  ["c%2B=x%2B%20a%2Cb%20%C3%A9%26%20c%2F%2B%26%3D", "SpaceMap"],
  ["c%2B=a%2Cb%7Cc%2F%2B%26%3D", "PipeList"],
  ["c%2B=x%2B%7Ca%2Cb%7C%C3%A9%26%7Cc%2F%2B%26%3D", "PipeMap"],
  ["c%2B=%5B%22a%2Cb%22%2C%22c%2F%2B%26%3D%22%5D", "JsonList"],
  [
    "c%2B=%7B%22x%2B%22%3A%22a%2Cb%22%2C%22%C3%A9%26%22%3A%22c%2F%2B%26%3D%22%7D",
    "JsonMap",
  ],
  [
    "c%2B=%5B%7B%22x%2B%22%3A%22a%2Cb%22%2C%22%C3%A9%26%22%3A%22c%2F%2B%26%3D%22%7D%2C%7B%7D%5D",
    "JsonMaps",
  ],
  ["c%2B=%5B%5D", "Brackets"],
  ["c%2B=%7B%7D", "Braces"],
  ["c%2B=null", "JsonNull"],
]);

async function observe(index: number, request: Request) {
  expect(request.url).toBe(`https://wire.test/op${index}`);
  expect(Object.fromEntries(request.headers)).toStrictEqual({
    "content-type": media,
    "x-auth": "ok",
  });

  const body = Buffer.from(await request.arrayBuffer()).toString("utf-8");

  return body === "" ? [] : body.split("&");
}

const initial = { input: "None", hooks: "Idle", fields: [] };

describe("generated URL-encoded request bodies", () => {
  it.each(["3.0.4", "3.1.2"] as const)(
    "checks every field expansion and reset in OpenAPI %s",
    { timeout: 60_000 },
    async (version) => {
      const cases = samples(version === "3.0.4");
      expect(new Set(rules.map(({ style }) => style)).size).toBe(13);
      expect(rules).toHaveLength(102);

      const { send, check } = await modelTransport(
        version,
        rules.map((rule) => operation(rule, cases[rule.sample][0]))
      );

      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      const unknown: string[] = [];

      const calls = [
        `const converted = {...${JSON.stringify(pair)}, toJSON: () => ({})};`,
      ];

      for (const [index, input] of rules.entries()) {
        const [, value] = cases[input.sample];
        const body = value === undefined ? {} : { [name]: value };

        const inspect = expectedRejection(input);

        const { hooks, request } = await send(
          index,
          { body },
          inspect ? "Invalid request body" : undefined,
          inspect
        );

        assert.strictEqual(
          hooks,
          inspect ? "" : "authorize,fetch",
          JSON.stringify(input)
        );

        const raw = request ? await observe(index, request) : [];

        // Preserve the supplied properties. JSON.stringify would eagerly
        // call toJSON and hide the difference between input and projection.
        const converted =
          input.sample === "Converted" || input.sample === "LostKey";

        const args = converted
          ? `{body: {"${name}": converted}}`
          : JSON.stringify({ body });

        const rejection =
          input.sample === "Missing"
            ? ([2741, '"body"'] as const)
            : ([2322, JSON.stringify(name)] as const);

        calls.push(
          call(
            `wire.op${index}`,
            args,
            request || converted ? undefined : rejection
          )
        );
        const tokens = raw.map((field) => fields.get(field));

        if (tokens.includes(undefined)) {
          unknown.push(`${JSON.stringify(input)} => ${raw.join("&")}`);
        }

        const state = {
          input: { Some: input },
          hooks: hooks ? "Sent" : "Rejected",
          fields: tokens,
        };

        trace.push(
          { action: "run", args: [input], state },
          { action: "reset", args: [], state: initial }
        );
      }

      expect(unknown).toStrictEqual([]);
      await expect(checkAllTransitions("urlencoded", trace)).resolves.toBe(204);
      await check(calls.join("\n"));
    }
  );
});
