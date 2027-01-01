import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { assert, describe, expect, it, vi } from "vitest";

import * as Sta from "../../src/index.ts";
import type { JsonValue } from "../../src/ir.ts";
import type {
  CallOptions,
  ClientOptions,
  Decoded,
  HttpCase,
} from "../../src/runtime/types.ts";
import { parts as formParts } from "../conformance/transport.ts";
import { consumerDiagnostics } from "../consumer.ts";
import type { FetchMode } from "../support.ts";
import { doc, fetchModes, generateForMode, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
import { execute, runExample } from "./process.ts";

const mixed = "multipart/mixed";
const form = "multipart/form-data";
const text = { type: "string" };
const file = { $ref: "#/components/schemas/Image" };

const gallery = {
  schema: {
    type: "array",
    minItems: 1,
    maxItems: 4,
    prefixItems: [
      { type: "object", required: ["title"], properties: { title: text } },
      file,
    ],
    items: text,
  },
  prefixEncoding: [
    {},
    { contentType: "image/*" },
    { contentType: "text/markdown" },
  ],
  itemEncoding: { contentType: "application/json" },
};

function source(media: JsonValue, type = mixed, { responseOnly = false } = {}) {
  const content = { [type]: { $ref: "#/components/mediaTypes/Message" } };

  return doc({
    openapi: "3.2.1",
    components: {
      schemas: { Image: { maxLength: 3 } },
      headers: {
        Location: {
          required: true,
          schema: { type: "string", const: "https://example.test/One" },
        },
        NoId: { schema: false },
      },
      mediaTypes: { Message: media },
    },
    paths: {
      "/mail": {
        post: {
          operationId: "exchange",
          ...(!responseOnly && { requestBody: { content } }),
          responses: { "2XX": { description: "Received", content } },
        },
      },
    },
  });
}

type Exchange<Data> = (
  input: { body?: unknown },
  call?: CallOptions
) => Promise<HttpCase<"2XX", number, Decoded<string, Data>>>;

async function client<Data = unknown>(
  media: JsonValue,
  type = mixed,
  options?: { responseOnly?: boolean; mode?: FetchMode }
) {
  const directory = await temporaryClientDirectory();

  const generated = await generateForMode(
    source(media, type, options),
    options?.mode ?? "zod"
  );

  await Sta.write(generated, { directory });

  const { createClient } = await vi.importActual<{
    createClient: (options: ClientOptions) => {
      mail: { exchange: Exchange<Data> };
    };
  }>(pathToFileURL(join(directory, "index.ts")).href);

  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementation(
      async () => await Promise.resolve(new Response(null, { status: 204 }))
    );

  const authorize = vi.fn<NonNullable<ClientOptions["authorize"]>>(() => ({}));

  const { exchange } = createClient({
    baseUrl: "https://example.test",
    fetch,
    authorize,
  }).mail;

  function respond(body: BodyInit, boundary = "inner") {
    fetch.mockResolvedValueOnce(
      new Response(body, {
        status: 201,
        headers: { "content-type": `${type}; boundary="${boundary}"` },
      })
    );
  }

  return { exchange, fetch, authorize, respond };
}

const fileOf = (count: number, type = "image/png") =>
  new Blob([new Uint8Array(count)], { type });

function frame(type: string, body: BlobPart, extra = "") {
  return new Blob([`Content-Type: ${type}\r\n${extra}\r\n`, body]);
}

function message(boundary: string, ...parts: BlobPart[]) {
  return new Blob([
    ...parts.flatMap((part) => [`--${boundary}\r\n`, part, "\r\n"]),
    `--${boundary}--\r\n`,
  ]);
}

async function expectMultipartRequest(
  fetch: Awaited<ReturnType<typeof client>>["fetch"],
  parts: Blob[],
  nestedTail?: Blob[]
) {
  expect(fetch).toHaveBeenCalledOnce();
  const [request] = fetch.mock.calls[0] ?? [];
  assert.instanceOf(request, Request);
  const header = request.headers.get("content-type");

  const boundary = /^multipart\/mixed; boundary=(?<boundary>[\w-]+)$/u.exec(
    header ?? ""
  )?.groups?.["boundary"];

  assert.isDefined(boundary);
  const wire = await request.arrayBuffer();
  const expected = [...parts];

  if (nestedTail) {
    const inner = /multipart\/mixed; boundary=(?<boundary>[\w-]+)/u.exec(
      new TextDecoder().decode(wire)
    )?.groups?.["boundary"];

    assert.isDefined(inner);
    assert.notEqual(inner, boundary);
    expected.push(
      frame(`multipart/mixed; boundary=${inner}`, message(inner, ...nestedTail))
    );
  }

  await expect(
    message(boundary, ...expected).arrayBuffer()
  ).resolves.toStrictEqual(wire);
}

describe("OpenAPI 3.2 ordered multipart", () => {
  it("keeps empty arrays in standalone contracts", async () => {
    const result = await pets({
      source: source({ schema: { type: "array", items: text } }),
      client: false,
    });

    await expect(
      consumerDiagnostics(
        result,
        "const empty: api.ExchangeInput = { body: [] };"
      )
    ).resolves.toStrictEqual([]);
  });

  it.each([
    { media: { schema: { type: "array" } }, item: "new Blob()" },
    { media: { itemSchema: text }, item: '"part"' },
    {
      media: {
        schema: { type: "array", prefixItems: [text], items: false },
      },
      item: '"part"',
    },
  ])(
    "requires a first part only when a body is supplied for $media",
    async ({ media, item }) => {
      const { exchange, fetch, authorize } = await client(media);
      await expect(exchange({ body: [] })).rejects.toThrow(
        "Expected at least one multipart item"
      );
      expect(authorize).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();

      const result = await pets({ source: source(media) });
      await expect(
        consumerDiagnostics(
          result,
          `
        const { exchange } = api.createClient().mail;
        exchange({});
        exchange({ body: [${item}] });
        exchange({ /*TS2322*/body/*end*/: [] });
        `
        )
      ).resolves.toStrictEqual([]);
    }
  );

  it("chooses a common representation for the sequence and each JSON part", async () => {
    const integer = { type: "integer" };
    const exact = { ...integer, format: "int64" };
    const base = { type: "object", required: ["id", "count"] };

    const media = {
      schema: {
        type: "array",
        items: { ...base, properties: { count: integer } },
      },
      itemSchema: {
        anyOf: [
          { ...base, properties: { id: integer, count: exact } },
          { ...base, properties: { id: exact, count: integer } },
        ],
      },
      itemEncoding: { contentType: "application/json" },
    };

    const result = await pets({ source: source(media) });
    await expect(
      consumerDiagnostics(
        result,
        `
        const part = { id: 9007199254740993n, count: 2 };
        const ok: api.ExchangeInput = { body: [part] };
        const wrong = { id: 9007199254740992, count: 2n };
        const bad: api.ExchangeInput = { body: [/*TS2322*/wrong/*end*/] };
        `
      )
    ).resolves.toStrictEqual([]);

    const { exchange, fetch, respond } = await client(media);
    const body = [{ id: 9_007_199_254_740_993n, count: 2 }];
    const part = frame("application/json", '{"id":9007199254740993,"count":2}');
    respond(message("inner", part));
    const reply = await exchange({ body });
    await expectMultipartRequest(fetch, [part]);
    expect(reply.body).toMatchObject({ kind: "decoded", data: body });
  });

  it.each(["items", "itemSchema"])(
    "shares the int64 format from %s across ordered parts",
    async (sourceKey) => {
      const integer = { type: "integer" };
      const exact = { ...integer, format: "int64" };

      const media = {
        schema: {
          type: "array",
          items: sourceKey === "items" ? exact : integer,
        },
        itemSchema: sourceKey === "items" ? integer : exact,
        itemEncoding: { contentType: "application/json" },
      };

      const result = await pets({ source: source(media) });
      await expect(
        consumerDiagnostics(
          result,
          `
      const input: api.ExchangeInput = { body: [1n] };
      // The shared format applies to the entire sequence.
      const invalid: api.ExchangeInput = { body: [/*TS2322*/1/*end*/] };
      declare const reply: api.ExchangeResult;
      if (reply.body.kind === "decoded") {
        type Item = Assert<Equal<typeof reply.body.data[number], bigint>>;
      }
    `
        )
      ).resolves.toStrictEqual([]);
      const body = [1n, 9_007_199_254_740_993n];
      const parts = body.map((item) => frame("application/json", String(item)));
      const { exchange, fetch, respond } = await client(media);
      respond(message("inner", ...parts));
      const reply = await exchange({ body });
      await expectMultipartRequest(fetch, parts);
      expect(reply.body).toMatchObject({ kind: "decoded", data: body });
    }
  );

  it.each([-1, 0.5, 1.5])(
    "keeps the codec and array validator consistent for malformed maxItems %s",
    async (maxItems) => {
      const body = ["one", "two", "three"];
      const encoding = { contentType: "text/plain" };

      const { exchange, respond, fetch } = await client({
        schema: { type: "array", items: text, maxItems },
        prefixEncoding: [encoding, encoding],
        itemEncoding: encoding,
      });

      const parts = body.map((item) => frame("text/plain", item));
      respond(message("inner", ...parts));
      const reply = await exchange({ body });
      await expectMultipartRequest(fetch, parts);
      expect(reply.body).toMatchObject({ kind: "decoded", data: body });
    }
  );

  it("encodes schema and media prefixes independently and preserves opaque bytes", async () => {
    const { exchange, fetch, respond } = await client(gallery);

    const image = new Blob([Uint8Array.of(0xff, 0, 0x80)], {
      type: "image/png",
    });

    const parts = [
      frame("application/json", '{"title":"桜"}'),
      frame("image/png", image),
      frame("text/markdown", "猫\n"),
      frame("application/json", '"blue"'),
    ];

    respond(message("inner", ...parts));

    const reply = await exchange({
      body: [{ title: "桜" }, image, "猫\n", "blue"],
    });

    await expectMultipartRequest(fetch, parts);
    assert(reply.body.kind === "decoded");
    const { data } = reply.body;
    assert(Array.isArray(data));
    const values: unknown[] = data;
    const [metadata, bytes, caption, colour] = values;
    expect([metadata, caption, colour]).toStrictEqual([
      { title: "桜" },
      "猫\n",
      "blue",
    ]);
    assert.instanceOf(bytes, Blob);
    expect(bytes.type).toBe("image/png");
    await expect(bytes.arrayBuffer()).resolves.toStrictEqual(
      await image.arrayBuffer()
    );
  });

  it("types raw prefix items as Blobs in requests and responses", async () => {
    const result = await pets({ source: source(gallery) });
    await expect(
      consumerDiagnostics(
        result,
        `
      const input: api.ExchangeInput = {body:[{title:"ok"},new Blob(),"caption"]};
      const short: api.ExchangeInput = {body:[{title:"ok"}]};
      // The second part must be binary.
      const invalid: api.ExchangeInput = {body:[{title:"ok"},/*TS2322*/"bad"/*end*/]};
      declare const reply: api.ExchangeResult;
      if(reply.body.kind === "decoded"){
        const value: Blob | undefined = reply.body.data[1];
      }
    `
      )
    ).resolves.toStrictEqual([]);
  });

  it("ignores unused encodings, and rejects invalid lengths and media before authorisation", async () => {
    const { exchange, fetch, authorize } = await client(gallery);
    const start = { title: "short" };

    for (const body of [
      [],
      [start, fileOf(4)],
      [start, fileOf(1, "text/plain")],
      [start, fileOf(1), "a", "b", "c"],
    ]) {
      await expect(exchange({ body })).rejects.toThrow(TypeError);
    }

    expect(fetch).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
    await exchange({ body: [start] });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("diagnoses positional encodings combined with named encodings at the reference target", async () => {
    const result = await Sta.generate({
      source: source({ ...gallery, encoding: {} }, form),
    });

    expect(result).toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: "INPUT_MULTIPART",
          source: { pointer: "/components/mediaTypes/Message/prefixEncoding" },
        },
      ],
    });
  });
});

