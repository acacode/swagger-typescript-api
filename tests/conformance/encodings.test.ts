import { assert, describe, expect, it } from "vitest";

import * as Sta from "../../src/index.ts";
import type { JsonValue, Raw } from "../../src/ir.ts";
import v30 from "../../vendor/openapi/3.0.json" with { type: "json" };
import v31 from "../../vendor/openapi/3.1.json" with { type: "json" };
import { doc } from "../support.ts";
import { call, checkedModules } from "./client.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";

const dialects = { V30: "3.0.4", V31: "3.1.2" };

const forms = {
  Multipart: "multipart/form-data",
  UrlEncoded: "application/x-www-form-urlencoded",
};

const text = { type: "string" };
const list = { type: "array", items: text };
const record = { type: "object", properties: { key: text } };
const nested = { type: "array", items: list };
const choice = { oneOf: [text, record] };
const mixed = { type: "array", items: { oneOf: [text, { type: "integer" }] } };
const base64 = { ...text, contentEncoding: "base64" };
const json = { contentType: "application/json" };
const choices = { contentType: "text/plain, application/json" };
const deep = { style: "deepObject" };

const schema = (v: Raw) => ({ type: "object", properties: { v } });

function field(value: Raw, encoding?: JsonValue) {
  return {
    schema: schema(value),
    ...(encoding !== undefined && { encoding: { v: encoding } }),
  };
}

function samples(modern: boolean, multipart: boolean): Raw {
  const file = modern ? {} : { ...text, format: "binary" };

  return {
    ArrayMap: { schema: schema(text), encoding: [] },
    ArrayEntry: field(text, []),
    ExtraKey: field(text, { extra: true }),
    Extension: field(text, { "x-extra": true }),
    Undeclared: { schema: schema(text), encoding: { unknown: json } },
    EscapedName: { schema: schema(text), encoding: { "x/y~z": json } },
    NumericType: field(text, { contentType: 1 }),
    UnsafeType: field(file, { contentType: "text/plain\r\nInjected: yes" }),
    ArrayHeaders: field(text, { headers: [] }),
    SimpleStyle: field(text, { style: "simple" }),
    StringExplode: field(text, { explode: "true" }),
    StringReserved: field(text, { allowReserved: "false" }),
    TypeHeader: field(text, { headers: { "CoNtEnT-TyPe": { schema: text } } }),
    PartHeader: field(text, { headers: { "X-Field": { schema: text } } }),
    DeepDefault: field(record, deep),
    DeepFalse: field(record, { ...deep, explode: false }),
    DeepArray: field(list, { ...deep, explode: true }),
    DeepReference: {
      schema: { allOf: [{ $ref: "#/components/schemas/Fields" }] },
      encoding: { v: { ...deep, explode: true } },
    },
    PipeScalar: field(text, { style: "pipeDelimited" }),
    PipeExploded: field(list, { style: "pipeDelimited", explode: true }),
    SpaceExploded: field(record, { style: "spaceDelimited", explode: true }),
    MediaList: field(text, choices),
    Range: field(text, { contentType: "text/*" }),
    ListForm: field(text, { ...choices, style: "form" }),
    ListCompact: field(list, { ...choices, explode: false }),
    ListForbid: field(text, { ...choices, allowReserved: false }),
    Utf8: field(text, { contentType: "text/plain; charset=UTF-8" }),
    Latin1: field(text, { contentType: "text/plain; charset=iso-8859-1" }),
    Byte: field({ ...text, format: "byte" }),
    ...(modern && {
      Base64: field(base64),
      Conditional: {
        schema: {
          type: "object",
          if: { required: ["tag"] },
          else: schema(list),
        },
        encoding: { v: { style: "form" } },
      },
      ConditionOnly: {
        schema: { type: "object", if: schema(text), else: {} },
        encoding: { v: json },
      },
    }),
    ...(multipart && {
      FileList: field(file, { contentType: "image/jpeg, image/png" }),
      FileRange: field(file, { contentType: "image/*" }),
      StyledFile: field(file, { style: "form" }),
      ObjectXml: field(record, { contentType: "application/xml" }),
      Nested: field(nested),
      NestedJson: field(nested, json),
      DefaultChoice: field(choice),
      JsonChoice: field(choice, json),
      DefaultItems: field(mixed),
      JsonItems: field(mixed, json),
      JsonCardinality: field({ oneOf: [text, list] }, json),
      JsonStyled: field(choice, { ...json, allowReserved: false }),
      JsonTransfer: field(
        {
          oneOf: [record, modern ? base64 : { ...text, format: "byte" }],
        },
        json
      ),
      ...(!modern && { JsonBinary: field({ oneOf: [record, file] }, json) }),
      ...(modern && {
        Base64Json: field(base64, json),
        NullOnly: field({ type: "null" }),
        NullJson: field({ type: "null" }, json),
      }),
    }),
  };
}

