import { MultipartParseError } from "@remix-run/multipart-parser";
import { assert, describe, expect, it, vi } from "vitest";
import * as z from "zod/mini";

import type {
  ClientOptions,
  Decoded,
  HttpCase,
} from "../../src/runtime/types.ts";
import { doc, schemaVersions } from "../support.ts";
import { modelClient } from "./client.ts";
import { invalidType } from "./issues.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";

const media = "multipart/form-data";

function api(openapi: string) {
  const file = openapi === "3.0.4" ? { type: "string", format: "binary" } : {};

  const meta = {
    type: "object",
    properties: { id: { type: "integer" } },
    required: ["id"],
  };

  const text = { type: "string" };
  const list = { type: "array", items: text };

  function response(v: typeof text, required: boolean) {
    const schema = {
      type: "object",
      properties: { v, meta, file },
      required: required ? ["v", "meta", "file"] : ["meta", "file"],
    };

    return { description: "Reply", content: { [media]: { schema } } };
  }

  // A malformed exact match must never fall through to a more permissive branch.
  const responses = {
    200: response(text, true),
    "2XX": response(list, false),
    422: response(list, true),
    default: response(text, false),
  };

  return doc({
    openapi,
    info: { title: "Replies", version: "1" },
    paths: { "/files": { get: { operationId: "read", responses } } },
  });
}

const consumer = `
  const reply = await client.files.read();
  type Branches = Assert<Equal<typeof reply.match, "200" | "2XX" | "422" | "default">>;
  type Fields = {file: Blob; meta: {id: number}};
  type Failure = {kind: "invalid"; cause: unknown} | {kind: "untyped"; data: unknown};
  type ResponseBody<T> = Failure | {kind: "decoded"; contentType: "multipart/form-data"; data: Fields & T};
  type Empty = {kind: "empty"};
  switch (reply.match) {
    case "200":
      type Ok = Assert<Equal<typeof reply.status, 200>>;
      type Scalar = Assert<Equal<typeof reply.body, ResponseBody<{v: string}>>>;
      break;
    case "422":
      type ErrorStatus = Assert<Equal<typeof reply.status, 422>>;
      type List = Assert<Equal<typeof reply.body, ResponseBody<{v: string[]}>>>;
      break;
    case "2XX":
      type Range = Assert<Equal<typeof reply.status, number>>;
      type OptionalList = Assert<Equal<typeof reply.body, ResponseBody<{v?: string[]}> | Empty>>;
      break;
    case "default":
      type Fallback = Assert<Equal<typeof reply.status, number>>;
      type OptionalScalar = Assert<Equal<typeof reply.body, ResponseBody<{v?: string}> | Empty>>;
      break;
  }
  if (reply.body.kind === "decoded") {
    const file: Blob = reply.body.data.file;
    const id: number = reply.body.data.meta.id;
  } else {
    // untyped, empty and invalid replies have no guaranteed file
    reply.body./*TS2339*/data/*end*/.file;
  }
`;

// Literal MIME fragments keep the wire encoding independent of FormData.
// The same name can occur on either side of unrelated JSON and file parts.
const values = {
  Missing: "",
  Plain: "--A:b\r\nContent-Disposition: form-data; name=v\r\n\r\nfalse\r\n",
  Latin:
    '--A:b\r\nContent-Disposition: form-data; name="v"\r\nContent-Type: text/plain; charset=iso-8859-1\r\n\r\né\r\n',
};

const siblings =
  '--A:b\r\nContent-Disposition: form-data; name="meta"\r\nContent-Type: application/vnd.test+json\r\n\r\n{"id":7}\r\n' +
  '--A:b\r\nContent-Disposition: form-data; name="file"; filename="a;b.bin"\r\nContent-Type: application/octet-stream\r\n\r\n\u0000\u00FF\r\n';

const end = "--A:b--\r\n";
const contentType = `${media}; boundary="A:b"`;

// A comma inside a quoted parameter is distinct from a second header.
function headersFor(type: string, includeMalformed: boolean) {
  const profiles = {
    Token: `${type.toUpperCase()}; profile={v}`,
    Quoted: `${type}; profile="a,b;c"`,
  };

  if (!includeMalformed) {
    return profiles;
  }

  return {
    ...profiles,
    DuplicateParameter: `${type}; profile=a; PROFILE=b`,
    DuplicateHeader: `${type}\r\nContent-Type: ${type}`,
    Unclosed: `${type}; profile="a`,
    BareParameter: `${type}; profile`,
    EmptySubtype: type.replace(/\/[^;]+/u, "/"),
    Wildcard: type.replace(/\/[^;]+/u, "/*"),
    Space: type.replace("/", "/no "),
  };
}

