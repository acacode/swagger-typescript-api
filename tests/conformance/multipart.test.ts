import type { MultipartPart } from "@remix-run/multipart-parser";
import { assert, describe, expect, it } from "vitest";

import type { JsonValue } from "../../src/ir.ts";
import { call, partLiteral } from "./client.ts";
import type { ValidationCheck } from "./issues.ts";
import { validationIssues, invalidType } from "./issues.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { parts, transport } from "./transport.ts";

const field = "colour+";
const a = "a+&=%2F/水";
const b = "b?#";
const first = new Uint8Array([0, 255, 13, 10, 128]);
const second = new Uint8Array([65, 0, 254]);
const text = { type: "string" };
const decimal = { type: "number" };
const integer = { type: "integer" };
const flag = { type: "boolean" };

const record = {
  type: "object",
  required: ["x+"],
  properties: { "x+": text, y: text },
};

const pair = { "x+": a, y: b };
const other = { "x+": b };
const array = (items: JsonValue) => ({ type: "array", items });

function samples(legacy: boolean) {
  const binary = legacy ? { type: "string", format: "binary" } : {};

  const nullable = legacy
    ? { ...text, nullable: true }
    : { type: ["string", "null"] };

  const file = new File([first], "first.bin");
  const changed = { ...other, toJSON: () => ({}) };

  return {
    Text: [text, a],
    Blank: [text, ""],
    Decimal: [decimal, -1.25],
    Integer: [integer, 0],
    Boolean: [flag, false],
    Object: [record, pair],
    EmptyObject: [{ type: "object" }, {}],
    Strings: [array(text), [a, b]],
    Decimals: [array(decimal), [-1.25, 0]],
    Integers: [array(integer), [0, -3]],
    Booleans: [array(flag), [false, true]],
    Objects: [array(record), [pair, other]],
    EmptyArray: [array(text), []],
    ChangedItem: [array(record), [pair, changed]],
    Binary: [binary, file],
    EmptyBinary: [binary, new File([], "empty.bin")],
    Binaries: [array(binary), [file, new Blob([second])]],
    Images: [
      array(binary),
      [
        new File([first], "first.bin", { type: "image/png" }),
        new File([second], "second.bin", { type: "image/jpeg" }),
      ],
    ],
    Document: [
      binary,
      new File([second], "second.bin", { type: "application/pdf" }),
    ],
    NullValue: [nullable, null],
    Missing: [text, undefined],
    Optional: [text, undefined],
  } satisfies Record<string, [JsonValue, unknown]>;
}

const types = {
  Default: {},
  Plain: { contentType: "text/plain" },
  Markdown: { contentType: "text/markdown; charset=utf-8" },
  Json: { contentType: "application/json" },
  Vendor: {
    contentType:
      'application/vnd.colour+json;profile="https://example.org/profiles/pet"',
  },
  Png: { contentType: "image/png" },
  Versioned: { contentType: "application/octet-stream; version=two" },
  ImageRange: { contentType: "image/*" },
  ImageList: { contentType: "image/png, image/jpeg" },
  AnyFile: { contentType: "*/*" },
  HeaderOnly: {
    headers: { "Content-Type": { schema: { ...text, default: "image/png" } } },
  },
};

const styles = {
  Absent: {},
  Form: { style: "form" },
  Explode: { explode: true },
  Compact: { explode: false },
  Allow: { allowReserved: true },
  Forbid: { allowReserved: false },
  Pipe: { style: "pipeDelimited" },
  Space: { style: "spaceDelimited" },
  Deep: { style: "deepObject", explode: true },
};

type Sample = keyof ReturnType<typeof samples>;

type Style = keyof typeof styles;

function rows(
  fields: Sample[],
  contents: (keyof typeof types)[],
  modes: Style[] = ["Absent"]
) {
  return fields.flatMap((sample) =>
    contents.flatMap((content) =>
      modes.map((style) => ({ sample, content, style }))
    )
  );
}

const form: Style[] = ["Form", "Explode", "Compact", "Allow", "Forbid"];
const delimiters: Style[] = [...form, "Pipe", "Space"];