const pointers = new Map([
  ["/encoding", "MapField"],
  ["/encoding/v", "Entry"],
  ["/encoding/v/extra", "Unknown"],
  ["/encoding/unknown", "Missing"],
  ["/encoding/x~1y~0z", "Escaped"],
  ["/encoding/v/contentType", "ContentType"],
  ["/encoding/v/headers", "Headers"],
  ["/encoding/v/headers/X-Field", "Custom"],
  ["/encoding/v/style", "Style"],
  ["/encoding/v/explode", "Explode"],
  ["/encoding/v/allowReserved", "Reserved"],
  ["/schema/properties/v", "Property"],
  ["/schema/properties/v/items", "Items"],
  ["/schema/properties/v/oneOf/1", "Alternative"],
  ["/schema/properties/v/items/oneOf/1", "ItemAlternative"],
]);

// The same logical values apply when 3.0 ignores multipart styles and
// when 3.1 uses the Encoding Object to choose the representation.
function examples(valid: string[], rejectsBoolean: number | null = 2322) {
  return { valid, rejectsBoolean };
}

const textValues = examples(['"aGk="']);

// A boolean has no properties in common with an all-optional record.
const entries = examples(['{ key: "hi" }'], 2559);
const lists = examples(['["hi"]']);
const files = examples(["new Blob()"]);
const alternatives = examples([...textValues.valid, ...entries.valid]);

const values = new Map(
  Object.entries({
    Extension: textValues,
    TypeHeader: textValues,
    PartHeader: textValues,
    DeepDefault: entries,
    DeepFalse: entries,
    DeepArray: lists,
    DeepReference: entries,
    PipeScalar: textValues,
    PipeExploded: lists,
    SpaceExploded: entries,
    ListForm: textValues,
    ListCompact: lists,
    ListForbid: textValues,
    Utf8: textValues,
    Byte: textValues,
    Base64: textValues,
    FileList: files,
    FileRange: files,
    StyledFile: files,
    NestedJson: examples(['[["hi"]]']),
    NullJson: examples(["null"]),
    Conditional: examples(lists.valid, null),
    JsonChoice: alternatives,
    JsonItems: examples(['["hi", 42]']),
    JsonStyled: alternatives,
  })
);

function consumer(sample: string) {
  const example = values.get(sample);
  assert.isDefined(example, sample);
  const { valid, rejectsBoolean } = example;
  const method = "files.submit";
  const checks = valid.map((value) => call(method, `{body: {v: ${value}}}`));

  if (rejectsBoolean !== null) {
    const invalid = call(method, "{body: {v: false}}", [rejectsBoolean, "v"]);
    checks.push(`${invalid} // ${sample}`);
  }

  return [
    "const client = api.createClient();",
    ...checks,
    call(method, "{}", [2741, "{}"]),
  ].join("\n");
}

async function observe(
  check: ReturnType<typeof checkedModules>,
  openapi: string,
  media: string,
  entry: JsonValue,
  sample: string
) {
  const post = {
    operationId: "submit",
    requestBody: { required: true, content: { [media]: entry } },
    responses: { 204: { description: "Sent" } },
  };

  const source = doc({
    openapi,
    info: { title: "Forms", version: "1" },
    paths: { "/files": { post } },
    components: { schemas: { Fields: schema(record) } },
  });

  const result = await Sta.generate({ source });

  const approximate = ["Conditional", "JsonChoice", "JsonItems", "JsonStyled"];

  const warnings = approximate.includes(sample)
    ? [{ code: "SCHEMA_APPROXIMATION", severity: "warning" }]
    : [];

  expect(result.diagnostics).toMatchObject(
    result.ok ? warnings : [{ severity: "error" }]
  );

  if (result.ok) {
    await check(result, consumer(sample));

    return "Generated";
  }

  const [error] = result.diagnostics;
  assert.isDefined(error);
  const path = error.source?.pointer;
  const root = `/paths/~1files/post/requestBody/content/${media.replace("/", "~1")}`;
  assert.isDefined(path);
  assert.isTrue(path.startsWith(root), path);
  const point = pointers.get(path.slice(root.length));
  assert.isDefined(point, path);

  return { [error.code]: point };
}

const initial = { input: "None", outcome: "Idle" };

describe("OpenAPI request Encoding Objects", () => {
  it("covers the fixed fields and query styles in both dialects", () => {
    for (const { properties } of [
      v30.definitions.Encoding,
      v31.$defs.encoding,
    ]) {
      expect(Object.keys(properties).toSorted()).toStrictEqual([
        "allowReserved",
        "contentType",
        "explode",
        "headers",
        "style",
      ]);
      expect(properties.style.enum.toSorted()).toStrictEqual([
        "deepObject",
        "form",
        "pipeDelimited",
        "spaceDelimited",
      ]);
    }
  });

  it(
    "checks generation and exact diagnostic locations for both forms",
    { timeout: 60_000 },
    async () => {
      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      const check = checkedModules();

      for (const [dialect, openapi] of Object.entries(dialects)) {
        for (const [form, media] of Object.entries(forms)) {
          const cases = samples(dialect === "V31", form === "Multipart");

          for (const [sample, entry] of Object.entries(cases)) {
            const input = { dialect, form, sample };
            const outcome = await observe(check, openapi, media, entry, sample);
            const state = { input: { Some: input }, outcome };

            trace.push(
              { action: "run", args: [input], state },
              { action: "reset", args: [], state: initial }
            );
          }
        }
      }

      expect(trace).toHaveLength(305);
      await expect(checkAllTransitions("encodings", trace)).resolves.toBe(304);
    }
  );
});