const series = { type: "array", items: { type: "integer", format: "int64" } };

const imageStream = {
  itemSchema: file,
  itemEncoding: { contentType: "image/*" },
};

function iterator(
  reply: Awaited<ReturnType<Exchange<AsyncIterable<unknown>>>>
) {
  assert(reply.body.kind === "decoded");

  return reply.body.data[Symbol.asyncIterator]();
}

function openStream(textValue = "") {
  const cancel = vi.fn<() => void>();

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of new TextEncoder().encode(textValue)) {
        controller.enqueue(Uint8Array.of(byte));
      }
    },
    cancel,
  });

  return { stream, cancel };
}

describe.each(fetchModes)("Multipart responses (%s)", (mode) => {
  const options = { responseOnly: true, mode };

  it("keeps parts with empty headers in wire order", async () => {
    const { exchange, respond } = await client(
      { schema: { type: "array", items: text } },
      mixed,
      options
    );

    respond(message("inner", "\r\none", frame("text/plain", "two")));
    await expect(exchange({})).resolves.toMatchObject({
      body: { kind: "decoded", data: ["one", "two"] },
    });

    const value = "--inner\r\n\r\ntwo";
    respond(message("inner", frame("text/plain", value), "\r\n"));
    await expect(exchange({})).resolves.toMatchObject({
      body: { kind: "decoded", data: [value, ""] },
    });
  });

  it("streams empty headers across reads without changing blank lines in the body", async () => {
    const { exchange, respond } = await client<AsyncIterable<string>>(
      { itemSchema: text },
      mixed,
      options
    );

    const value = "猫\r\n\r\nx--inner\r\n\r\nend";

    const { stream, cancel } = openStream(
      `preamble\r\n--inner \t\r\n\r\n${value}\r\n--inner\r\n\r\ntwo\r\n--inner--`
    );

    respond(stream);
    const reader = iterator(await exchange({}));
    await expect(reader.next()).resolves.toStrictEqual({ value, done: false });
    await expect(reader.next()).resolves.toStrictEqual({
      value: "two",
      done: false,
    });
    await reader.return?.();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("rejects a form part with empty headers before a named part", async () => {
    const schema = { type: "object", properties: { title: text } };
    const { exchange, respond } = await client({ schema }, form, options);
    respond(
      message(
        "inner",
        "\r\nmissing name",
        'Content-Disposition: form-data; name="title"\r\n\r\nx'
      )
    );
    await expect(exchange({})).resolves.toMatchObject({
      body: { kind: "invalid" },
    });
  });

  it("preserves leading U+FEFF in declared text with an empty filename", async () => {
    const media = {
      schema: { type: "object", properties: { title: text } },
      encoding: { title: { contentType: "text/markdown" } },
    };

    const { exchange, respond } = await client(media, form, options);

    const disposition =
      'Content-Disposition: form-data; name="title"; filename=""\r\n';

    respond(message("inner", frame("text/markdown", "\uFEFFx", disposition)));
    await expect(exchange({})).resolves.toMatchObject({
      body: { kind: "decoded", data: { title: "\uFEFFx" } },
    });
  });

  it("uses leading U+FEFF to select the tagged form with an empty filename", async () => {
    const schema = {
      type: "object",
      required: ["kind"],
      oneOf: [
        { properties: { kind: { const: "x" }, tags: text } },
        {
          properties: {
            kind: { const: "\uFEFFx" },
            tags: { type: "array", items: text },
          },
        },
      ],
    };

    const { exchange, respond } = await client({ schema }, form, options);
    respond(
      message(
        "inner",
        'Content-Disposition: form-data; name="tags"\r\n\r\none',
        'Content-Disposition: form-data; name="kind"; filename=""\r\n\r\n\uFEFFx'
      )
    );
    await expect(exchange({})).resolves.toMatchObject({
      body: { kind: "decoded", data: { kind: "\uFEFFx", tags: ["one"] } },
    });
  });

  it("preserves leading U+FEFF in complete and streamed ordered form fields", async () => {
    const value = "\uFEFFx";

    const itemSchema = {
      type: "object",
      properties: { tag: { ...text, const: value } },
      required: ["tag"],
    };

    for (const media of [
      { schema: { type: "array", items: itemSchema } },
      { itemSchema },
    ]) {
      const { exchange, respond } = await client<
        unknown[] | AsyncIterable<unknown>
      >(media, form, options);

      respond(
        message(
          "inner",
          frame(
            "text/plain",
            value,
            'Content-Disposition: form-data; name="tag"\r\n'
          )
        )
      );
      const { body } = await exchange({});
      assert(body.kind === "decoded");
      await expect(Array.fromAsync(body.data)).resolves.toStrictEqual([
        { tag: value },
      ]);
    }
  });

  it.each([form, mixed])(
    "decodes %s text with its declared charset and profile",
    async (type) => {
      const contentType = "text/plain; charset=iso-8859-1; profile=V2";

      const media =
        type === form
          ? {
              schema: { type: "object", properties: { tag: text } },
              encoding: { tag: { contentType } },
            }
          : {
              schema: { type: "array", items: text },
              itemEncoding: { contentType },
            };

      const disposition =
        type === form ? 'Content-Disposition: form-data; name="tag"\r\n' : "";

      const { exchange, respond } = await client(media, type, options);

      const part = (mime: string) =>
        message("inner", frame(mime, Uint8Array.of(0xe9), disposition));

      respond(part(contentType));
      await expect(exchange({})).resolves.toMatchObject({
        body: { kind: "decoded", data: type === form ? { tag: "é" } : ["é"] },
      });
      respond(part(contentType.toLowerCase()));
      await expect(exchange({})).resolves.toMatchObject({
        body: { kind: "invalid" },
      });

      await expect(
        Sta.generate({ source: source(media, type) })
      ).resolves.toMatchObject({
        ok: false,
        diagnostics: [{ code: "INPUT_MULTIPART" }],
      });
    }
  );

  it("preserves a case-sensitive profile on a nested response", async () => {
    const contentType = "multipart/mixed; profile=V2";

    const media = {
      schema: { type: "array", items: { type: "array", items: text } },
      itemEncoding: { contentType },
    };

    const { exchange, respond } = await client(media, mixed, options);
    const inner = message("nested", "\r\nfirst", frame("text/plain", "value"));
    respond(message("inner", frame(`${contentType}; boundary=nested`, inner)));
    await expect(exchange({})).resolves.toMatchObject({
      body: { kind: "decoded", data: [["first", "value"]] },
    });
  });

  it("allows empty HTTP parameters without relaxing MIME part syntax", async () => {
    const { exchange, fetch } = await client(
      { schema: { type: "array", items: text } },
      mixed,
      options
    );

    const read = async (header: string, type = "text/plain") => {
      fetch.mockResolvedValueOnce(
        new Response(message("inner", frame(type, "x")), {
          status: 201,
          headers: { "content-type": header },
        })
      );

      return await exchange({});
    };

    const header = "multipart/mixed; ; boundary=inner;";
    await expect(read(header)).resolves.toMatchObject({
      body: { kind: "decoded", data: ["x"] },
    });
    await expect(
      read("MULTIPART/MIXED; BOUNDARY=inner", "Text/Plain")
    ).resolves.toMatchObject({ body: { kind: "decoded", data: ["x"] } });
    await expect(read(header, "text/plain;")).resolves.toMatchObject({
      body: { kind: "invalid" },
    });
    await expect(read(`${header} boundary=x`)).resolves.toMatchObject({
      body: { kind: "invalid" },
    });
  });
});

describe("Multipart sequences", () => {
  it("rejects inherited sequence items before validating or sending multipart data", async () => {
    const { exchange, fetch, authorize } = await client({
      schema: { type: "array", items: text },
    });

    const inherited: string[] = [];
    inherited[1] = "second";
    const get = vi.fn<() => string>(() => "inherited");
    Object.setPrototypeOf(inherited, Object.defineProperty([], 0, { get }));
    await expect(exchange({ body: inherited })).rejects.toThrow(TypeError);
    expect(get).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();

    const body = Object.assign(["own"], {
      [Symbol.iterator]: () => ["other"].values(),
    });

    await exchange({ body });
    const [request] = fetch.mock.lastCall ?? [];
    assert.instanceOf(request, Request);
    await expect(request.text()).resolves.toContain("\r\n\r\nown\r\n");
  });

  it("validates each item while the connection stays open", async () => {
    const { stream, cancel } = openStream(
      "--inner\r\nContent-Type: image/png\r\n\r\n猫\r\n--inner\r\nContent-Type: image/png\r\n\r\n1234\r\n--inner\r\n"
    );

    const { exchange, respond } =
      await client<AsyncIterable<unknown>>(imageStream);

    respond(stream);
    const reader = iterator(await exchange({ body: [fileOf(2)] }));
    const first = await reader.next();
    const value: unknown = first.value;
    assert.instanceOf(value, Blob);
    await expect(value.text()).resolves.toBe("猫");
    await expect(reader.next()).rejects.toMatchObject({
      issues: [{ path: [] }],
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBeFalsy();
  });

  it("aborts a pending read", async () => {
    const { stream, cancel } = openStream();

    const { exchange, respond } =
      await client<AsyncIterable<unknown>>(imageStream);

    respond(stream);
    const controller = new AbortController();
    const reader = iterator(await exchange({}, { signal: controller.signal }));
    const pending = reader.next();
    controller.abort();
    await expect(pending).rejects.toBe(controller.signal.reason);
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBeFalsy();
  });

  it.each(["unread", "waiting"])(
    "releases a %s multipart reader",
    async (state) => {
      const { stream, cancel } = openStream();

      const { exchange, respond } =
        await client<AsyncIterable<unknown>>(imageStream);

      respond(stream);
      const reader = iterator(await exchange({}));
      const pending = state === "unread" ? undefined : reader.next();
      await reader.return?.();
      await expect(pending ?? reader.next()).resolves.toMatchObject({
        done: true,
      });
      expect(cancel).toHaveBeenCalledOnce();
      expect(stream.locked).toBeFalsy();
    }
  );

  it("validates both complete arrays and item schemas before authorising and after decoding", async () => {
    const media = {
      schema: { ...series, minItems: 2 },
      itemSchema: { type: "integer", minimum: 0 },
    };

    const { exchange, respond, authorize, fetch } = await client(media);

    for (const body of [[1n], [1n, -1n]]) {
      await expect(exchange({ body })).rejects.toThrow(TypeError);
    }

    expect(authorize).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    const first = frame("text/plain", "9223372036854775807");
    respond(message("inner", first));
    respond(message("inner", first, frame("text/plain", "-1")));
    respond(message("inner", first, frame("text/plain", "0")));

    for (let index = 0; index < 2; index += 1) {
      await expect(exchange({})).resolves.toMatchObject({
        status: 201,
        body: { kind: "invalid" },
      });
    }

    await expect(exchange({})).resolves.toMatchObject({
      body: { kind: "decoded", data: [9_223_372_036_854_775_807n, 0n] },
    });
  });

  it("checks the framed byte budget for complete messages in both directions", async () => {
    const { exchange, respond, authorize, fetch } = await client({
      schema: { type: "array", items: {} },
    });

    const payload = new Blob([new Uint8Array(16 * 1024 * 1024)]);
    await expect(exchange({ body: [payload] })).rejects.toThrow(RangeError);
    expect(authorize).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    respond(message("inner", frame("application/octet-stream", payload)));
    await expect(exchange({})).resolves.toMatchObject({
      body: {
        kind: "invalid",
        cause: { message: "Response sequence exceeds its size limit" },
      },
    });
  });

  it("preserves binary media parameters or rejects values that Blob would change", async () => {
    const { exchange, respond } = await client({
      schema: { type: "array", items: {} },
      itemEncoding: { contentType: "image/*" },
    });

    respond(message("inner", frame("image/png; profile=One", "data")));
    await expect(exchange({})).resolves.toMatchObject({
      body: { kind: "invalid" },
    });
    respond(
      message("inner", frame("image/png; profile=one; charset=UTF-8", "data"))
    );
    await expect(exchange({})).resolves.toMatchObject({
      body: {
        kind: "decoded",
        data: [{ type: "image/png; profile=one; charset=utf-8" }],
      },
    });
  });

  it.each([{}, { description: "Any part" }, { allOf: [{ title: "Any" }] }])(
    "applies unconstrained itemSchema %j without narrowing a typed prefix to a Blob",
    async (itemSchema) => {
      const { exchange, respond } = await client({
        schema: { type: "array", prefixItems: [text], items: {} },
        itemSchema,
      });

      respond(
        message(
          "inner",
          frame("text/plain", "title"),
          frame("application/octet-stream", "data")
        )
      );
      await expect(
        exchange({ body: ["title", new Blob(["data"])] })
      ).resolves.toMatchObject({
        body: { kind: "decoded", data: ["title", expect.any(Blob)] },
      });
    }
  );

  it("validates MIME framing and part types independently of the schema", async () => {
    const { exchange, respond } = await client({ schema: series });
    const valid = "--inner\r\nContent-Type: text/plain\r\n\r\n1\r\n--inner--";

    for (const messageText of [
      valid.replace("--inner", "xx--inner"),
      valid.replace("--inner\r\n", "--inner\n"),
      `${valid}\n`,
      `${valid}x`,
      valid.slice(0, -1),
      valid.replace("text/plain", "application/json"),
      "--inner--",
    ]) {
      respond(messageText);
      await expect(exchange({})).resolves.toMatchObject({
        status: 201,
        match: "2XX",
        body: { kind: "invalid" },
      });
    }

    respond(`Preamble\r\n${valid}\r\nEpilogue`);
    await expect(exchange({})).resolves.toMatchObject({
      body: { kind: "decoded", data: [1n] },
    });
  });
});

describe("Positional encoding", () => {
  it("selects one codec per position without expanding array values", async () => {
    const { exchange, respond, fetch } = await client({
      schema: {
        type: "array",
        prefixItems: [{ type: "array", items: text }],
        items: text,
      },
      prefixEncoding: [{}, { contentType: "text/markdown" }],
      itemEncoding: { contentType: "application/json" },
    });

    const word = gs.text({ alphabet: 'ab☁桜+"\r\n', maxSize: 8 });
    await new Hegel(async (tc) => {
      const first = tc.draw(gs.arrays(word, { maxSize: 3 }));
      const rest = tc.draw(gs.arrays(word, { maxSize: 6 }));
      const body = [first, ...rest];

      const parts = [
        frame("application/json", JSON.stringify(first)),
        ...rest.map((value, index) =>
          index === 0
            ? frame("text/markdown", value)
            : frame("application/json", JSON.stringify(value))
        ),
      ];

      respond(message("inner", ...parts));
      await expect(exchange({ body })).resolves.toMatchObject({
        body: { kind: "decoded", data: body },
      });
      const [request] = fetch.mock.lastCall ?? [];
      assert.instanceOf(request, Request);

      const boundary = request.headers
        .get("content-type")
        ?.split("boundary=")[1];

      assert.isDefined(boundary);
      await expect(request.arrayBuffer()).resolves.toStrictEqual(
        await message(boundary, ...parts).arrayBuffer()
      );
    })
      .settings({ testCases: 35 })
      .databaseKey("sta.multipart32-prefix")
      .run();
  });

  it("diagnoses a structured form style that cannot occupy a single position", async () => {
    const pair = {
      type: "object",
      properties: { tags: { type: "array", items: text } },
    };

    const result = await Sta.generate({
      source: source(
        {
          schema: { type: "array", items: pair },
          itemEncoding: { explode: true },
        },
        form
      ),
    });

    expect(result).toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: "INPUT_MULTIPART",
          source: {
            pointer: "/components/mediaTypes/Message/itemEncoding/explode",
          },
        },
      ],
    });
  });

  it("retains repeated names in ordered form data", async () => {
    const pair = { type: "object", properties: { tag: text } };

    const { exchange, fetch, respond, authorize } = await client(
      { schema: { type: "array", items: pair } },
      form
    );

    const body = [{ tag: "first" }, { tag: "second" }];
    await expect(
      exchange({ body: [{ tag: "ok", extra: true }] })
    ).rejects.toThrow(TypeError);
    expect(authorize).not.toHaveBeenCalled();
    respond(
      message(
        "inner",
        ...body.map(({ tag }) =>
          frame(
            "text/plain",
            tag,
            'Content-Disposition: form-data; name="tag"\r\n'
          )
        )
      )
    );
    await expect(exchange({ body })).resolves.toMatchObject({
      body: { kind: "decoded", data: body },
    });
    const [request] = fetch.mock.calls[0] ?? [];
    assert.instanceOf(request, Request);
    const data = await request.formData();
    expect([...data]).toStrictEqual([
      ["tag", "first"],
      ["tag", "second"],
    ]);
  });
});

