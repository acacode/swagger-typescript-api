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

const text = { type: "string" };
const field = { in: "querystring", name: "hint" };
const plain = { "text/plain": { schema: text } };
const whole = { ...field, content: plain };
const named = { in: "query", name: "hint", schema: text };
const path = { in: "path", name: "x", required: true, schema: text };
const form = "application/x-www-form-urlencoded";
const json = "application/json";

const root = "/paths/~1/post/parameters/0";

const pointers = new Map([
  [root, "Parameter"],
  ["/paths/~1/parameters/1", "PathSecond"],
  ["/paths/~1/post/parameters/1", "Second"],
  [`${root}/in`, "Location"],
  [`${root}/content/image~1png`, "Image"],
  [`${root}/content/text~1plain;charset=ascii`, "Encoding"],
  [`${root}/style`, "StyleKey"],
  [`${root}/explode`, "ExplodeKey"],
  [`${root}/allowReserved`, "ReservedKey"],
  [`${root}/allowEmptyValue`, "EmptyKey"],
  ["/paths/~1{x}/post/parameters/0/allowReserved", "PathReservedKey"],
]);

function diagnostic(pointer: string | null) {
  if (pointer === null) {
    return "Override";
  }

  const name = pointers.get(pointer);
  assert.isDefined(name, pointer);

  return { Diagnostic: name };
}

type RecordStep = ReturnType<typeof parameterTrace>["record"];

async function declarations(record: RecordStep) {
  const pairs = {
    Same: [whole, whole],
    Different: [whole, { ...whole, name: "other" }],
    NamedFirst: [named, whole],
    NamedLast: [whole, named],
  } as const;

  for (const [pair, [first, second]] of Object.entries(pairs)) {
    const parameters = [{ ...first, required: true }, second];

    for (const [scope, split] of Object.entries({
      PathItem: 2,
      Operation: 0,
      Across: 1,
    })) {
      const pointer = await declaration(
        "3.2.1",
        parameters.slice(split),
        parameters.slice(0, split)
      );

      record({ Lists: [scope, pair] }, diagnostic(pointer));
    }
  }

  const cases = {
    Schema: { ...field, schema: text },
    Both: { ...whole, schema: text },
    NoMedia: { ...field, content: {} },
    TwoMedia: { ...field, content: { ...plain, [json]: { schema: text } } },
    Binary: { ...field, content: { "image/png": {} } },
    Charset: { ...field, content: { "text/plain;charset=ascii": {} } },
    Style: { ...whole, style: "form" },
    Explode: { ...whole, explode: false },
    Reserved: { ...whole, allowReserved: true },
    AllowEmpty: { ...whole, allowEmptyValue: false },
    OldQuery: whole,
    OldPath: { ...path, allowReserved: true },
  };

  for (const [name, parameter] of Object.entries(cases)) {
    const version = name.startsWith("Old") ? "3.1.2" : "3.2.1";
    record(
      { Declare: name },
      diagnostic(await declaration(version, [parameter]))
    );
  }
}

const tags = { type: "array", items: text };
const schema = { type: "object", properties: { tags }, required: ["tags"] };
const encoding = { tags: { contentType: json } };

const media = {
  Text: plain,
  Json: { [json]: { schema: text } },
  Form: { [form]: { schema: { type: "object", properties: { q: text } } } },
};

const operations = {
  text: [whole],
  json: [{ ...field, content: media.Json }],
  form: [{ ...field, content: media.Form }],
  textRequired: [{ ...whole, required: true }],
  jsonRequired: [{ ...field, content: media.Json, required: true }],
  formRequired: [{ ...field, content: media.Form, required: true }],
  jsonTags: [{ ...field, content: { [json]: { schema } } }],
  formTags: [{ ...field, content: { [form]: { schema, encoding } } }],
  freeText: [{ ...field, content: { "text/plain": {} } }],
  freeForm: [{ ...field, content: { [form]: {} } }],
  simple: [path],
  reserved: [{ ...path, allowReserved: true }],
};

