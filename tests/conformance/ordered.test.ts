import { MultipartParseError } from "@remix-run/multipart-parser";
import { assert, describe, expect, it, vi } from "vitest";
import * as z from "zod/mini";

import * as Sta from "../../src/index.ts";
import type { JsonValue, Raw } from "../../src/ir.ts";
import type {
  ClientOptions,
  Decoded,
  HttpCase,
} from "../../src/runtime/types.ts";
import { doc } from "../support.ts";
import { call, modelClient } from "./client.ts";
import { invalidType, validationIssues } from "./issues.ts";
import type { ExpectedIssue } from "./issues.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { transport } from "./transport.ts";

const mixed = "multipart/mixed";
const text = { type: "string" };
const markdown = { contentType: "text/markdown; charset=utf-8" };
const html = { contentType: "text/html" };
const prefixEncoding = [markdown, html];
const itemEncoding = { contentType: "application/json" };

const plans = {
  Default: {},
  Prefix: { prefixEncoding },
  Tail: { itemEncoding },
  Both: { prefixEncoding, itemEncoding },
};

const location = "https://example.test/One";

const child = {
  contentType: mixed,
  prefixEncoding: [
    {
      ...markdown,
      headers: {
        "Content-Location": {
          required: true,
          schema: { type: "string", const: location },
        },
      },
    },
  ],
  itemEncoding,
};

const nested = {
  schema: {
    type: "array",
    minItems: 2,
    prefixItems: [
      { type: "array", items: text },
      {
        type: "object",
        properties: { tag: text, title: text },
        required: ["title", "tag"],
      },
    ],
    items: false,
  },
  prefixEncoding: [
    child,
    {
      contentType: "multipart/form-data",
      encoding: { tag: markdown, title: html },
    },
  ],
};

const messages = Object.values(plans).map((plan) => ({
  schema: { type: "array", items: text, minItems: 1, maxItems: 3 },
  itemSchema: { type: "string", minLength: 2 },
  ...plan,
}));

const content = (media: JsonValue) => ({ [mixed]: media });

const issues = {
  empty: {
    code: "too_small",
    origin: "array",
    minimum: 1,
    inclusive: true,
    path: [],
  },
  long: {
    code: "too_big",
    origin: "array",
    maximum: 3,
    inclusive: true,
    path: [],
  },
  short: {
    code: "too_small",
    origin: "string",
    minimum: 2,
    inclusive: true,
    path: [],
  },
  missing: invalidType("string", 1, "tag"),
  wrong: { code: "invalid_value", values: [location], path: [] },
} satisfies Record<string, ExpectedIssue>;

const invalidArray = (issue: ExpectedIssue) => ({
  message: "Invalid request body",
  issue,
  result: "InvalidArray",
});

const invalidItem = (index: number) => ({
  message: `Invalid request body item ${index}`,
  issue: issues.short,
  result: "InvalidItem",
});

const refusals = new Map([
  ["Empty", invalidArray(issues.empty)],
  ["Four", invalidArray(issues.long)],
  ["ShortFirst", invalidItem(0)],
  ["ShortLast", invalidItem(2)],
  [
    "MissingTag",
    {
      message: "Invalid request body",
      issue: issues.missing,
      result: "MissingField",
    },
  ],
]);

const samples = {
  Empty: [],
  One: ["春1"],
  Two: ["春1", "夏2"],
  Three: ["春1", "夏2", "秋3"],
  Four: ["春1", "夏2", "秋3", "冬4"],
  ShortFirst: ["x"],
  ShortLast: ["春1", "夏2", "x"],
};

const forms = {
  Complete: { title: "題3", tag: "札4" },
  MissingTag: { title: "題3" },
};

const declarations = [...messages, nested];

function consumer(direction: "send" | "receive") {
  const checks = declarations.map((media, index) => {
    const lines = direction === "send" ? "[string, ...string[]]" : "string[]";

    const expected =
      media === nested
        ? `[${lines}, {tag: string; title: string}]`
        : "[string, string?, string?]";

    const actual =
      direction === "receive"
        ? `Reply<typeof client.mail.read${index}>`
        : `Body<typeof client.wire.op${index}>`;

    return `type Parts${index} = Assert<Equal<${actual}, ${expected}>>;`;
  });

  if (direction === "receive") {
    return checks.join("\n");
  }

  for (const index of messages.keys()) {
    for (const body of Object.values(samples)) {
      const reject = body.length === 0 || body.length > 3;
      checks.push(
        call(
          `wire.op${index}`,
          JSON.stringify({ body }),
          reject ? [2322, '"body"'] : undefined
        )
      );
    }
  }

  const method = `wire.op${messages.length}`;

  for (const [sample, form] of Object.entries(forms)) {
    const body = [["朝1", "夜2"], form];
    checks.push(
      call(
        method,
        JSON.stringify({ body }),
        sample === "Complete" ? undefined : [2741, JSON.stringify(form)]
      )
    );
  }

  checks.push(
    call(
      method,
      '{body: [{/*TS2353*/tag/*end*/: "tag", title: "title"}, /*TS2739*/["朝1"]/*end*/]}'
    )
  );

  return checks.join("\n");
}

