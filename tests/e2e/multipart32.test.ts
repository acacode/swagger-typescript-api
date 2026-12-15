import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { assert, describe, expect, it, vi } from "vitest";

import { generateApi, writeFiles } from "../../src/index.ts";
import type { JsonValue } from "../../src/ir.ts";
import type {
  CallOptions,
  ClientOptions,
  Decoded,
  HttpCase,
} from "../../src/runtime/fetch.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";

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

function source(media: JsonValue, type = mixed) {
  const content = { [type]: { $ref: "#/components/mediaTypes/Message" } };

  return doc({
    openapi: "3.2.1",
    components: {
      schemas: { Image: { maxLength: 3 } },
      mediaTypes: { Message: media },
    },
    paths: {
      "/mail": {
        post: {
          operationId: "exchange",
          requestBody: { content },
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

async function client<Data = unknown>(media: JsonValue, type = mixed) {
  const directory = await temporaryClientDirectory();
  await writeFiles(await pets({ source: source(media, type) }), { directory });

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

describe("OpenAPI 3.2 ordered multipart", () => {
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

    const [request] = fetch.mock.calls[0] ?? [];
    assert.instanceOf(request, Request);
    const header = request.headers.get("content-type");

    const boundary = /^multipart\/mixed; boundary=(?<boundary>[\w-]+)$/u.exec(
      header ?? ""
    )?.groups?.["boundary"];

    assert.isDefined(boundary);
    await expect(request.arrayBuffer()).resolves.toStrictEqual(
      await message(boundary, ...parts).arrayBuffer()
    );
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
      // @ts-expect-error The second part must be binary.
      const invalid: api.ExchangeInput = {body:[{title:"ok"},"bad"]};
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
    const result = await generateApi({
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

describe("Multipart sequences", () => {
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