const pairSchema = {
  type: "array",
  minItems: 2,
  prefixItems: [text, file],
  items: false,
};

const pairEncoding = {
  contentType: mixed,
  prefixEncoding: [
    { contentType: "text/markdown" },
    { contentType: "image/png" },
  ],
};

const pairParts = [
  frame("text/markdown", "桜"),
  frame("image/png", Uint8Array.of(0, 2, 255)),
];

describe("Nested multipart messages", () => {
  it("requires parts in nested messages and accepts empty JSON arrays", async () => {
    const media = {
      schema: { type: "array", items: { type: "array", items: text } },
      prefixEncoding: [{ contentType: mixed }],
      itemEncoding: { contentType: "application/json" },
    };

    const { exchange, fetch } = await client(media);
    await expect(exchange({ body: [[]] })).rejects.toThrow(
      "Expected at least one multipart item"
    );
    await exchange({ body: [["part"], []] });
    expect(fetch).toHaveBeenCalledOnce();

    const result = await pets({ source: source(media) });
    await expect(
      consumerDiagnostics(
        result,
        `
        const ok: api.ExchangeInput = { body: [["part"], []] };
        const empty: api.ExchangeInput = { body: [/*TS2322*/[]/*end*/] };
        `
      )
    ).resolves.toStrictEqual([]);
  });

  it("retains binary and nested projections beside a shared int64 position", async () => {
    const media = {
      schema: {
        type: "array",
        prefixItems: [{ type: "integer", format: "int64" }, file, pairSchema],
        minItems: 3,
        items: false,
      },
      itemSchema: {},
      prefixEncoding: [
        { contentType: "application/json" },
        { contentType: "image/png" },
        pairEncoding,
      ],
    };

    const result = await pets({ source: source(media) });
    await expect(
      consumerDiagnostics(
        result,
        `
        declare const file: Blob;
        const input: api.ExchangeInput = { body: [1n, file, ["a", file]] };
        // The nested image has its own binary projection.
        const bad: api.ExchangeInput = { body: [1n, file, ["a", /*TS2322*/"b"/*end*/]] };
        declare const reply: api.ExchangeResult;
        if (reply.body.kind === "decoded") {
          const items: [bigint, Blob, [string, Blob]] = reply.body.data;
        }
        `
      )
    ).resolves.toStrictEqual([]);

    const { exchange, respond, fetch } =
      await client<[bigint, Blob, [string, Blob]]>(media);

    const image = new Blob([Uint8Array.of(6, 7, 8)], { type: "image/png" });

    const thumbnail = new Blob([Uint8Array.of(0, 2, 255)], {
      type: "image/png",
    });

    const id = 9_007_199_254_740_993n;

    const fields = [
      frame("application/json", String(id)),
      frame("image/png", image),
    ];

    respond(
      message(
        "inner",
        ...fields,
        frame("multipart/mixed; boundary=sub", message("sub", ...pairParts))
      )
    );
    const reply = await exchange({ body: [id, image, ["桜", thumbnail]] });
    await expectMultipartRequest(fetch, fields, pairParts);
    assert(reply.body.kind === "decoded");
    const [actualId, outer, [title, inner]] = reply.body.data;
    expect([actualId, title]).toStrictEqual([id, "桜"]);

    for (const [actual, expected] of [
      [outer, image],
      [inner, thumbnail],
    ] as const) {
      assert.instanceOf(actual, Blob);
      expect(actual.type).toBe(expected.type);
      await expect(actual.arrayBuffer()).resolves.toStrictEqual(
        await expected.arrayBuffer()
      );
    }
  });

  it("rejects incompatible projections of one shared schema", async () => {
    const result = await Sta.generate({
      source: source({
        schema: { type: "array", items: pairSchema },
        prefixEncoding: [{}, pairEncoding],
      }),
    });

    expect(result).toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: "INPUT_MULTIPART",
          source: { pointer: "/components/mediaTypes/Message/schema/items" },
          message:
            "A shared item schema has incompatible binary fields. Use separate schemas under prefixItems.",
        },
      ],
    });
  });

  it("shares a schema between nested and JSON arrays of text", async () => {
    const media = {
      schema: { type: "array", items: { type: "array", items: text } },
      prefixEncoding: [{}, { contentType: mixed }],
    };

    const { exchange, respond } = await client(media);
    const result = await pets({ source: source(media) });
    await expect(
      consumerDiagnostics(
        result,
        `
        const valid: api.ExchangeInput = { body: [[], ["part"]] };
        const invalid: api.ExchangeInput = { body: [[], /*TS2322*/[]/*end*/] };
        `
      )
    ).resolves.toStrictEqual([]);

    respond(
      message(
        "inner",
        frame("application/json", '["first"]'),
        frame(
          "multipart/mixed; boundary=sub",
          message("sub", frame("text/plain", "second"))
        )
      )
    );
    const body = [["first"], ["second"]];
    await expect(exchange({ body })).resolves.toMatchObject({
      body: { kind: "decoded", data: body },
    });
  });

  it("keeps an array as JSON unless its position selects a nested encoding", async () => {
    const media = {
      schema: {
        type: "array",
        prefixItems: [{ type: "array", items: text }, pairSchema],
        items: false,
      },
      prefixEncoding: [{}, pairEncoding],
    };

    const { exchange, fetch, authorize, respond } = await client(media);
    const first = frame("application/json", '["hello"]');

    const second = frame(
      "multipart/mixed; boundary=child",
      message("child", ...pairParts)
    );

    respond(message("outer", first, second), "outer");
    await expect(
      exchange({ body: [[], ["title", fileOf(4)]] })
    ).rejects.toThrow(TypeError);
    expect(authorize).not.toHaveBeenCalled();
    const image = new Blob([Uint8Array.of(0, 2, 255)], { type: "image/png" });
    const reply = await exchange({ body: [["hello"], ["桜", image]] });
    expect(reply.body).toMatchObject({
      kind: "decoded",
      data: [["hello"], ["桜", expect.any(Blob)]],
    });
    await expectMultipartRequest(fetch, [first], pairParts);
    respond(
      message(
        "outer",
        first,
        frame("multipart/mixed; boundary=wrong", message("child", ...pairParts))
      ),
      "outer"
    );
    await expect(exchange({})).resolves.toMatchObject({
      body: { kind: "invalid" },
    });
  });

  it("applies a named encoding to each array item and preserves its file projection", async () => {
    const media = {
      schema: {
        type: "object",
        required: ["bundles"],
        properties: { bundles: { type: "array", items: pairSchema } },
      },
      encoding: { bundles: pairEncoding },
    };

    const { exchange, fetch, respond } = await client(media, form);

    const part = frame(
      "multipart/mixed; boundary=child",
      message("child", ...pairParts),
      'Content-Disposition: form-data; name="bundles"\r\n'
    );

    respond(message("outer", part, part), "outer");

    const pair = [
      "桜",
      new Blob([Uint8Array.of(0, 2, 255)], { type: "image/png" }),
    ];

    const reply = await exchange({ body: { bundles: [pair, pair] } });
    const nested = ["桜", expect.any(Blob)];
    expect(reply.body).toMatchObject({
      kind: "decoded",
      data: { bundles: [nested, nested] },
    });
    const [request] = fetch.mock.calls[0] ?? [];
    assert.instanceOf(request, Request);
    const bundles = await formParts(request);
    expect(bundles.map((item) => item.name)).toStrictEqual([
      "bundles",
      "bundles",
    ]);

    for (const value of bundles) {
      const boundary = value.headers["content-type"]?.split("boundary=")[1];
      assert.isDefined(boundary);
      await expect(
        message(boundary, ...pairParts).arrayBuffer()
      ).resolves.toStrictEqual(value.arrayBuffer);
    }

    const result = await pets({ source: source(media, form) });
    await expect(
      consumerDiagnostics(
        result,
        `
      const ok:api.ExchangeInput={body:{bundles:[["title",new Blob()]]}};
      // The file belongs to a nested multipart part.
      const bad:api.ExchangeInput={body:{bundles:[["title",/*TS2322*/"string"/*end*/]]}};
    `
      )
    ).resolves.toStrictEqual([]);
  });

  it("encodes named multipart forms at nested positions", async () => {
    const media = {
      schema: {
        type: "array",
        items: {
          type: "object",
          properties: { photo: file, title: text },
          required: ["photo", "title"],
        },
      },
      itemEncoding: {
        contentType: form,
        encoding: {
          photo: { contentType: "image/*" },
          title: { contentType: "text/markdown" },
        },
      },
    };

    const { exchange, fetch, respond } =
      await client<{ photo: File; title: string }[]>(media);

    const photo = frame(
      "image/png",
      Uint8Array.of(0, 0),
      'Content-Disposition: form-data; name="photo"; filename="shot.png"\r\n'
    );

    const title = frame(
      "text/markdown",
      "title",
      'Content-Disposition: form-data; name="title"\r\n'
    );

    const nested = message("sub", photo, title);
    respond(
      message("outer", frame("multipart/form-data; boundary=sub", nested)),
      "outer"
    );

    const reply = await exchange({
      body: [{ photo: fileOf(2), title: "title" }],
    });

    assert(reply.body.kind === "decoded");
    assert.instanceOf(reply.body.data[0]?.photo, File);
    expect(reply.body.data[0]?.title).toBe("title");
    const [request] = fetch.mock.lastCall ?? [];
    assert.instanceOf(request, Request);
    const raw = await request.text();
    expect(raw).toContain("Content-Type: multipart/form-data; boundary=");
    expect(raw).toContain('name="photo"');
    expect(raw).toContain("Content-Type: image/png");
    expect(raw).toContain("Content-Type: text/markdown");
  });

  it("writes typed nested fields and file names in Node and Bun", async () => {
    const media = {
      schema: {
        type: "array",
        items: {
          type: "object",
          required: ["tag", "photo", "meta"],
          properties: {
            tag: text,
            photo: file,
            meta: { type: "object" },
            notes: { type: "array", items: { type: "array", items: text } },
          },
        },
      },
      itemEncoding: {
        contentType: form,
        encoding: {
          tag: { contentType: "text/markdown; charset=utf-8" },
          photo: { contentType: "image/*" },
          notes: { contentType: mixed },
        },
      },
    };

    const directory = await temporaryClientDirectory();
    await Sta.write(await pets({ source: source(media) }), { directory });

    const node = await runExample(
      directory,
      `
      import assert from "node:assert/strict";
      import { createClient } from "./index.ts";

      const { exchange } = createClient({
        baseUrl: "https://example.test",
        async fetch(request) {
          const bytes = await request.arrayBuffer();
          const wire = new TextDecoder().decode(bytes);
          assert.equal(wire.match(/; filename=/g)?.length, 1);
          assert(wire.includes('name="photo"; filename="shot.png"'));
          assert(wire.includes("Content-Type: text/markdown;charset=utf-8"));
          assert(wire.includes("Content-Type: application/json"));
          assert(wire.includes("Content-Type: multipart/mixed; boundary="));
          return new Response(bytes, { headers: request.headers });
        },
      }).mail;

      const bytes = Uint8Array.of(255, 0, 128);
      const photo = new File([bytes], "shot.png", { type: "image/png" });
      const input = { tag: "桜\\n", meta: { a: 1 }, notes: [["one", "two"]] };
      const { body } = await exchange({ body: [{ ...input, photo }] });
      assert.equal(body.kind, "decoded");
      const [{ photo: received, ...fields }] = body.data;
      assert.deepEqual(fields, input);
      assert.equal(received.name, photo.name);
      assert.deepEqual(new Uint8Array(await received.arrayBuffer()), bytes);
      console.log("decoded");
    `
    );

    expect(node.stdout.trim()).toBe("decoded");
    const bun = await execute("bun", ["demo.ts"], { cwd: directory });
    expect(bun.stdout.trim()).toBe("decoded");
  });

  it("compares nested field names as MIME quoted strings", async () => {
    const fields = { 'a"b': "quote", "a%22b": "percent", "a\\b": "slash" };
    const names = Object.keys(fields);

    const { exchange, fetch } = await client({
      schema: {
        type: "array",
        items: {
          type: "object",
          properties: Object.fromEntries(names.map((name) => [name, text])),
          required: names,
        },
      },
      itemEncoding: { contentType: form },
    });

    fetch.mockImplementationOnce(async (request) => {
      assert.instanceOf(request, Request);
      const bytes = await request.arrayBuffer();
      const raw = new TextDecoder().decode(bytes);
      expect(raw).toContain('name="a\\"b"');
      expect(raw).toContain('name="a%22b"');
      expect(raw).toContain('name="a\\\\b"');

      return new Response(bytes, { headers: request.headers });
    });
    await expect(exchange({ body: [fields] })).resolves.toMatchObject({
      body: { kind: "decoded", data: [fields] },
    });
  });

  it("rejects invalid nested fields and wire projections before authorising", async () => {
    const { exchange, fetch, authorize } = await client({
      schema: {
        type: "array",
        items: {
          type: "object",
          required: ["title"],
          properties: { title: { ...text, maxLength: 1 }, photo: file },
        },
      },
      itemEncoding: {
        contentType: form,
        encoding: { photo: { contentType: "image/*" } },
      },
    });

    for (const entry of [
      { photo: fileOf(1) },
      { title: "\n" },
      { title: "a", photo: fileOf(4) },
      { title: "a", photo: fileOf(1, "text/plain") },
      ...["a\r", "a\n", "a\r\n", "a\u0000b", "a\uD800b"].map((name) => ({
        title: "a",
        [name]: "x",
      })),
    ]) {
      await expect(exchange({ body: [entry] })).rejects.toThrow(TypeError);
    }

    expect(fetch).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
    await exchange({ body: [{ title: "a" }] });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("limits nested multipart encodings at the exact offending field", async () => {
    let schema: JsonValue = text;
    let itemEncoding: JsonValue = {};

    for (let index = 0; index < 9; index += 1) {
      schema = { type: "array", items: schema };
      itemEncoding = { contentType: mixed, itemEncoding };
    }

    const result = await Sta.generate({
      source: source({
        schema: { type: "array", items: schema },
        itemEncoding,
      }),
    });

    expect(result).toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: "INPUT_MULTIPART",
          source: {
            pointer: `/components/mediaTypes/Message${"/itemEncoding".repeat(9)}`,
          },
        },
      ],
    });
  });
});

