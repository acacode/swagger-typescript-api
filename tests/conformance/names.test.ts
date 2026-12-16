import { assert, describe, expect, it } from "vitest";
import * as z from "zod/mini";

import type { Raw } from "../../src/ir.ts";
import { schemaVersions } from "../support.ts";
import { formCall } from "./client.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { parts, transport } from "./transport.ts";

const names = {
  Quote: 'a"b',
  PercentQuote: "a%22b",
  Cr: "a\rb",
  Lf: "a\nb",
  CrLf: "a\r\nb",
  PercentBreak: "a%0D%0Ab",
  LowerBreak: "a%0d%0ab",
  High: "a\uD800b",
  Low: "a\uDC00b",
  Replacement: "a\uFFFDb",
  Short: "💯b",
  Astral: "a💯b",
  Composed: "aéb",
  Decomposed: "ae\u0301b",
  Space: "a b",
  PercentSpace: "a%20b",
};

type Key = keyof typeof names;

type Layout = "Files" | "Mixed" | "Members" | "Packed" | "Deep" | "Top";

const limits = {
  AtMost3: { maxLength: 3 },
  AtMost4: { type: "string", maxLength: 4 },
  AtLeast4: { type: "string", minLength: 4 },
  NoReplacement: { type: "string", pattern: "^[^\uFFFD]+$" },
};

interface Sample {
  layout: Layout;
  rule: keyof typeof limits | "Open";
  a: Key;
  b: Key;
}

type Version = "3.0.4" | (typeof schemaVersions)[number];

function cases(version: Version) {
  const layouts: Layout[] =
    version === "3.0.4" ? ["Files"] : ["Files", "Mixed", "Members", "Packed"];

  const rows: Sample[] = layouts.flatMap((layout) => {
    const pairs: [Key, Key][] = [
      ["Quote", "PercentQuote"],
      ["Cr", "PercentBreak"],
      ["Lf", "PercentBreak"],
      ["CrLf", "PercentBreak"],
      ["Lf", "LowerBreak"],
      ["Space", "PercentSpace"],
      ["Composed", "Decomposed"],
      ["Astral", "Replacement"],
    ];

    if (layout === "Mixed") {
      pairs.push(["Space", "Space"]);
    }

    if (layout === "Packed") {
      pairs.push(["Cr", "Lf"], ["Cr", "CrLf"], ["Lf", "CrLf"]);
    }

    if (layout === "Members" || layout === "Packed") {
      pairs.push(["High", "Replacement"], ["Low", "Replacement"]);
    }

    return pairs.map(([a, b]) => ({ layout, a, b, rule: "Open" as const }));
  });

  if (version !== "3.0.4") {
    for (const layout of ["Members", "Deep", "Top", "Packed"] as const) {
      rows.push(
        { layout, rule: "AtMost3", a: "Short", b: "Astral" },
        { layout, rule: "AtMost3", a: "Lf", b: "Quote" },
        { layout, rule: "AtMost3", a: "Cr", b: "PercentQuote" },
        { layout, rule: "AtMost3", a: "CrLf", b: "Space" },
        { layout, rule: "AtMost4", a: "Short", b: "Astral" },
        { layout, rule: "AtMost4", a: "Decomposed", b: "PercentQuote" },
        { layout, rule: "AtMost4", a: "Lf", b: "PercentBreak" },
        { layout, rule: "AtLeast4", a: "Astral", b: "PercentQuote" },
        { layout, rule: "AtLeast4", a: "Lf", b: "CrLf" },
        { layout, rule: "NoReplacement", a: "High", b: "Replacement" },
        { layout, rule: "NoReplacement", a: "Low", b: "Astral" }
      );

      if (layout !== "Packed") {
        rows.push({ layout, rule: "Open", a: "Lf", b: "CrLf" });
      }

      if (layout === "Deep" || layout === "Top") {
        rows.push(
          { layout, rule: "Open", a: "High", b: "Replacement" },
          { layout, rule: "Open", a: "Quote", b: "PercentQuote" }
        );
      }
    }
  }

  return rows;
}