function* variants(left: string, right: string) {
  const wire = left + siblings + right + end;
  yield { variant: "Original", wire };
  yield {
    variant: "UpperFilename",
    wire: wire.replace("filename=", "FILENAME="),
  };

  // MIME parameter names are case-insensitive (RFC 2045 §5.1).
  // Change only the first occurrence of v. Plain has no explicit type.
  const text = left || right;

  if (text) {
    const upper = text.replace("form-data; name=", "FORM-DATA; NAME=");
    yield { variant: "UpperCase", wire: wire.replace(text, upper) };
  }

  const parts = {
    Text:
      text === values.Plain ? "text/plain" : "text/plain; charset=iso-8859-1",
    Json: "application/vnd.test+json",
    File: "application/octet-stream",
  };

  for (const [part, type] of Object.entries(parts)) {
    if (part === "Text" && !text) {
      continue;
    }

    const labelled =
      part === "Text" && text === values.Plain
        ? wire.replace("name=v\r\n", "name=v\r\nContent-Type: text/plain\r\n")
        : wire;

    const headers = headersFor(type, !left && right === values.Latin);

    for (const [syntax, header] of Object.entries(headers)) {
      yield {
        variant: { ContentType: [part, syntax] },
        wire: labelled.replace(type, header),
      };
    }
  }
}

// RFC 2046 §5.1.1 permits a colon inside a quoted boundary. A matching
// delimiter in the body alone cannot make the header valid.
function* messages() {
  for (const [first, left] of Object.entries(values)) {
    for (const [last, right] of Object.entries(values)) {
      for (const change of variants(left, right)) {
        yield { first, last, type: contentType, ...change };
      }
    }
  }

  const wire = siblings + values.Latin + end;
  const name = 'form-data; name="v"';
  const latin = "iso-8859-1";

  // Rejecting duplicate parameters is a client choice to avoid ambiguity.
  const changes = {
    NoName: wire.replace(name, "form-data"),
    WrongDisposition: wire.replace(name, 'attachment; name="v"'),
    BrokenQuote: wire.replace(name, 'form-data; name="v'),
    DuplicateName: wire.replace(name, 'form-data; name=x; name="v"'),
    EmptyBoundary: wire.replaceAll("A:b", ""),
    BadBoundary: wire.replaceAll("A:b", "A@b"),
    UnquotedBoundary: wire,
    DuplicateBoundary: wire,
    MissingBoundary: wire,
    Truncated: wire.slice(0, -end.length),
    BadClosingDelimiter: wire.replace(end, "--A:bXY\r\n"),
    Transfer: wire.replace(
      name,
      `${name}\r\nContent-Transfer-Encoding: binary`
    ),
    BadText: wire.replace(latin, "utf-8"),
    UnknownCharset: wire.replace(latin, "unsupported"),
    WrongMedia: wire.replace("text/plain", "application/xml"),
    BrokenJson: wire.replace('{"id":7}', "{"),
    WrongSchema: wire.replace('{"id":7}', '{"id":"7"}'),
    OtherMedia: wire,
  };

  const types = new Map([
    ["EmptyBoundary", contentType.replace("A:b", "")],
    ["DuplicateBoundary", `${media}; boundary=x; boundary="A:b"`],
    ["BadBoundary", contentType.replace("A:b", "A@b")],
    ["UnquotedBoundary", `${media}; boundary=A:b`],
    ["MissingBoundary", media],
    ["OtherMedia", contentType.replace(media, "multipart/mixed")],
  ]);

  for (const [variant, body] of Object.entries(changes)) {
    yield {
      first: "Missing",
      last: "Latin",
      variant,
      type: types.get(variant) ?? contentType,
      wire: body,
    };
  }
}

interface Fields {
  v?: string | string[];
  file: File;
  meta: object;
}

type Reply = HttpCase<string, number, Decoded<string, Fields>>;

type CreateClient = (options: ClientOptions) => {
  files: { read(): Promise<Reply> };
};

const tokens = new Map([
  ["false", "Plain"],
  ["é", "Latin"],
]);

function token(value: string) {
  const result = tokens.get(value);
  assert.isDefined(result, value);

  return result;
}

const fileTypes = new Map([
  ["application/octet-stream", "Octets"],
  ["application/octet-stream; profile={v}", "WithToken"],
  ['application/octet-stream; profile="a,b;c"', "WithQuote"],
]);

const validation = [
  ["MissingText", invalidType("string", "v")],
  ["MissingList", invalidType("array", "v")],
  ["InvalidId", invalidType("number", "meta", "id")],
] as const;

function validationReason(error: z.core.$ZodError) {
  const [issue] = error.issues;

  const match = validation.find(
    ([, { expected }]) =>
      issue?.code === "invalid_type" && issue.expected === expected
  );

  assert.isDefined(match);
  expect(error.issues).toMatchObject([match[1]]);

  return match[0];
}

const diagnostics = new Map([
  ["Unexpected repeated multipart field v", "RepeatedScalar"],
  ["Invalid or unsupported form-data part headers", "PartHeaders"],
  ["Duplicate disposition parameter name", "DuplicateFieldName"],
  ["Invalid multipart body or boundary", "InvalidBoundary"],
  [
    "Invalid multipart content type multipart/form-data; boundary=A:b",
    "BoundarySyntax",
  ],
  ["Duplicate content type parameter boundary", "RepeatedBoundary"],
  [
    "Unexpected multipart content type application/xml; charset=iso-8859-1",
    "UnsupportedMedia",
  ],
]);