function part(type: string, value: string, headers = "") {
  const payload = type === "application/json" ? JSON.stringify(value) : value;

  return `${headers}Content-Type: ${type}\r\n\r\n${payload}\r\n`;
}

function frame(boundary: string, parts: string[]) {
  const frames = parts.map((value) => `--${boundary}\r\n${value}`).join("");

  return `${frames}--${boundary}--\r\n`;
}

function series(types: string[], values: string[]) {
  expect(types).toHaveLength(values.length);

  return types.map((type, index) => {
    const value = values[index];
    assert.isDefined(value);

    return part(type, value);
  });
}

function boundaryOf(request: Request) {
  const type = request.headers.get("Content-Type") ?? "";

  const boundary = /^multipart\/mixed; boundary=(?<boundary>[\w-]+)$/u.exec(
    type
  )?.groups?.["boundary"];

  assert.isDefined(boundary, type);

  return boundary;
}

const codecs = new Map([
  ["text/plain", "Plain"],
  ["text/markdown;charset=utf-8", "Markdown"],
  ["text/html", "Html"],
  ["application/json", "Json"],
]);

async function sentParts(request: Request, values: string[]) {
  const bytes = Buffer.from(await request.arrayBuffer());

  const types = [
    ...bytes.toString().matchAll(/^Content-Type: (?<type>[^\r\n]+)\r$/gmu),
  ].map(({ groups }) => {
    const type = groups?.["type"];
    assert.isDefined(type);

    return type;
  });

  const expected = frame(boundaryOf(request), series(types, values));
  expect(bytes).toStrictEqual(Buffer.from(expected));

  return {
    Sent: types.map((type) => {
      const token = codecs.get(type);
      assert.isDefined(token, type);

      return token;
    }),
  };
}

const locationLine = "Content-Location: https://example.test/One\r\n";

function disposition(name: string) {
  return `Content-Disposition: form-data; name="${name}"\r\n`;
}

async function sentForm(request: Request) {
  const bytes = Buffer.from(await request.arrayBuffer());
  const outer = boundaryOf(request);
  const wire = bytes.toString();

  const inner = /multipart\/mixed; boundary=(?<boundary>[\w-]+)/u.exec(wire)
    ?.groups?.["boundary"];

  const form = /multipart\/form-data; boundary=(?<boundary>[\w-]+)/u.exec(wire)
    ?.groups?.["boundary"];

  assert.isDefined(inner);
  assert.isDefined(form);
  expect(new Set([outer, inner, form]).size).toBe(3);

  const ordered = frame(inner, [
    part("text/markdown;charset=utf-8", "朝1", locationLine),
    part("application/json", "夜2"),
  ]);

  const named = frame(form, [
    part("text/html", "題3", disposition("title")),
    part("text/markdown;charset=utf-8", "札4", disposition("tag")),
  ]);

  expect(bytes).toStrictEqual(
    Buffer.from(
      frame(outer, [
        part(`multipart/mixed; boundary=${inner}`, ordered),
        part(`multipart/form-data; boundary=${form}`, named),
      ])
    )
  );

  return "Attached";
}

type Reply = HttpCase<string, number, Decoded<string, JsonValue>>;

type CreateClient = (options: ClientOptions) => {
  mail: Record<string, () => Promise<Reply>>;
};

const failures = [
  { expected: issues.wrong, reason: "WrongLocation" },
  { expected: issues.missing, reason: "MissingField" },
  { expected: issues.short, reason: "InvalidItem" },
  { expected: issues.long, reason: "InvalidArray" },
];