const rules = [
  ...rows(["Text", "Blank", "Decimal", "Integer", "Boolean"], ["Default"]),
  ...rows(["Strings", "Decimals", "Integers", "Booleans"], ["Default"]),
  ...rows(["Object", "EmptyObject", "Objects", "ChangedItem"], ["Default"]),
  ...rows(["Binary", "Binaries", "EmptyBinary"], ["Default"]),
  ...rows(["EmptyArray", "NullValue", "Missing", "Optional"], ["Default"]),
  ...rows(["Text"], ["Plain"]),
  ...rows(["Object"], ["HeaderOnly"]),
  ...rows(["Binary"], ["Versioned"]),
  ...rows(["Text", "Strings", "Decimal"], ["Markdown"]),
  ...rows(["Text", "Integer", "Boolean", "NullValue"], ["Json"]),
  ...rows(["Object", "Strings", "Objects", "ChangedItem"], ["Json"]),
  ...rows(["Text", "Object", "Objects"], ["Vendor"]),
  ...rows(["Binary", "Binaries", "Images", "Document"], ["Png"]),
  ...rows(
    ["Binary", "Images", "Document"],
    ["ImageRange", "ImageList", "AnyFile"]
  ),
  ...rows(["Object"], ["Default", "Vendor"], [...delimiters, "Deep"]),
  ...rows(["Strings"], ["Default", "Json"], delimiters),
  ...rows(["Text"], ["Json"], form),
  ...rows(["EmptyObject", "EmptyArray"], ["Default"], ["Form", "Compact"]),
];

function operation(
  { sample, content, style }: (typeof rules)[number],
  property: JsonValue
) {
  const encoding = { ...types[content], ...styles[style] };

  const schema = {
    type: "object",
    properties: { [field]: property },
    ...(sample !== "Optional" && { required: [field] }),
  };

  const media = {
    schema,
    ...(Object.keys(encoding).length > 0 && {
      encoding: { [field]: encoding },
    }),
  };

  return {
    requestBody: { required: true, content: { "multipart/form-data": media } },
  };
}

function nonEmptyPart(
  { sample, content, style }: (typeof rules)[number],
  legacy: boolean
) {
  if (sample === "EmptyArray") {
    return '["ok"]';
  }

  if (sample === "EmptyObject" && !legacy && style !== "Absent") {
    return '{x: "ok"}';
  }

  return sample === "NullValue" && content !== "Json" ? '"ok"' : undefined;
}

function consumer(inputs: ReturnType<typeof samples>, legacy: boolean) {
  const calls = [
    `const changed = { ...${JSON.stringify(other)}, toJSON: () => ({}) };`,
  ];

  for (const [index, row] of rules.entries()) {
    const { sample } = row;
    const method = `wire.op${index}`;

    if (sample === "Missing" || sample === "Optional") {
      calls.push(
        call(
          method,
          "{body: {}}",
          sample === "Missing" ? [2741, "body"] : undefined
        )
      );
      continue;
    }

    // Blob.type and toJSON are only known at run time.
    const value =
      sample === "ChangedItem"
        ? `[${JSON.stringify(pair)}, changed]`
        : partLiteral(inputs[sample][1]);

    const replacement = nonEmptyPart(row, legacy);
    const args = (part: string) => `{body: {"${field}": ${part}}}`;

    calls.push(
      call(
        method,
        args(value),
        replacement === undefined ? undefined : [2322, JSON.stringify(field)]
      )
    );

    if (replacement !== undefined) {
      calls.push(call(method, args(replacement)));
    }

    if (sample === "Binaries" || sample === "Binary") {
      calls.push(call(method, args('"text"'), [2322, JSON.stringify(field)]));
    }
  }

  return calls.join("\n");
}

const invalidBodies = new Map<Sample, ValidationCheck>([
  ["Missing", validationIssues(invalidType("string", field))],
  ["ChangedItem", validationIssues(invalidType("string", field, 1, "x+"))],
  ["EmptyObject", validationIssues(invalidType("object", field))],
  ["EmptyArray", validationIssues(invalidType("array", field))],
]);

function rejection(
  legacy: boolean,
  { sample, content, style }: (typeof rules)[number]
) {
  if (sample === "EmptyArray" && (legacy || style === "Absent")) {
    return `Expected at least one multipart value for ${field}`;
  }

  if (sample === "NullValue") {
    return `No multipart representation for ${field}`;
  }

  if (
    sample === "Binary" &&
    (content === "ImageRange" || content === "AnyFile")
  ) {
    return "Expected a concrete request content type";
  }

  if (
    content === "Png" ||
    content === "ImageList" ||
    content === "ImageRange"
  ) {
    return `Expected a file of type ${types[content].contentType} for ${field}`;
  }

  return invalidBodies.has(sample) ? "Invalid request body" : undefined;
}

function partKey(bytes: Uint8Array, name: string, filename?: string) {
  return JSON.stringify([name, filename, [...bytes]]);
}

const key = (value: string, name = field) =>
  partKey(new TextEncoder().encode(value), name);