// Invert the exact URL suffix. URL.search loses a bare question mark.
const wires = new Map([
  ["", "NoQuery"],
  ["?", "Question"],
  ["?%22%22", "Quoted"],
  ["?%E9%9B%AA%20%2B%26%23%252f", "Plain"],
  ["?%22%E9%9B%AA%20%2B%26%23%252f%22", "JsonString"],
  ["?%22%5Cud800%22", "JsonEscape"],
  ["?q=%E9%9B%AA+%2B%26%23%252f", "Pairs"],
  ["?%7B%22tags%22%3A%5B%22%E9%9B%AA%22%2C%22a%2Cb%22%5D%7D", "JsonTags"],
  ["?tags=%22%E9%9B%AA%22&tags=%22a%2Cb%22", "FormTags"],
  [
    "/%21%24%26%27%28%29%2A%2B%2C%3B%3D%3A%40%2F%3F%23%5B%5D%252f%25zz%5C",
    "Simple",
  ],
  ["/!$&'()*+,;=:@%2F%3F%23%5B%5D%2f%25zz%5C", "Expanded"],
  ["/.%252E", "LiteralDot"],
]);

const failures = new Map([
  ["Missing querystring parameter hint", "Missing"],
  ["Invalid querystring parameter hint", "Validation"],
  ["Invalid path parameter x", "Validation"],
  ["Expected text for querystring parameter hint", "NeedText"],
  ["Expected a form object for querystring parameter hint", "NeedObject"],
  [
    "Cannot combine a querystring parameter with a base URL query",
    "ExistingQuery",
  ],
  [
    "Cannot combine a querystring parameter with query credentials",
    "QueryAuth",
  ],
  ["Cannot change a querystring parameter in a request hook", "Changed"],
  ["A dot segment would change the request path", "Traversal"],
]);

function observe(
  record: RecordStep,
  input: Raw,
  capture: Awaited<ReturnType<SendParameter>>,
  ...issuePath: (string | number)[]
) {
  const { error, hooks, wire } = capture;

  if (!error) {
    const token = wires.get(wire);
    assert.isDefined(token, wire);
    record(input, { Sent: token }, hooks);

    return;
  }

  if (error instanceof URIError && issuePath[0] === "q") {
    assert.strictEqual(error.message, "Invalid Unicode in form field");
  } else if (error instanceof URIError) {
    assert.strictEqual(error.message, surrogateMessage());
  }

  const reason =
    error instanceof URIError ? "Unicode" : failures.get(error.message);

  assert.isDefined(reason, error.message);

  if (reason === "Validation") {
    assert.strictEqual(
      error.message,
      "Path" in input
        ? "Invalid path parameter x"
        : "Invalid querystring parameter hint"
    );
    validationIssues(invalidType("string", ...issuePath))(error);
  }

  record(input, { Rejected: reason }, hooks);
}

const value = "雪 +&#%2f";

const scalars = {
  Absent: {},
  Empty: { query: "" },
  Value: { query: value },
  Invalid: { query: false },
  Surrogate: { query: "\uD800" },
};

const fields = {
  Absent: {},
  Empty: { query: {} },
  Value: { query: { q: value } },
  Invalid: { query: { q: false } },
  Surrogate: { query: { q: "\uD800" } },
};

const segments = {
  Delimiters: "!$&'()*+,;=:@/?#[]%2f%zz\\",
  Dot: ".",
  EncodedDot: ".%2E",
  Broken: "\uD800",
  Wrong: false,
};

function consumer() {
  const calls = [];

  for (const kind of Object.keys(media)) {
    const id = `wire.${kind.toLowerCase()}`;
    const samples = kind === "Form" ? fields : scalars;
    const invalid = [2322, kind === "Form" ? '"q"' : '"query"'] as const;

    for (const [name, input] of Object.entries(samples)) {
      const reject = name === "Invalid" ? invalid : undefined;

      calls.push(
        call(id, JSON.stringify(input), reject),
        call(
          `${id}Required`,
          JSON.stringify(input),
          name === "Absent" ? [2741, "{}"] : reject
        )
      );
    }
  }

  for (const id of ["wire.jsonTags", "wire.formTags"]) {
    calls.push(
      call(id, '{query: {tags: ["雪"]}}'),
      call(id, "{query: {}}", [2741, "query"]),
      call(id, "{query: {tags: [false]}}", [2322, "false"])
    );
  }

  for (const id of ["wire.simple", "wire.reserved"]) {
    calls.push(call(id, "{}", [2741, "{}"]));

    for (const [sample, x] of Object.entries(segments)) {
      calls.push(
        call(
          id,
          JSON.stringify({ path: { x } }),
          sample === "Wrong" ? [2322, '"x"'] : undefined
        )
      );
    }
  }

  calls.push(
    call("wire.jsonTags", "{query: {tags: []}}"),
    call("wire.formTags", "{query: {tags: []}}", [2322, "tags"]),
    call("wire.freeText", '{query: "value"}'),
    call("wire.freeText", "{query: {}}", [2322, "query"]),
    call("wire.freeForm", "{query: {}}"),
    call("wire.freeForm", '{query: "value"}', [2322, "query"])
  );

  return calls.join("\n");
}