function operation(version: Version, { layout, a, b, rule }: Sample) {
  const text = { type: "string" };
  const binary = version === "3.0.4" ? { ...text, format: "binary" } : {};

  const map = {
    type: "object",
    additionalProperties: text,
    ...(rule !== "Open" && { propertyNames: limits[rule] }),
  };

  const style = {
    style: layout === "Deep" ? "deepObject" : "form",
    explode: layout !== "Packed",
  };

  const array = { type: "array", items: layout === "Files" ? binary : text };
  const properties: Raw = layout === "Files" ? { [names[b]]: text } : { map };
  const encoding: Raw = layout === "Files" ? {} : { map: style };

  if (layout === "Files" || layout === "Mixed") {
    properties[names[a]] = array;
  }

  if (layout === "Mixed") {
    encoding[names[a]] = style;
  }

  const schema = { type: "object", properties };
  const media = layout === "Top" ? { schema: map } : { schema, encoding };
  const content = { "multipart/form-data": media };

  return { requestBody: { required: true, content } };
}

const values = {
  Files: [
    new File([Uint8Array.of(0, 10, 255)], 'f"\n'),
    new File([Uint8Array.of(13, 1)], "g\r"),
  ],
  Mixed: ["", "x\ry\nz\r\n"],
  Members: "",
  Packed: "",
  Deep: "",
  Top: "",
};

function fieldTypes({ layout, a, b }: Sample, index: number) {
  const left = names[a];
  const right = names[b];

  if (layout === "Files" || layout === "Mixed") {
    const other =
      layout === "Files" ? { [right]: "end" } : { map: { [right]: "end" } };

    return [
      formCall(index, { [left]: values[layout], ...other }),
      formCall(index, { [left]: "end" }, [2322, `[${JSON.stringify(left)}]`]),
    ];
  }

  const at = (value: string | boolean) =>
    layout === "Top" ? { [left]: value } : { map: { [left]: value } };

  return [
    formCall(index, at("end")),
    formCall(index, at(false), [
      2322,
      layout === "Top" ? `[${JSON.stringify(left)}]` : JSON.stringify(left),
    ]),
  ];
}

function submissions({ layout, a, b, rule }: Sample) {
  const left = { [names[a]]: values[layout] };
  const text = { [names[b]]: "end" };
  const right = layout === "Mixed" ? { map: text } : text;

  return Object.entries({
    Left: left,
    Right: right,
    ...(rule === "Open" && {
      Forward: { ...left, ...right },
      Reverse: { ...right, ...left },
    }),
  }).map(([order, fields]) => ({
    order,
    body:
      layout === "Members" || layout === "Packed" || layout === "Deep"
        ? { map: fields }
        : fields,
  }));
}

// Preserve literal percent sequences and Unicode spellings. File names escape
// individual CR and LF bytes, while field names and text use CRLF line breaks.
function dispositions(deep: boolean) {
  return new Map(
    Object.entries(names).map(([token, name]) => {
      const key = deep ? `map[${name}]` : name;

      return [`form-data; name="${key}"`, token];
    })
  );
}

const directNames = dispositions(false);
const deepNames = dispositions(true);

const payloads = new Map([
  [":", "Blank"],
  [":780d0a790d0a7a0d0a", "Lines"],
  [":656e64", "Text"],
  ['; filename="f%22%0A":000aff', "FirstFile"],
  ['; filename="g%0D":0d01', "SecondFile"],
]);

const keys = new Map(
  Object.entries(names).map(([token, name]) => [name, token])
);

