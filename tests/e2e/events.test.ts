import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import * as Sta from "../../src/index.ts";
import type { JsonValue } from "../../src/ir.ts";
import type {
  CallOptions,
  ClientOptions,
  Decoded,
  HttpCase,
  ServerEvent,
} from "../../src/runtime/types.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";

const textMedia = { "application/text": { schema: { type: "string" } } };
const eventType = "text/event-stream";
const branch = (key: "then" | "else", schema: JsonValue) => ({ [key]: schema });
const message = { schema: { $ref: "#/components/schemas/Message" } };
const headers = { "Content-Type": "Text/Event-Stream; charset=UTF-8" };

const source = (content: JsonValue) =>
  doc({
    openapi: "3.1.0",
    components: {
      schemas: {
        Any: {},
        Integer: { type: "integer" },
        Text: { type: "string" },
        Message: {
          type: "object",
          required: ["name"],
          properties: { name: { type: "string" } },
        },
      },
    },
    paths: {
      "/messages": {
        post: {
          operationId: "send",
          requestBody: { required: true, content: textMedia },
          responses: { "200": { description: "Reply", content } },
        },
      },
    },
  });

type Body =
  | Decoded<typeof eventType, AsyncIterable<ServerEvent<unknown>>>
  | Decoded<"application/text" | "text/*", string>;

type Send = (
  input: { body: string },
  options?: CallOptions
) => Promise<HttpCase<"200", 200, Body>>;

async function send(
  content: JsonValue,
  fetch: typeof globalThis.fetch,
  signal?: AbortSignal
) {
  const directory = await temporaryClientDirectory();
  await Sta.write(await pets({ source: source(content) }), { directory });

  const { createClient } = await vi.importActual<{
    createClient: (options: ClientOptions) => { messages: { send: Send } };
  }>(pathToFileURL(join(directory, "index.ts")).href);

  const client = createClient({ baseUrl: "https://example.test", fetch });

  const reply = await client.messages.send(
    { body: "a+b 🎈" },
    signal ? { signal } : {}
  );

  return reply.body;
}

async function events(
  body: BodyInit | null,
  item: JsonValue = message,
  signal?: AbortSignal
) {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(new Response(body, { headers }));

  const result = await send({ "text/*": {}, [eventType]: item }, fetch, signal);

  if (result.kind !== "decoded" || result.contentType !== eventType) {
    throw new Error("Expected an event stream");
  }

  return result.data;
}

function openStream(text: string) {
  const cancel = vi.fn<() => void>();

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of new TextEncoder().encode(text)) {
        controller.enqueue(Uint8Array.of(byte));
      }
    },
    cancel,
  });

  return { stream, cancel };
}

