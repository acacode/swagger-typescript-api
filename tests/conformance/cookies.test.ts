import { assert, describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { call } from "./client.ts";
import { invalidType, validationIssues } from "./issues.ts";
import {
  changingTags,
  declaration,
  parameterClient,
  parameterTrace,
  surrogateMessage,
} from "./parameter-client.ts";
import type { SendParameter } from "./parameter-client.ts";
import { checkAllTransitions } from "./trace.ts";

const schema = { type: "string" };
const tag = { in: "cookie", name: "tag", schema };
const raw = { ...tag, style: "cookie" };
const tags = { ...tag, schema: { type: "array", items: schema } };
const data = { in: "cookie", name: "data", schema: { type: "object" } };
const literal = { ...data, style: "cookie" };
const form = { ...tag, style: "form" };

const operations = {
  escaped: [tag],
  expanded: [{ ...form, allowReserved: true }],
  literal: [raw],
  repeated: [{ ...tags, style: "cookie" }],
  keys: [data],
  literalKeys: [literal],
  optional: [tags],
  required: [{ ...tags, required: true }],
  ordered: [tags, literal],
};

type RecordStep = ReturnType<typeof parameterTrace>["record"];

type Capture = Awaited<ReturnType<SendParameter>>;

async function normalise(record: RecordStep) {
  const pointers = new Map([
    ["/paths/~1/post/parameters/0/style", "StyleKey"],
    ["/paths/~1/post/parameters/0/explode", "Explode"],
    ["/paths/~1/post/parameters/0/allowReserved", "AllowReserved"],
  ]);

  function result(pointer: string | null) {
    if (pointer === null) {
      return "Accepted";
    }

    const field = pointers.get(pointer);
    assert.isDefined(field, pointer);

    return { Diagnostic: field };
  }

  const flags = {
    Default: {},
    Joined: { explode: false },
    Reserved: { allowReserved: true },
  };

  const styles = { Legacy: form, Form: form, Raw: raw };

  for (const [style, parameter] of Object.entries(styles)) {
    const version = style === "Legacy" ? "3.1.2" : "3.2.1";

    for (const [flag, option] of Object.entries(flags)) {
      const pointer = await declaration(version, [{ ...parameter, ...option }]);
      record({ Declare: [style, flag] }, result(pointer));
    }
  }

  record("OldStyle", result(await declaration("3.1.2", [raw])));
}

const failures = new Map([
  ["Missing cookie parameter tag", "Missing"],
  ["Invalid cookie parameter tag", "Validation"],
  ["Cannot encode cookie parameter tag", "BadValue"],
  ["Cannot encode cookie parameter a=b", "BadKey"],
  ['Cannot encode cookie parameter "a"', "BadQuotedKey"],
  ["Cannot encode cookie parameter session", "BadAuth"],
  ["Provide applyCookies to send cookie parameters", "NoHook"],
]);

function rejected(record: RecordStep, input: Raw, { hooks, error }: Capture) {
  assert.isDefined(error);

  if (error instanceof URIError) {
    assert.strictEqual(error.message, surrogateMessage());
  }

  const reason =
    error instanceof URIError ? "Unicode" : failures.get(error.message);

  assert.isDefined(reason, error.message);

  if (reason === "Validation") {
    const index = "Project" in input ? [1] : [];
    validationIssues(invalidType("string", ...index))(error);
  }

  record(input, { Rejected: reason }, hooks);
}

const samples = {
  Blank: ["", ""],
  Symbols: [
    "!$&'()*+=:@/?#[]",
    "%21%24%26%27%28%29%2A%2B%3D%3A%40%2F%3F%23%5B%5D",
  ],
  Triples: ["%2f%zz", "%252f%25zz"],
  Space: [" ", "%20"],
  Quote: ['"', "%22"],
  Quoted: ['"abc"', "%22abc%22"],
  QuotedBlank: ['""', "%22%22"],
  Opening: ['"abc', "%22abc"],
  Closing: ['abc"', "abc%22"],
  Internal: ['"a"b"', "%22a%22b%22"],
  QuotedComma: ['"a,b"', "%22a%2Cb%22"],
  QuotedSemicolon: ['"a;b"', "%22a%3Bb%22"],
  QuotedSpace: ['"a b"', "%22a%20b%22"],
  QuotedBackslash: ['"a\\b"', "%22a%5Cb%22"],
  QuotedEscape: ['"a\\"b"', "%22a%5C%22b%22"],
  QuotedLine: ['"a\nb"', "%22a%0Ab%22"],
  QuotedUtf8: ['"雪"', "%22%E9%9B%AA%22"],
  Comma: [",", "%2C"],
  Semicolon: [";", "%3B"],
  Backslash: ["\\", "%5C"],
  Newline: ["\n", "%0A"],
  Utf8: ["雪", "%E9%9B%AA"],
  Surrogate: ["\uD800"],
  Invalid: [false],
} as const;

async function scalars(record: RecordStep, send: SendParameter, mode: string) {
  for (const [sample, [value, escaped]] of Object.entries(samples)) {
    const input = { Scalar: [mode, sample] };

    const capture = await send(
      mode.toLowerCase(),
      { cookies: { tag: value } },
      { apply: true }
    );

    if (capture.error) {
      rejected(record, input, capture);
      continue;
    }

    const { wire, header, grouped, hooks } = capture;
    assert.strictEqual(wire, "");

    const alternatives = [
      [value, "Original"],
      [escaped, "Percent"],
      [sample === "Triples" ? "%2f%25zz" : undefined, "Mixed"],
    ] as const;

    const found = alternatives.find(
      ([text]) => text !== undefined && header === `tag=${text}`
    );

    if (header === undefined) {
      assert.deepStrictEqual(grouped, { tag: value });
      record(input, { Sent: "Group" }, hooks);
    } else {
      assert.isDefined(found, header);
      const [text, token] = found;
      assert.deepStrictEqual(grouped, { tag: text });
      record(input, { Sent: token }, hooks);
    }
  }
}

const deliveries = [
  ["Unset", undefined, undefined],
  ["Original", "tag=", { tag: "" }],
  ["QuotedList", `tag=""; tag="a%2Cb"; tag='`, { tag: ['""', '"a%2Cb"', "'"] }],
  ["EncodedKey", "a%3Db=x", { "a%3Db": "x" }],
  ["EncodedQuotedKey", "%22a%22=x", { "%22a%22": "x" }],
  ["Changed", "tag=%E9%9B%AA; tag=a%2Cb", { tag: ["%E9%9B%AA", "a%2Cb"] }],
  [
    "Ordered",
    "tag=%E9%9B%AA; tag=x%25; code=42; tag=last%2C",
    { tag: ["%E9%9B%AA", "x%25", "last%2C"], code: "42" },
  ],
  [
    "Override",
    "code=42; tag=secret; session=s",
    { tag: "secret", code: "42", session: "s" },
  ],
] as const;

function observe(record: RecordStep, input: Raw, capture: Capture) {
  if (capture.error) {
    rejected(record, input, capture);

    return;
  }

  const { wire, header, grouped, hooks } = capture;
  assert.strictEqual(wire, "");
  const found = deliveries.find(([, line]) => header === line);
  assert.isDefined(found, header);
  const [token, , values] = found;
  assert.deepStrictEqual(grouped, values);
  record(input, { Sent: token }, hooks);
}

const inputs = {
  Absent: {},
  EmptyList: { tag: [] },
  EmptyString: { tag: [""] },
};

function scalarCalls(mode: string) {
  return Object.entries(samples).map(([sample, [value]]) =>
    call(
      `wire.${mode.toLowerCase()}`,
      JSON.stringify({ cookies: { tag: value } }),
      sample === "Invalid" ? [2322, '"tag"'] : undefined
    )
  );
}

const requiredErrors = new Map<string, readonly [number, string]>([
  ["Absent", [2741, '"cookies"']],
  ["EmptyList", [2322, '"tag"']],
] as const);

const modes = ["Escaped", "Expanded", "Literal"];

function consumer() {
  const calls = modes.flatMap(scalarCalls);

  for (const [sample, cookies] of Object.entries(inputs)) {
    const input = JSON.stringify({ cookies });
    calls.push(
      call("wire.optional", input),
      call("wire.required", input, requiredErrors.get(sample))
    );
  }

  for (const id of ["wire.keys", "wire.literalKeys"]) {
    calls.push(
      call(id, '{ cookies: {data: {"a=b": "x"}} }'),
      call(id, '{ cookies: {data: "x"} }', [2322, "data"])
    );
  }

  calls.push(
    call("wire.optional", ""),
    "client.wire./*TS2554*/required/*end*/();",
    call("wire.repeated", '{cookies: {tag: ["a", "b"]}}'),
    call("wire.repeated", '{cookies: {tag: "a"}}', [2322, "tag"]),
    call(
      "wire.ordered",
      '{cookies: {tag: ["雪", "x%"], data: {code: 42, tag: "last%2C"}}}'
    ),
    call("wire.ordered", "{cookies: {tag: [1]}}", [2322, "1"])
  );

  return calls.join("\n");
}

async function presence(record: RecordStep, send: SendParameter) {
  for (const required of [false, true]) {
    for (const [sample, cookies] of Object.entries(inputs)) {
      for (const apply of [false, true]) {
        const input = { Presence: [required, sample, apply] };
        const id = required ? "required" : "optional";
        observe(record, input, await send(id, { cookies }, { apply }));
      }
    }
  }
}

async function ordered(record: RecordStep, send: SendParameter) {
  const cookies = { tag: ["雪", "x%"], data: { code: 42, tag: "last%2C" } };

  const schemes = {
    Unchanged: {},
    Replace: { cookies: { tag: "secret", session: "s" } },
    Unsafe: { cookies: { session: "bad;" } },
    UnsafeQuoted: { cookies: { session: '"bad;"' } },
  };

  for (const [scheme, credentials] of Object.entries(schemes)) {
    for (const apply of [false, true]) {
      const capture = await send(
        "ordered",
        { cookies },
        { apply, credentials }
      );

      observe(record, { Order: [scheme, apply] }, capture);
    }
  }
}

describe("Cookie delivery", () => {
  it(
    "preserves the order and bytes of repeated values and checks the captured projection",
    { timeout: 60_000 },
    async () => {
      const { trace, record } = parameterTrace();
      await normalise(record);

      const legacy = await parameterClient(
        "3.1.2",
        { grouped: [form] },
        scalarCalls("Grouped").join("\n")
      );

      const send = await parameterClient("3.2.1", operations, consumer());
      await scalars(record, legacy, "Grouped");

      for (const mode of modes) {
        await scalars(record, send, mode);
      }

      await presence(record, send);
      await ordered(record, send);

      for (const isRaw of [false, true]) {
        for (const quoted of [false, true]) {
          const name = quoted ? '"a"' : "a=b";
          const field = { cookies: { data: { [name]: "x" } } };

          const key = await send(isRaw ? "literalKeys" : "keys", field, {
            apply: true,
          });

          observe(record, { Key: [isRaw, quoted] }, key);
        }
      }

      for (const valid of [false, true]) {
        const repeated = { tag: ['""', '"a%2Cb"', valid ? "'" : '"a,b"'] };
        observe(
          record,
          { Repeated: valid },
          await send("repeated", { cookies: repeated }, { apply: true })
        );

        const cookies = { tag: changingTags(valid) };
        observe(
          record,
          { Project: valid },
          await send("optional", { cookies }, { apply: true })
        );
      }

      await expect(checkAllTransitions("cookies", trace)).resolves.toBe(268);
    }
  );
});