// Look up each parsed part without consulting the sample or encoding.
const payloads = new Map([
  [key(a), "A"],
  [key(b), "B"],
  [key(""), "Empty"],
  [key("-1.25"), "Fraction"],
  [key("0"), "Zero"],
  [key("-3"), "Negative"],
  [key("false"), "FalseText"],
  [key("true"), "TrueText"],
  [key('"a+&=%2F/水"'), "QuotedA"],
  [key('"b?#"'), "QuotedB"],
  [key('{"x+":"a+&=%2F/水","y":"b?#"}'), "JsonObject"],
  [key('{"x+":"b?#"}'), "OtherObject"],
  [key("{}"), "Braces"],
  [key("null"), "JsonNull"],
  [key(a, "x+"), "FirstKey"],
  [key(b, "y"), "SecondKey"],
  [key(a, "colour+[x+]"), "DeepFirst"],
  [key(b, "colour+[y]"), "DeepSecond"],
  [key("a+&=%2F/水,b?#"), "CommaList"],
  [key("a+&=%2F/水 b?#"), "SpaceList"],
  [key("a+&=%2F/水|b?#"), "PipeList"],
  [key("x+,a+&=%2F/水,y,b?#"), "CommaMap"],
  [key("x+ a+&=%2F/水 y b?#"), "SpaceMap"],
  [key("x+|a+&=%2F/水|y|b?#"), "PipeMap"],
  [partKey(new Uint8Array(), field, "empty.bin"), "EmptyFile"],
  [partKey(first, field, "first.bin"), "FirstFile"],
  [partKey(second, field, "second.bin"), "SecondFile"],
  [partKey(second, field, "blob"), "RawBlob"],
]);

const headers = new Map([
  [undefined, "NoHeader"],
  ["text/markdown;charset=utf-8", "TextMarkdown"],
  ["application/json", "ApplicationJson"],
  [
    'application/vnd.colour+json;profile="https://example.org/profiles/pet"',
    "VendorJson",
  ],
  ["application/octet-stream;version=two", "VersionedOctets"],
  ["application/octet-stream", "Octets"],
  ["image/png", "ImagePng"],
  ["image/jpeg", "ImageJpeg"],
  ["application/pdf", "Pdf"],
]);

function observe({ name, filename, bytes, headers: actual }: MultipartPart) {
  assert.isDefined(name);
  const type = actual["content-type"];
  const file = filename === undefined ? "" : `; filename="${filename}"`;
  expect({ ...actual }).toStrictEqual({
    "content-disposition": `form-data; name="${name}"${file}`,
    ...(type !== undefined && { "content-type": type }),
  });

  const id = partKey(bytes, name, filename);
  const payload = payloads.get(id);
  const header = headers.get(type);
  assert.isDefined(payload, id);
  assert.isDefined(header, type);

  return [payload, header];
}

const initial = {
  dialect: "Oas30",
  sample: "Text",
  content: "Default",
  style: "Absent",
  result: "Idle",
  auth: false,
  parts: [],
};

async function readParts(request: Request, index: number) {
  expect(request.url).toBe(`https://wire.test/op${index}`);
  const parsed = await parts(request);

  return parsed.map(observe);
}

describe("Multipart Encoding Objects", () => {
  it(
    "checks part names, filenames, bytes, media types and authorisation in both dialects",
    { timeout: 60_000 },
    async () => {
      const events: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      expect(rules).toHaveLength(89);

      for (const version of ["3.0.4", "3.1.2"] as const) {
        const dialect = version === "3.0.4" ? "Oas30" : "Oas31";
        const inputs = samples(dialect === "Oas30");

        const send = await transport(
          version,
          rules.map((row) => operation(row, inputs[row.sample][0])),
          consumer(inputs, dialect === "Oas30")
        );

        for (const [index, row] of rules.entries()) {
          const { sample, content, style } = row;
          const body = { [field]: inputs[sample][1] };
          const reason = rejection(dialect === "Oas30", row);

          const { hooks, request } = await send(
            index,
            { body },
            reason,
            reason === "Invalid request body"
              ? invalidBodies.get(sample)
              : undefined
          );

          const state = {
            dialect,
            ...row,
            result: request ? "Sent" : "Rejected",
            auth: hooks === "authorize,fetch",
            parts: request ? await readParts(request, index) : [],
          };

          events.push(
            { action: "run", args: [dialect, sample, content, style], state },
            { action: "reset", args: [], state: initial }
          );
        }
      }

      await expect(checkAllTransitions("multipart", events)).resolves.toBe(356);
    }
  );
});
