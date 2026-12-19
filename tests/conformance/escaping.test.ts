import { assert, describe, expect, it } from "vitest";

import { schemaVersions } from "../support.ts";
import { call } from "./client.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { transport } from "./transport.ts";

const media = "application/x-www-form-urlencoded";
const plain = "❤️&+=% *~";
const link = "link/%2b";
const text = { type: "string" };

function operation(version: string) {
  // Prefix both path substitutions so "." remains data, never a dot segment.
  const suffix = version === "3.2.1" ? "{x}/y{copy}" : "{x}/y{x}";
  const path = { name: "x", in: "path", required: true };

  if (version === "2.0") {
    const fields = ["query", "formData"].flatMap((location) =>
      [plain, "tail"].map((name) => ({ name, in: location, ...text }))
    );

    return {
      suffix,
      parameters: [{ ...path, ...text }, ...fields],
      consumes: [media],
    };
  }

  const encoding = {
    [plain]: {},
    [link]: { allowReserved: true },
    tail: {},
  };

  const properties = { [plain]: text, [link]: text, tail: text };
  const schema = { type: "object", properties };
  const content = { [media]: { schema, encoding } };

  const fields = Object.entries(encoding).map(([name, options]) => ({
    name,
    in: "query",
    schema: text,
    ...options,
  }));

  return {
    suffix,
    parameters: [
      { ...path, schema: text },
      ...(version === "3.2.1" ? [{ ...path, name: "copy", schema: text }] : []),
      ...fields,
    ],
    requestBody: { content },
  };
}

const ascii = Array.from({ length: 128 }, (_, index) =>
  String.fromCodePoint(index)
);

const hex = ascii.filter((char) => /[0-9A-Fa-f]/u.test(char));

const syntax = {
  Unreserved: ascii.filter((char) => /[a-zA-Z0-9._-]/u.test(char)),
  Reserved: ascii.filter((char) => "!$(),/:;?@".includes(char)),
  Space: [" "],
  Star: ["*"],
  Tilde: ["~"],
  FormSyntax: ["&", "=", "+"],
  QuerySyntax: ["#", "[", "]"],
  Apostrophe: ["'"],
};

const known = new Set(Object.values(syntax).flat());

const groups = Object.entries({
  ...syntax,
  Unsafe: ascii.filter((value) => value !== "%" && !known.has(value)),
  Unicode: ["é", "水", "💯", "a\u0301"],
  Triplet: hex.flatMap((a) => hex.map((b) => `%${a}${b}`)),
  StrayPercent: ["%", "%A", "%G1", "%1G", "%GG"],
});

const pair = (first: string, left: string, second: string, right: string) => ({
  first,
  left,
  second: { Some: second },
  right,
});

// Every single atom, then every ordered pair of classes. Additional runs
// exercise recovery around a stray percent and case-preserving triplets.
function samples() {
  const rows = groups.flatMap(([first, values]) => [
    ...values.map((left) => ({ first, left, second: "None", right: "" })),
    ...groups.map(([second, [right]]) => {
      const [left] = values;
      assert.isDefined(left);
      assert.isDefined(right);

      return pair(first, left, second, right);
    }),
  ]);

  return [
    ...rows,
    pair("StrayPercent", "%A", "Reserved", "?"),
    pair("Triplet", "%ab", "StrayPercent", "%q"),
    pair("StrayPercent", "%zz", "Triplet", "%2B"),
    pair("Triplet", "%ab", "Triplet", "%fF"),
    pair("StrayPercent", "%", "Triplet", "%2F"),
  ];
}

// Enumerate possible spellings, without choosing an expansion mode.
// New escapes use uppercase UTF-8 octets. Existing triplets retain their case.
function spellings(value: string): [string, string[]][] {
  if (!value) {
    return [["", []]];
  }

  const encoded = Array.from(Buffer.from(value), (byte) => {
    const char = String.fromCodePoint(byte);

    return /^[a-zA-Z0-9._-]$/u.test(char)
      ? char
      : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }).join("");

  const choices: [string, string[]][] = [[value, ["Literal"]]];

  if (value !== encoded) {
    choices.push([encoded, ["Escaped"]]);
  }

  if (value === " ") {
    choices.push(["+", ["Plus"]]);
  }

  return choices;
}