function reason(
  { cause }: Extract<Reply["body"], { kind: "invalid" }>,
  unexpected?: string
) {
  if (cause instanceof MultipartParseError) {
    assert.strictEqual(cause.constructor, MultipartParseError);

    return "BrokenFrame";
  }

  if (cause instanceof z.core.$ZodError) {
    const [issue] = cause.issues;

    const result = failures.find(
      ({ expected }) => expected.code === issue?.code
    );

    assert.isDefined(result, cause.message);
    validationIssues(result.expected)({ cause });

    return result.reason;
  }

  assert.instanceOf(cause, TypeError);

  if (cause.message === "Expected at least one multipart item") {
    return "NoParts";
  }

  if (cause.message === "Missing multipart header content-location") {
    return "MissingLocation";
  }

  assert.isDefined(unexpected, cause.message);
  expect(cause.message).toBe(`Unexpected multipart content type ${unexpected}`);

  return "WrongMedia";
}

async function receiver() {
  const paths: Raw = {};

  for (const [index, media] of declarations.entries()) {
    paths[`/mail/${index}`] = {
      get: {
        operationId: `read${index}`,
        tags: ["mail"],
        responses: { "2XX": { description: "Mail", content: content(media) } },
      },
    };
  }

  const source = doc({
    openapi: "3.2.1",
    info: { title: "Mail", version: "1" },
    paths,
  });

  const { url, check } = await modelClient(source);
  await check(consumer("receive"));

  const { createClient } = await vi.importActual<{
    createClient: CreateClient;
  }>(url);

  return async (
    index: number,
    wire: string,
    data: JsonValue,
    unexpected?: string
  ) => {
    const headers = {
      "Content-Type": 'multipart/mixed; boundary="Outer"',
      "X-Revision": "2",
    };

    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(wire, { status: 201, headers }));

    const client = createClient({ baseUrl: "https://wire.test", fetch });
    const read = client.mail[`read${index}`];
    assert.isDefined(read);
    const reply = await read();
    expect(fetch).toHaveBeenCalledOnce();
    const [request] = fetch.mock.calls[0] ?? [];
    assert.instanceOf(request, Request);
    expect(request).toMatchObject({
      method: "GET",
      url: `https://wire.test/mail/${index}`,
    });
    expect(reply).toMatchObject({ status: 201, ok: true, match: "2XX" });
    expect([...reply.headers]).toStrictEqual([...new Headers(headers)]);
    const { body } = reply;

    if (body.kind === "invalid") {
      return reason(body, unexpected);
    }

    expect(body).toStrictEqual({ kind: "decoded", contentType: mixed, data });

    return "Decoded";
  };
}

const plain = "text/plain";
const md = "text/markdown; charset=utf-8";
const json = "application/json";

const peer = new Map([
  ["Default", [plain, plain, plain, plain]],
  ["Prefix", [md, "text/html", plain, plain]],
  ["Tail", [json, json, json, json]],
  ["Both", [md, "text/html", json, json]],
]);

function incoming(values: string[], offers: string[], accepts: string[]) {
  const types = offers.slice(0, values.length);
  const index = types.findIndex((type, i) => type !== accepts[i]);
  const actual = types[index];
  const unexpected = accepts[index] === plain ? actual?.split(";")[0] : actual;

  return { wire: frame("Outer", series(types, values)), unexpected };
}

interface Variation {
  first?: string;
  last?: string;
  tag?: string;
  header?: string;
  unexpected?: string;
  boundary?: string;
}

function* replies() {
  const latin = "text/markdown; charset=iso-8859-1";
  const first = part(md, "昼5", locationLine);
  const last = part(json, "星6");
  const title = part("text/html", "題7", disposition("title"));
  const tag = part(md, "札8", disposition("tag"));

  const changes = {
    Original: {},
    Absent: { first: part(md, "昼5") },
    Adjacent: { first: part(md, "昼5"), last: part(json, "星6", locationLine) },
    Parent: { first: part(md, "昼5"), header: locationLine },
    Different: {
      first: part(md, "昼5", "Content-Location: https://example.test/Two\r\n"),
    },
    Charset: { first: part(latin, "昼5", locationLine), unexpected: latin },
    Swapped: {
      first: part(json, "星6", locationLine),
      last: part(md, "昼5"),
      unexpected: json,
    },
    Renamed: { tag: part(md, "札8", disposition("wrong")) },
    Boundary: { boundary: "Wrong" },
  };

  for (const [change, variant] of Object.entries<Variation>(changes)) {
    const ordered = frame("Child", [
      variant.first ?? first,
      variant.last ?? last,
    ]);

    const named = frame("Names", [variant.tag ?? tag, title]);

    const wire = frame("Outer", [
      part(
        `multipart/mixed; boundary=${variant.boundary ?? "Child"}`,
        ordered,
        variant.header
      ),
      part("multipart/form-data; boundary=Names", named),
    ]);

    yield { change, wire, unexpected: variant.unexpected };
  }
}