function partSyntax(message: string, bytes: Buffer) {
  if (message === "Duplicate content type parameter profile") {
    return "DuplicateParameter";
  }

  const prefix = "Invalid multipart content type ";
  assert.isTrue(message.startsWith(prefix), message);
  const type = message.slice(prefix.length);
  // Duplicate headers appear folded in the diagnostic.
  const raw = type.replace(", ", "\r\nContent-Type: ");
  assert.include(bytes.toString("latin1"), `Content-Type: ${raw}\r\n`, message);

  if (type.includes(", ")) {
    return "DuplicateHeader";
  }

  if (type.endsWith('; profile="a')) {
    return "Unclosed";
  }

  if (type.endsWith("; profile")) {
    return "BareParameter";
  }

  const [essence] = type.split(";");
  assert.isDefined(essence);

  if (essence.endsWith("/")) {
    return "EmptySubtype";
  }

  if (essence.endsWith("/*")) {
    return "Wildcard";
  }

  assert.include(essence, "/no ", message);

  return "Space";
}

function reason(
  { cause }: Extract<Reply["body"], { kind: "invalid" }>,
  bytes: Buffer
) {
  if (cause instanceof z.core.$ZodError) {
    return validationReason(cause);
  }

  // External error text can vary between parser and engine versions.
  if (cause instanceof MultipartParseError) {
    assert.strictEqual(cause.constructor, MultipartParseError);

    return "MultipartParseFailure";
  }

  if (cause instanceof SyntaxError) {
    return "JsonSyntax";
  }

  if (cause instanceof RangeError) {
    assert.propertyVal(cause, "code", "ERR_ENCODING_NOT_SUPPORTED");

    return "UnsupportedCharset";
  }

  assert.instanceOf(cause, TypeError);

  if ("code" in cause) {
    assert.strictEqual(cause.code, "ERR_ENCODING_INVALID_ENCODED_DATA");

    return "InvalidBytes";
  }

  return (
    diagnostics.get(cause.message) ?? {
      PartType: partSyntax(cause.message, bytes),
    }
  );
}

async function observe(body: Reply["body"], bytes: Buffer) {
  if (body.kind === "invalid") {
    assert.notProperty(body, "data");

    return { body: { Invalid: reason(body, bytes) }, file: "NoFile" };
  }

  if (body.kind === "untyped") {
    assert.instanceOf(body.data, Blob);
    assert.deepEqual(Buffer.from(await body.data.bytes()), bytes);

    return { body: "Untyped", file: "NoFile" };
  }

  assert.strictEqual(body.contentType, media);
  const { file, meta, ...rest } = body.data;
  expect(meta).toStrictEqual({ id: 7 });
  assert.instanceOf(file, File);
  assert.strictEqual(file.name, "a;b.bin");
  const type = fileTypes.get(file.type);
  assert.isDefined(type, file.type);
  expect([...(await file.bytes())]).toStrictEqual([0, 255]);

  if (!Object.hasOwn(rest, "v")) {
    assert.deepEqual(rest, {});

    return { body: "Omitted", file: type };
  }

  expect(Object.keys(rest)).toStrictEqual(["v"]);
  assert.isDefined(rest.v);

  const value = Array.isArray(rest.v)
    ? { Array: rest.v.map(token) }
    : { Scalar: token(rest.v) };

  return { body: value, file: type };
}

const initial = {
  input: "None",
  status: 0,
  ok: false,
  branch: "Idle",
  body: "Pending",
  file: "NoFile",
};

describe("typed multipart replies", () => {
  it.each(["3.0.4", ...schemaVersions])(
    "checks all response branches in OpenAPI %s",
    { timeout: 60_000 },
    async (openapi) => {
      const { url, check } = await modelClient(api(openapi));
      await check(consumer);

      const { createClient } = await vi.importActual<{
        createClient: CreateClient;
      }>(url);

      let response: Response;

      const client = createClient({
        baseUrl: "https://wire.test",
        async fetch() {
          return await Promise.resolve(response);
        },
      });

      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      // A missed replacement must not count as a different header variant.
      const cases = [...messages()];

      const wires = new Set(
        cases.map(({ type, wire }) => JSON.stringify([type, wire]))
      );

      expect(wires.size).toBe(cases.length);

      for (const status of [200, 201, 299, 300, 422, 503]) {
        for (const { first, last, variant, type, wire } of cases) {
          const input = { status, first, last, variant };
          const bytes = Buffer.from(wire, "latin1");

          const headers = {
            "Content-Type": type,
            "X-Revision": String(trace.length),
          };

          response = new Response(bytes, { status, headers });
          const reply = await client.files.read();
          expect([...reply.headers]).toStrictEqual([...new Headers(headers)]);

          const state = {
            input: { Some: input },
            status: reply.status,
            ok: reply.ok,
            branch: `Status${reply.match}`,
            ...(await observe(reply.body, bytes)),
          };

          trace.push(
            { action: "receive", args: [input], state },
            { action: "reset", args: [], state: initial }
          );
        }
      }

      expect(trace).toHaveLength(1 + 2 * 702);
      await expect(checkAllTransitions("replies", trace)).resolves.toBe(1404);
    }
  );
});