// No sample contains a comma. Preserve the empty value after a trailing comma.
function unpack(bytes: Uint8Array) {
  const text = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(bytes);

  const tokens = text.split(",");
  assert.strictEqual(tokens.length % 2, 0);
  const entries = [];

  for (let i = 0; i < tokens.length; i += 2) {
    const name = tokens[i];
    const value = tokens[i + 1];
    assert.isDefined(name);
    const key = keys.get(name);
    assert.isDefined(key, JSON.stringify(name));
    assert.isTrue(value === "" || value === "end");
    entries.push([key, value === "" ? "Blank" : "Text"]);
  }

  return entries;
}

async function observe(request: Request, index: number, layout: Layout) {
  expect(request.url).toBe(`https://wire.test/op${index}`);
  const fields = await parts(request);

  if (layout === "Packed") {
    assert.lengthOf(fields, 1);
    const [part] = fields;
    assert.isDefined(part);
    assert.deepStrictEqual(
      { ...part.headers },
      { "content-disposition": 'form-data; name="map"' }
    );

    return unpack(part.bytes);
  }

  return fields.map(({ headers, bytes }) => {
    const disposition = headers["content-disposition"];
    assert.isDefined(disposition);
    const [prefix, file = ""] = disposition.split(/(?=; filename=)/u);
    assert.isDefined(prefix);
    expect({ ...headers }).toStrictEqual({
      "content-disposition": prefix + file,
      ...(file && { "content-type": "application/octet-stream" }),
    });

    const name = (layout === "Deep" ? deepNames : directNames).get(prefix);
    const key = `${file}:${Buffer.from(bytes).toString("hex")}`;
    const payload = payloads.get(key);
    assert.isDefined(name, prefix);
    assert.isDefined(payload, key);

    return [name, payload];
  });
}

function rejection(
  { layout, a, b, rule }: Sample,
  order: string
): string | undefined {
  if (rule !== "Open") {
    return "Invalid request body";
  }

  if (order !== "Forward" && order !== "Reverse") {
    return undefined;
  }

  if (layout === "Packed") {
    return "Conflicting multipart field map";
  }

  const key = names[order === "Reverse" ? a : b];

  return layout === "Deep"
    ? `Conflicting multipart field map[${key}]`
    : `Conflicting multipart field ${key}`;
}

// A maxLength without an explicit type is a conditional string check.
// propertyNames validates Object.keys, so the path ends with the key index.
const issues = {
  AtMost3: { code: "custom" },
  AtMost4: { code: "too_big", maximum: 4 },
  AtLeast4: { code: "too_small", minimum: 4 },
  NoReplacement: { code: "invalid_format", format: "regex" },
};

function inspect({ layout, rule }: Sample, error: TypeError) {
  if (rule === "Open") {
    return;
  }

  assert.instanceOf(error.cause, z.core.$ZodError);
  const path = layout === "Top" ? [0] : ["map", 0];
  expect(error.cause.issues).toMatchObject([{ ...issues[rule], path }]);
}

const initial = { input: "None", auth: false, sent: false, entries: [] };

describe.each(schemaVersions)("Multipart field identity with %s", (modern) => {
  it("checks logical names and rejects aliases before authorisation", async () => {
    const trace: Observation[] = [{ action: "init", args: [], state: initial }];

    for (const version of ["3.0.4", modern] as const) {
      const rows = cases(version);

      const send = await transport(
        version,
        rows.map((row) => operation(version, row)),
        rows.flatMap(fieldTypes).join("\n")
      );

      for (const [index, row] of rows.entries()) {
        for (const { order, body } of submissions(row)) {
          const input = { ...row, order };

          const { hooks, request } = await send(
            index,
            { body },
            rejection(row, order),
            (error) => {
              inspect(row, error);
            }
          );

          const state = {
            input: { Some: input },
            auth: hooks === "authorize,fetch",
            sent: request !== undefined,
            entries: request ? await observe(request, index, row.layout) : [],
          };

          trace.push(
            { action: "run", args: [input], state },
            { action: "reset", args: [], state: initial }
          );
        }
      }
    }

    expect(trace).toHaveLength(617);
    await expect(checkAllTransitions("names", trace)).resolves.toBe(552);
  });
});