const prefixPointer =
  "/paths/~1mail/post/requestBody/content/multipart~1mixed/prefixEncoding/0/prefixEncoding";

async function declare(
  encoding: JsonValue,
  expected: { message: string; pointer: string; outcome: string }
) {
  const media = {
    ...nested,
    prefixEncoding: [encoding, ...nested.prefixEncoding.slice(1)],
  };

  const source = doc({
    openapi: "3.2.1",
    info: { title: "Mail", version: "1" },
    paths: {
      "/mail": {
        post: {
          requestBody: { content: content(media) },
          responses: { 204: { description: "Sent" } },
        },
      },
    },
  });

  const result = await Sta.generate({ source });
  assert.isFalse(result.ok);

  expect(result.diagnostics).toStrictEqual([
    {
      severity: "error",
      code: "INPUT_MULTIPART",
      message: expected.message,
      source: {
        uri: "memory:/openapi",
        pointer: expected.pointer,
      },
    },
  ]);

  return expected.outcome;
}

async function requestSender() {
  const send = await transport(
    "3.2.1",
    declarations.map((media) => ({
      requestBody: { required: true, content: content(media) },
    })),
    consumer("send")
  );

  return async (index: number, sample: string, body: JsonValue) => {
    const refusal = refusals.get(sample);

    const capture = await send(
      index,
      { body },
      refusal?.message,
      refusal && validationIssues(refusal.issue)
    );

    expect(capture.hooks).toBe(capture.request ? "authorize,fetch" : "");

    if (capture.request) {
      assert.strictEqual(capture.request.url, `https://wire.test/op${index}`);

      return capture.request;
    }

    assert.isDefined(refusal);

    return refusal.result;
  };
}

describe("ordered multipart in OpenAPI 3.2.1", () => {
  it(
    "preserves part order, nested header scope and named fields",
    { timeout: 60_000 },
    async () => {
      const submit = await requestSender();
      const receive = await receiver();
      const initial = { input: "None", outcome: "Idle" };

      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      function record(input: Raw, outcome: JsonValue) {
        trace.push(
          {
            action: "run",
            args: [input],
            state: { input: { Some: input }, outcome },
          },
          { action: "reset", args: [], state: initial }
        );
      }

      for (const [index, plan] of Object.keys(plans).entries()) {
        const accepts = peer.get(plan);
        assert.isDefined(accepts);

        for (const [sample, values] of Object.entries(samples)) {
          const sent = await submit(index, sample, [...values]);
          record(
            { Send: [plan, sample] },
            sent instanceof Request ? await sentParts(sent, values) : sent
          );

          for (const [sender, offers] of peer) {
            if (!values.length && sender !== "Default") {
              continue;
            }

            const { wire, unexpected } = incoming(values, offers, accepts);
            record(
              { Receive: [plan, sender, sample] },
              await receive(index, wire, values, unexpected)
            );
          }
        }
      }

      for (const [sample, form] of Object.entries(forms)) {
        const sent = await submit(messages.length, sample, [
          ["朝1", "夜2"],
          form,
        ]);

        record(
          { Attach: sample === "Complete" },
          sent instanceof Request ? await sentForm(sent) : sent
        );
      }

      const variants = [...replies()];
      expect(new Set(variants.map(({ wire }) => wire)).size).toBe(
        variants.length
      );

      for (const { change, wire, unexpected } of variants) {
        const data = [["昼5", "星6"], { title: "題7", tag: "札8" }];
        record(
          { Reply: change },
          await receive(messages.length, wire, data, unexpected)
        );
      }

      record(
        { Declare: "MixedModes" },
        await declare(
          { ...child, encoding: {} },
          {
            message: "Use either named or positional encodings.",
            pointer: prefixPointer,
            outcome: "ConflictingEncodings",
          }
        )
      );
      record(
        { Declare: "DynamicHeader" },
        await declare(
          {
            ...child,
            prefixEncoding: [
              {
                ...markdown,
                headers: {
                  "Content-Location": { required: true, schema: text },
                },
              },
            ],
          },
          {
            message:
              "A required multipart request header needs a fixed string value.",
            pointer: `${prefixPointer}/0/headers/Content-Location`,
            outcome: "NoHeaderValue",
          }
        )
      );
      await expect(checkAllTransitions("ordered", trace)).resolves.toBe(282);
    }
  );
});