const attached = {
  schema: { type: "array", items: text },
  itemEncoding: {
    contentType: "text/html",
    headers: {
      "Content-Type": { schema: { const: "ignored" } },
      "Content-Location": { $ref: "#/components/headers/Location" },
      "Content-ID": { $ref: "#/components/headers/NoId" },
    },
  },
};

const nestedWithId = (boundary: string, id: string) =>
  frame(
    `multipart/mixed; boundary=${boundary}`,
    message(boundary, frame("text/plain", "value", `Content-ID: ${id}\r\n`))
  );

describe("Ordered MIME headers", () => {
  it("streams byte ranges with a required Content-Range and no whole schema", async () => {
    const media = {
      itemSchema: { $comment: "A single range of bytes from a video" },
      itemEncoding: {
        contentType: "video/mp4",
        headers: {
          "Content-Range": {
            required: true,
            schema: { type: "string", pattern: "^bytes [0-9]+-[0-9]+/[0-9]+$" },
          },
        },
      },
    };

    const type = "multipart/byteranges";
    const options = { responseOnly: true };

    const { exchange, respond } = await client<AsyncIterable<Blob>>(
      media,
      type,
      options
    );

    const range = frame(
      "video/mp4",
      Uint8Array.of(0x80, 0xff),
      "Content-Range: bytes 2-3/6\r\n"
    );

    for (const header of ["", "Content-Range: malformed\r\n"]) {
      respond(message("inner", range, frame("video/mp4", "x", header)));
      const reader = iterator(await exchange({}));
      const first = await reader.next();
      const value: unknown = first.value;
      assert.instanceOf(value, Blob);
      await expect(value.arrayBuffer()).resolves.toStrictEqual(
        Uint8Array.of(0x80, 0xff).buffer
      );
      await expect(reader.next()).rejects.toThrow(
        header ? /pattern/u : /Missing multipart header/u
      );
    }

    const result = await pets({ source: source(media, type, options) });
    await expect(
      consumerDiagnostics(
        result,
        `
        declare const result: api.ExchangeResult;
        if (result.body.kind === "decoded") {
          const ranges: AsyncIterable<Blob> = result.body.data;
        }
      `
      )
    ).resolves.toStrictEqual([]);
  });

  it("writes fixed headers and verifies required and forbidden headers when decoding", async () => {
    const { exchange, fetch, respond } = await client(
      attached,
      'multipart/related; type="text/html"'
    );

    const location = "Content-Location: https://example.test/One\r\n";
    respond(message("inner", frame("text/html", "<html>", location)));
    await expect(exchange({ body: ["<html>"] })).resolves.toMatchObject({
      body: { kind: "decoded", data: ["<html>"] },
    });
    const [request] = fetch.mock.calls[0] ?? [];
    assert.instanceOf(request, Request);
    const raw = await request.text();
    expect(raw).toContain(location);
    expect(raw).not.toContain("ignored");

    for (const extra of [
      "",
      location.replace("One", "Two"),
      `${location}Content-ID: <id>\r\n`,
    ]) {
      respond(message("inner", frame("text/html", "<html>", extra)));
      await expect(exchange({})).resolves.toMatchObject({
        body: { kind: "invalid" },
      });
    }
  });

  it("keeps header validators local to sibling nested messages", async () => {
    const prefixEncoding = ["<first>", "<second>"].map((value) => ({
      contentType: mixed,
      itemEncoding: {
        headers: {
          "Content-ID": {
            required: true,
            schema: { type: "string", const: value },
          },
        },
      },
    }));

    const { exchange, respond } = await client({
      schema: {
        type: "array",
        maxItems: 2,
        items: { type: "array", items: text },
      },
      prefixEncoding,
    });

    for (const [id, kind] of [
      ["<second>", "decoded"],
      ["<first>", "invalid"],
    ] as const) {
      respond(
        message(
          "inner",
          nestedWithId("one", "<first>"),
          nestedWithId("two", id)
        )
      );
      await expect(exchange({})).resolves.toMatchObject({ body: { kind } });
    }
  });

  it("checks optional headers on nested parts with the generated schema validator", async () => {
    const media = {
      schema: { type: "array", items: { type: "array", items: text } },
      itemEncoding: {
        contentType: mixed,
        itemEncoding: {
          headers: {
            "Content-ID": { schema: { type: "string", pattern: "^<.+>$" } },
          },
        },
      },
    };

    const { exchange, respond } = await client(media);

    for (const [header, kind] of [
      ["", "decoded"],
      ["Content-ID: <first>\r\n", "decoded"],
      ["Content-ID: first\r\n", "invalid"],
    ] as const) {
      const nested = message("sub", frame("text/plain", "value", header));
      respond(message("inner", frame("multipart/mixed; boundary=sub", nested)));
      await expect(exchange({})).resolves.toMatchObject({ body: { kind } });
    }

    const result = await pets({ source: source(media) });
    await expect(
      consumerDiagnostics(
        result,
        `
        const data: api.ExchangeInput = {body: [["input"]]};
        const invalid: api.ExchangeInput = {body: [/*TS2322*/[]/*end*/]};
        declare const reply: api.ExchangeResult;
        if (reply.body.kind === "decoded") {
          const parts: string[][] = reply.body.data;
        }
      `
      )
    ).resolves.toStrictEqual([]);
  });

  it.each([
    [
      { headers: { "Content-Location": { required: true, schema: text } } },
      "headers/Content-Location",
    ],
    [
      { headers: { "Content-ID": { schema: { const: "bad\r\nX: header" } } } },
      "headers/Content-ID/schema",
    ],
    [
      {
        headers: {
          "Content-Transfer-Encoding": { schema: { const: "base64" } },
        },
      },
      "headers/Content-Transfer-Encoding",
    ],
    [{ contentType: "multipart/mixed; boundary=supplied" }, "contentType"],
    [
      { contentType: "multipart/mixed", encoding: {}, itemEncoding: {} },
      "itemEncoding",
    ],
    [
      { contentType: "application/json", prefixEncoding: [{}] },
      "prefixEncoding",
    ],
  ] satisfies [JsonValue, string][])(
    "diagnoses unsupported declarations at their source for %j",
    async (encoding, pointer) => {
      const result = await Sta.generate({
        source: source({
          schema: { type: "array", items: text },
          itemEncoding: encoding,
        }),
      });

      expect(result).toMatchObject({
        ok: false,
        diagnostics: [
          {
            code: "INPUT_MULTIPART",
            source: {
              pointer: `/components/mediaTypes/Message/itemEncoding/${pointer}`,
            },
          },
        ],
      });
    }
  );
});