async function representations(record: RecordStep, send: SendParameter) {
  for (const kind of Object.keys(media)) {
    const id = kind.toLowerCase();
    const isForm = kind === "Form";

    for (const [sample, input] of Object.entries(isForm ? fields : scalars)) {
      observe(
        record,
        { Encode: [kind, sample] },
        await send(id, input),
        ...(isForm ? ["q"] : [])
      );
    }

    observe(record, { Required: kind }, await send(`${id}Required`, {}));
  }

  for (const valid of [true, false]) {
    const query = {
      tags: ["雪", "original"],
      toJSON: () => ({ tags: ["雪", valid ? "a,b" : false] }),
    };

    observe(
      record,
      { Project: ["JsonObject", valid] },
      await send("jsonTags", { query }),
      "tags",
      1
    );
    observe(
      record,
      { Project: ["FormObject", valid] },
      await send("formTags", { query: { tags: changingTags(valid) } }),
      "tags",
      1
    );
  }

  observe(
    record,
    { Unsupported: false },
    await send("freeText", { query: {} })
  );
  observe(
    record,
    { Unsupported: true },
    await send("freeForm", { query: "value" })
  );
}

async function conflicts(record: RecordStep, send: SendParameter) {
  const values = {
    Omitted: [{}, ""],
    Marker: [{ query: "" }, "?"],
    Content: [{ query: "ok" }, "?ok"],
  } as const;

  for (const [presence, [input, originalSearch]] of Object.entries(values)) {
    const sources = {
      BaseEmpty: { baseUrl: "https://wire.test?" },
      BaseValue: { baseUrl: "https://wire.test?a=1" },
      Credentials: {
        originalSearch,
        credentials: { query: { token: "secret" } },
      },
      Mutation: {
        originalSearch,
        changeSearch: presence === "Omitted" ? "?" : "",
      },
    };

    for (const [source, options] of Object.entries(sources)) {
      observe(
        record,
        { Existing: [source, presence] },
        await send("text", input, options)
      );
    }
  }
}

describe("Whole query strings", () => {
  it("applies cookies after authorisation and rejects the changed query before fetch", async () => {
    const send = await parameterClient("3.2.1", {
      text: [whole, { in: "cookie", name: "session", schema: text }],
    });

    const result = await send(
      "text",
      { query: "ok", cookies: { session: "token" } },
      {
        originalSearch: "?ok",
        changeSearch: "?changed",
        apply: true,
      }
    );

    expect(result.hooks).toStrictEqual(["Authorize", "Cookies"]);
    expect(result.grouped).toStrictEqual({ session: "token" });
    expect(result.header).toBe("session=token");
    assert.instanceOf(result.error, TypeError);
    expect(result.error.message).toBe(
      "Cannot change a querystring parameter in a request hook"
    );
  });

  it(
    "reserves the entire query and keeps path expansion inside the segment",
    { timeout: 60_000 },
    async () => {
      const { trace, record } = parameterTrace();
      await declarations(record);
      const send = await parameterClient("3.2.1", operations, consumer());
      await representations(record, send);
      await conflicts(record, send);

      for (const reserved of [false, true]) {
        for (const [sample, x] of Object.entries(segments)) {
          const captured = await send(reserved ? "reserved" : "simple", {
            path: { x },
          });

          observe(record, { Path: [reserved, sample] }, captured);
        }
      }

      await expect(checkAllTransitions("wholequery", trace)).resolves.toBe(140);
    }
  );
});