describe("Generated event streams (#1819)", () => {
  it.each([true, false])(
    "types the stream and alternate response (client=%s)",
    async (client) => {
      const result = await pets({
        source: source({
          ...textMedia,
          [eventType]: message,
          "text/event-stream;v=2": { schema: {} },
        }),
        client,
      });

      const issues = await consumerDiagnostics(
        result,
        `
      const request: api.SendInput = { body: "hi" };
      declare const reply: api.SendResult;
      if (reply.body.kind === "decoded") {
        if (reply.body.contentType === "text/event-stream") {
          const events: AsyncIterable<api.ServerEvent<api.Message>> = reply.body.data;
          for await (const event of events) {
            const name: string = event.data.name;
            const type: string = event.event;
            const id: string = event.id;
          }
        } else if (reply.body.contentType === "text/event-stream;v=2") {
          const events: AsyncIterable<api.ServerEvent<string>> = reply.body.data;
        } else {
          const response: string = reply.body.data;
        }
      }
    `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it("yields a validated event before EOF and cancels when the consumer breaks", async () => {
    const { stream, cancel } = openStream(
      '\uFEFF: ping\r\nid: 17\r\nevent: edit\r\ndata: {"name":\r\ndata: "猫", "other": 1}\r\r'
    );

    const received = [];

    for await (const event of await events(stream)) {
      received.push(event);

      if (event.event === "edit") {
        break;
      }
    }

    expect(received).toStrictEqual([
      { id: "17", event: "edit", data: { name: "猫", other: 1 } },
    ]);
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBeFalsy();
  });

  it.each([
    {},
    { schema: { type: "string" } },
    { schema: { type: "string", minimum: 1 } },
    { schema: { maxLength: 100 } },
  ])(
    "preserves text and ignores comments, retry and incomplete events with %j",
    async (item) => {
      const body = new Response(
        ': ping\nretry: 50\nevent: unused\n\nevent:\ndata: initial\n\nid: 8\ndata:  a:b\rdata:c\n\nid: bad\0id\nevent: update\ndata: {"raw":true}\n\nid\ndata\n\ndata: incomplete\n'
      );

      const received = [];

      for await (const event of await events(body.body, item)) {
        received.push(event);
      }

      expect(received).toStrictEqual([
        { id: "", event: "message", data: "initial" },
        { id: "8", event: "message", data: " a:b\nc" },
        { id: "8", event: "update", data: '{"raw":true}' },
        { id: "", event: "message", data: "" },
      ]);
      expect(body.body?.locked).toBeFalsy();
    }
  );

  it("uses type constraints beside a reference in OpenAPI 3.1", async () => {
    const result = await events("data: 12\n\n", {
      schema: { $ref: "#/components/schemas/Any", type: "integer" },
    });

    const iterator = result[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({
      value: { data: 12 },
    });
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
  });

  it("only applies contains to JSON events that are arrays", async () => {
    const item = { schema: { contains: { type: "integer" } } };

    const result = await pets({
      source: source({ [eventType]: item }),
    });

    await expect(
      consumerDiagnostics(
        result,
        `
      declare const reply: api.SendResult;
      if (reply.body.kind === "decoded") {
        for await (const event of reply.body.data) {
          type Data = typeof event.data;
          const values: Data[] = [null, true, 1, "ok", { id: 1 }, [1]];
          const /*TS2322*/empty/*end*/: Data = [];
        }
      }
    `
      )
    ).resolves.toStrictEqual([]);

    const stream = await events(
      'data: {"id":1}\n\ndata: [1]\n\ndata: []\n\n',
      item
    );

    const iterator = stream[Symbol.asyncIterator]();

    await expect(iterator.next()).resolves.toHaveProperty("value.data", {
      id: 1,
    });
    await expect(iterator.next()).resolves.toHaveProperty("value.data", [1]);
    await expect(iterator.next()).rejects.toHaveProperty("issues");
  });

  it.each([
    { patternProperties: { "^score": { type: "integer" } } },
    { unevaluatedProperties: { type: "integer" } },
  ])("decodes events constrained by %o as JSON", async (schema) => {
    const result = await events('data: {"score":4}\n\n', { schema });
    const iterator = result[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({
      value: { data: { score: 4 } },
    });
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
  });

  it("decodes and validates events constrained only by dependentSchemas", async () => {
    const result = await events(
      'data: {"tag":"a","count":1}\n\ndata: {"tag":"b"}\n\n',
      { schema: { dependentSchemas: { tag: { required: ["count"] } } } }
    );

    const iterator = result[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({
      value: { data: { tag: "a", count: 1 } },
    });
    await expect(iterator.next()).rejects.toMatchObject({
      issues: [{ code: "invalid_union" }],
    });
  });

  it.each<[string, JsonValue, JsonValue, JsonValue, JsonValue]>([
    [
      "contains",
      { type: "integer" },
      [1],
      ["1"],
      {
        code: "custom",
        path: [],
        message: "Array does not satisfy the contains count",
      },
    ],
    [
      "dependentRequired",
      { tag: ["count"] },
      { tag: 1, count: 1 },
      { tag: 1 },
      {
        code: "custom",
        path: ["count"],
        message: "Required when tag is present",
      },
    ],
    [
      "unevaluatedItems",
      false,
      [],
      [1],
      { code: "invalid_type", expected: "never", path: [0] },
    ],
    [
      "uniqueItems",
      true,
      [0, false],
      [0, 0],
      { code: "custom", path: [1], message: "Duplicate array item" },
    ],
    ["minItems", 1, [1], [], { code: "custom", path: [] }],
    ["maxItems", 0, [], [1], { code: "custom", path: [] }],
    [
      "minProperties",
      1,
      { a: 1 },
      {},
      { code: "too_small", path: [], minimum: 1, inclusive: true },
    ],
    [
      "maxProperties",
      0,
      {},
      { a: 1 },
      { code: "too_big", path: [], maximum: 0, inclusive: true },
    ],
    ["minimum", 1, 1, 0, { code: "custom", path: [] }],
    ["maximum", 0, 0, 1, { code: "custom", path: [] }],
    ["exclusiveMinimum", 0, 1, 0, { code: "custom", path: [] }],
    ["exclusiveMaximum", 1, 0, 1, { code: "custom", path: [] }],
    ["multipleOf", 2, 4, 3, { code: "custom", path: [] }],
  ])(
    "decodes and validates events constrained only by %s",
    async (key, limit, valid, invalid, issue) => {
      const result = await events(
        `data: ${JSON.stringify(valid)}\n\ndata: ${JSON.stringify(invalid)}\n\n`,
        { schema: { [key]: limit } }
      );

      const iterator = result[Symbol.asyncIterator]();
      await expect(iterator.next()).resolves.toHaveProperty(
        "value.data",
        valid
      );
      await expect(iterator.next()).rejects.toMatchObject({ issues: [issue] });
    }
  );

  it.each([
    { if: true, ...branch("then", { type: "integer" }) },
    { if: false, else: { type: "integer" } },
    { if: { type: "string" }, else: { type: "integer" } },
    {
      if: { $dynamicRef: "#/components/schemas/Text" },
      else: { type: "integer" },
    },
    {
      $id: "outer",
      $ref: "base",
      $defs: {
        override: { $dynamicAnchor: "rule" },
        base: {
          $id: "base",
          $defs: { fallback: { $dynamicAnchor: "rule", not: true } },
          if: { $dynamicRef: "#rule" },
          ...branch("then", { type: "integer" }),
        },
      },
    },
    {
      anyOf: [
        {
          if: { type: "number" },
          ...branch("then", {
            allOf: [{ $ref: "#/components/schemas/Integer" }],
          }),
          else: false,
        },
      ],
    },
  ])(
    "decodes and validates conditional JSON events with %o",
    async (schema) => {
      const result = await events("data: 42\n\ndata: 1.5\n\n", { schema });
      const iterator = result[Symbol.asyncIterator]();
      await expect(iterator.next()).resolves.toHaveProperty("value.data", 42);
      await expect(iterator.next()).rejects.toHaveProperty("issues");
    }
  );

  it.each([
    { if: { type: "integer" }, ...branch("then", { type: "string" }) },
    branch("then", { type: "integer" }),
    { if: false, ...branch("then", { type: "integer" }) },
    { if: true, else: { type: "integer" } },
    { if: {}, else: { type: "integer" } },
    {
      if: { if: { type: "integer" }, ...branch("then", true), else: {} },
      else: { type: "integer" },
    },
    {
      if: { description: "Always" },
      ...branch("then", { type: "string" }),
      else: { type: "integer" },
    },
    {
      if: { oneOf: [{ $ref: "#/components/schemas/Any" }, { not: false }] },
      ...branch("then", { type: "integer" }),
    },
    {
      if: { allOf: [{ type: "number" }, false] },
      ...branch("then", { type: "integer" }),
    },
    { if: { anyOf: [true, { type: "number" }] }, else: { type: "integer" } },
    { if: { $ref: "#/components/schemas/Any" }, else: { type: "integer" } },
    {
      if: { $dynamicRef: "#/components/schemas/Any" },
      else: { type: "integer" },
    },
    { type: "string", if: true, ...branch("then", { minimum: 1 }) },
    {
      $ref: "#/components/schemas/Text",
      allOf: [{ if: true, ...branch("then", { minimum: 1 }) }],
    },
  ])("keeps conditional events as text with %o", async (schema) => {
    const result = await events("data: 42\n\n", { schema });
    const iterator = result[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toHaveProperty("value.data", "42");
  });

  it("checks string constraints against each event", async () => {
    const result = await events("data: good\n\ndata: x\n\n", {
      schema: { type: "string", minLength: 2 },
    });

    const iterator = result[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({
      value: { data: "good" },
    });
    await expect(iterator.next()).rejects.toMatchObject({
      issues: [{ code: "too_small" }],
    });
  });

  it.each([
    ["{", { name: "SyntaxError" }],
    ['{"name":4}', { issues: [{ path: ["name"] }] }],
  ] as const)(
    "rejects the bad event %s and cancels the stream",
    async (bad, error) => {
      const { stream, cancel } = openStream(
        `data: {"name":"A"}\n\ndata: ${bad}\n\n`
      );

      const result = await events(stream);
      const iterator = result[Symbol.asyncIterator]();
      await expect(iterator.next()).resolves.toMatchObject({
        value: { data: { name: "A" } },
      });
      await expect(iterator.next()).rejects.toMatchObject(error);
      expect(cancel).toHaveBeenCalledOnce();
      expect(stream.locked).toBeFalsy();
    }
  );

  it("aborts a pending read and releases the reader even with a custom fetch", async () => {
    const { stream, cancel } = openStream("");
    const controller = new AbortController();
    const result = await events(stream, message, controller.signal);
    const pending = result[Symbol.asyncIterator]().next();
    const reason = new Error("Stopped");
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBeFalsy();
  });

  it("bounds OpenAPI 3.1 events by UTF-8 bytes and releases an oversized record", async () => {
    const encoder = new TextEncoder();
    const cancel = vi.fn<() => void>();
    const exact = `data: ok\n:${"😀".repeat((1024 * 1024 - 12) / 4)}`;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`${exact}\n\n`));
        controller.enqueue(encoder.encode(`${exact}x\n`));
        controller.enqueue(encoder.encode("\n"));
      },
      cancel,
    });

    const result = await events(stream, { schema: { type: "string" } });
    const iterator = result[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({
      value: { data: "ok" },
    });
    await expect(iterator.next()).rejects.toThrow(
      "Response record exceeds its size limit"
    );
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBeFalsy();
  });

  it("cancels an unread stream before the first event", async () => {
    const { stream, cancel } = openStream("");
    const controller = new AbortController();
    const result = await events(stream, message, controller.signal);
    controller.abort();
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBeFalsy();
    await expect(result[Symbol.asyncIterator]().next()).rejects.toBe(
      controller.signal.reason
    );
  });

  it("releases a buffered response after a successful call with a signal", async () => {
    const controller = new AbortController();

    const response = new Response("ready", {
      headers: { "content-type": "application/text" },
    });

    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response);

    await expect(
      send(textMedia, fetch, controller.signal)
    ).resolves.toStrictEqual({
      kind: "decoded",
      contentType: "application/text",
      data: "ready",
    });
    expect(response.bodyUsed).toBeTruthy();
    expect(response.body?.locked).toBeFalsy();
  });

  it("keeps wildcard responses as ordinary text", async () => {
    const data = "data: hello\n\n";

    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response(data, { headers }));

    await expect(send({ "text/*": {} }, fetch)).resolves.toStrictEqual({
      kind: "decoded",
      contentType: "text/*",
      data,
    });
  });

  it("sends and receives application/text without JSON quoting (#274)", async () => {
    const body = await send(textMedia, async (request) => {
      const outgoing = new Request(request);
      const contentType = outgoing.headers.get("content-type") ?? "";

      return new Response(await outgoing.text(), {
        headers: { "content-type": contentType },
      });
    });

    expect(body).toStrictEqual({
      kind: "decoded",
      contentType: "application/text",
      data: "a+b 🎈",
    });
  });
});