async function observe(request: Request, left: string, right: string) {
  const paths = new Map<string, string[]>();
  const fields = new Map<string, string[]>([["tail=%21", ["Tail"]]]);

  const prefix = "%E2%9D%A4%EF%B8%8F%26%2B%3D%25";

  for (const [a, first] of spellings(left)) {
    for (const [b, second] of spellings(right)) {
      const value = a + b;
      const tokens = [...first, ...second];
      paths.set(`https://wire.test/op0${value}/y${value}`, tokens);
      fields.set(`${prefix}%20%2A~=${value}`, ["PlainName", ...tokens]);
      fields.set(`${prefix}+*%7E=${value}`, ["ContentName", ...tokens]);
      fields.set(`link%2F%252b=${value}`, ["LinkName", ...tokens]);
    }
  }

  function read(raw: string) {
    return raw.split("&").flatMap((field) => {
      const tokens = fields.get(field);
      assert.isDefined(tokens, `${left + right} produced ${raw}`);

      return tokens;
    });
  }

  assert.strictEqual(request.headers.get("Content-Type"), media);
  const separator = request.url.indexOf("?");
  const path = paths.get(request.url.slice(0, separator));
  assert.isDefined(path, request.url);
  const query = read(request.url.slice(separator + 1));

  const form = read(
    Buffer.from(await request.arrayBuffer()).toString("latin1")
  );

  return { path, query, form };
}

function requestInput(version: string, x: string) {
  const fields = {
    [plain]: x,
    ...(version !== "2.0" && { [link]: x }),
    tail: "!",
  };

  return {
    path: version === "3.2.1" ? { x, copy: x } : { x },
    query: fields,
    body: fields,
  };
}

function consumer(version: string) {
  const input = requestInput(version, "%2B");
  const encoded = { [encodeURIComponent(plain)]: "x" };

  return [
    call("wire.op0", JSON.stringify(input)),
    call(
      "wire.op0",
      JSON.stringify({ ...input, path: { x: "x" } }),
      version === "3.2.1" ? [2741, '"path"'] : undefined
    ),
    call("wire.op0", JSON.stringify({ ...input, query: encoded }), [
      2353,
      JSON.stringify(encodeURIComponent(plain)),
    ]),
    call("wire.op0", JSON.stringify({ ...input, body: encoded }), [
      2353,
      JSON.stringify(encodeURIComponent(plain)),
    ]),
  ].join("\n");
}

describe.each(schemaVersions)("URI escaping with %s", (modern) => {
  const initial = { input: "None", path: [], query: [], form: [] };

  async function checkRequests() {
    const trace: Observation[] = [{ action: "init", args: [], state: initial }];
    const cases = samples();
    expect(cases).toHaveLength(769);

    for (const version of ["2.0", "3.0.4", modern] as const) {
      const legacy = version === "2.0";

      const send = await transport(
        version,
        [operation(version)],
        consumer(version)
      );

      for (const { first, left, second, right } of cases) {
        const x = left + right;
        const { request, hooks } = await send(0, requestInput(version, x));

        assert.strictEqual(hooks, "authorize,fetch");
        assert.isDefined(request, x);
        const input = { legacy, first, second };
        const wire = await observe(request, left, right);
        const state = { input: { Some: input }, ...wire };

        trace.push(
          { action: "run", args: [input], state },
          { action: "reset", args: [], state: initial }
        );
      }
    }

    await expect(checkAllTransitions("escaping", trace)).resolves.toBe(624);
  }

  it(
    "preserves escapes and field boundaries in generated requests",
    { timeout: 20_000 },
    checkRequests
  );
});
