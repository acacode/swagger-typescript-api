import { assert, describe, expect, it, vi } from "vitest";
import * as z from "zod/mini";

import type { Raw } from "../../src/ir.ts";
import type {
  CallOptions,
  ClientOptions,
  Decoded,
  HttpCase,
} from "../../src/runtime/types.ts";
import { doc } from "../support.ts";
import { call, modelClient } from "./client.ts";
import { validationIssues } from "./issues.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { transport } from "./transport.ts";

const modes = ["Items", "Whole", "Both"] as const;

// These response bytes are independent of the request encoder. Include a
// repeated RS and internal line breaks (RFC 7464 §§2.1, 2.4), a BOM and CR
// without LF in event streams, and an interrupted final record in each.
const lines = {
  prefix: "",
  Alpha: '{"data":"{\\"pet\\":\\n\\"猫\\"}"}\r\n',
  Beta: '{"data":"😀"}\n',
  Blank: '{"data":""}\n',
  Long: '{"data":"12345678901234567"}\n',
  reset: '{"data":"😀"}\r\n',
  malformed: '{"data":}\n',
  cut: '{"data":"x',
  sent: '{"data":"a\\nb"}\n{"data":"猫"}\n',
};

const formats = {
  Lines: { ...lines, type: "application/jsonl" },
  Ndjson: { ...lines, type: "application/x-ndjson" },
  JsonSeq: {
    type: "application/json-seq",
    prefix: "",
    Alpha: '\u001E\u001E{\r\n "data": "{\\"pet\\":\\n\\"猫\\"}"\r\n}\r\n',
    Beta: '\u001E{"data":"😀"}\n',
    Blank: '\u001E{"data":""}\n',
    Long: '\u001E{"data":"12345678901234567"}\n',
    reset: '\u001E{"data":"😀"}',
    malformed: '\u001E{"data":}\n',
    cut: "\u001E123",
    sent: '\u001E{"data":"a\\nb"}\n\u001E{"data":"猫"}\n',
  },
  Events: {
    type: "text/event-stream",
    prefix: "\uFEFF: ignored\r\nunknown: name\r\n\r\n",
    Alpha:
      'id: k\r\nevent: edit\r\nretry: 003\r\nretry: -2\r\ndata: {"pet":\r\ndata: "猫"}\r\n\r\n',
    Beta: "id: bad\0id\ndata: 😀\n\n",
    Blank: "data\n\n",
    Long: "data: 12345678901234567\n\n",
    reset: "id\rdata: 😀\r\r",
    malformed: "retry: 9007199254740992\n",
    cut: "data: x\r\n",
    sent: "data: a\ndata: b\n\ndata: 猫\n\n",
  },
};

type Format = (typeof formats)[keyof typeof formats];

function* scenarios(format: Format, mode: (typeof modes)[number]) {
  const endings = { End: "", Malformed: format.malformed, Cut: format.cut };

  for (const [tail, wire] of Object.entries(endings)) {
    yield { first: "None", tail, wire };
  }

  for (const value of ["Alpha", "Beta", "Blank"] as const) {
    const first = { Some: value };
    const head = format[value];

    for (const [tail, rest] of Object.entries(endings)) {
      yield { first, tail, wire: head + rest };
    }

    for (const Append of ["Alpha", "Beta", "Blank", "Long"] as const) {
      yield { first, tail: { Append }, wire: head + format[Append] };
    }

    yield { first, tail: "Two", wire: head + format.Beta + format.reset };

    if (format === formats.Lines || format === formats.Ndjson) {
      yield { first, tail: "EmbeddedCR", wire: `${head}{"data":\r"😀"}\n` };
      yield { first, tail: "NoLF", wire: `${head}{"data":"😀"}` };
    }

    if (mode === "Items" && value !== "Blank") {
      yield { first, tail: "Return", wire: head };
    }
  }

  yield {
    first: { Some: "Long" },
    tail: { Append: "Beta" },
    wire: format.Long + format.Beta,
  };
}

function record(limit: Raw) {
  return {
    type: "object",
    required: ["data"],
    properties: { data: { type: "string", ...limit } },
  };
}

const schema = {
  type: "array",
  minItems: 2,
  maxItems: 2,
  items: record({ maxLength: 16 }),
};

const itemSchema = record({ minLength: 1 });

function* operations() {
  for (const [media, format] of Object.entries(formats)) {
    for (const mode of modes) {
      yield { media, format, mode, operationId: `read${mode}${media}` };
    }
  }
}

function api() {
  const paths: Raw = {};

  for (const { format, mode, operationId } of operations()) {
    const content = {
      [format.type]: {
        ...(mode !== "Items" && { schema }),
        ...(mode !== "Whole" && { itemSchema }),
      },
    };

    paths[`/${operationId}`] = {
      post: {
        tags: ["feed"],
        operationId,
        requestBody: { required: true, content },
        responses: { "2XX": { description: "Sequence", content } },
      },
    };
  }

  return doc({
    openapi: "3.2.1",
    info: { title: "Feed", version: "1" },
    components: {
      securitySchemes: {
        key: { type: "apiKey", in: "header", name: "X-Auth" },
      },
    },
    security: [{ key: [] }],
    paths,
  });
}

interface Entry {
  data: string;
  id?: string;
}

type Reply = HttpCase<
  "2XX",
  number,
  Decoded<string, AsyncIterable<Entry> | Entry[]>
>;

type Read = (input: { body: Entry[] }, options?: CallOptions) => Promise<Reply>;

type CreateClient = (options: ClientOptions) => { feed: Record<string, Read> };

const data = new Map([
  ['{"pet":\n"猫"}', "Alpha"],
  ["😀", "Beta"],
  ["", "Blank"],
  ["12345678901234567", "Long"],
]);

function observe(value: Entry, media: string, index: number) {
  const token = data.get(value.data);
  assert.isDefined(token, value.data);

  const identified = value.id === "k";

  const fields = {
    ...(token === "Alpha" && { event: "edit", retry: 3 }),
    ...(identified && { id: "k" }),
    ...(index === 2 && { id: "" }),
  };

  expect(value).toStrictEqual({
    data: value.data,
    ...(media === "Events" && fields),
  });

  return { value: token, identified };
}

const shortArray = validationIssues({
  code: "too_small",
  path: [],
  origin: "array",
  inclusive: true,
  minimum: 2,
});

const emptyData = validationIssues({
  code: "too_small",
  path: ["data"],
  origin: "string",
  inclusive: true,
  minimum: 1,
});

function reason(cause: unknown, media: string, cut: boolean) {
  if (cause instanceof SyntaxError) {
    if (cause.message === "Unexpected carriage return in JSON line") {
      return "CarriageReturn";
    }

    if (cause.message === "Missing final newline in NDJSON") {
      return "MissingLF";
    }

    if (cause.message === "Truncated JSON text sequence record") {
      return "Truncated";
    }

    const malformed = media === "JsonSeq" ? '{"data":}\n' : '{"data":}';
    expect(() => {
      JSON.parse(cut ? '{"data":"x' : malformed);
    }).toThrow(cause);

    return "Syntax";
  }

  if (cause instanceof RangeError) {
    expect(cause.message).toBe("Event retry exceeds the safe integer range");

    return "RetryOverflow";
  }

  assert.instanceOf(cause, z.core.$ZodError);
  const [issue] = cause.issues;
  assert.isDefined(issue);
  const { code, path } = issue;

  if (code === "too_small") {
    if (path.length === 0) {
      shortArray({ cause });

      return "ShortArray";
    }

    emptyData({ cause });

    return "EmptyData";
  }

  if (path.length === 0) {
    validationIssues({
      code: "too_big",
      path: [],
      origin: "array",
      inclusive: true,
      maximum: 2,
    })({ cause });

    return "LongArray";
  }

  const index = z.int().parse(path[0]);
  validationIssues({
    code: "too_big",
    path: [index, "data"],
    origin: "string",
    inclusive: true,
    maximum: 16,
  })({ cause });

  return { Wide: index };
}

function source(text: string, split: boolean, open: boolean) {
  const bytes = new TextEncoder().encode(text);
  const stops: string[] = [];
  let start = 0;

  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (start < bytes.length) {
          const end = split ? start + 1 : bytes.length;
          controller.enqueue(bytes.subarray(start, end));
          start = end;
        } else if (!open) {
          stops.push("eof");
          controller.close();
        }
      },
      cancel() {
        stops.push("cancel");
      },
    },
    { highWaterMark: 0 }
  );

  return { stream, stops };
}

async function readBody(
  body: Reply["body"],
  media: string,
  open: boolean,
  cut: boolean
) {
  if (body.kind === "invalid") {
    assert.notProperty(body, "data");

    return {
      body: "Invalid",
      values: [],
      issue: reason(body.cause, media, cut),
    };
  }

  assert(body.kind === "decoded");

  if (Array.isArray(body.data)) {
    return {
      body: "Batch",
      values: body.data.map((v, index) => observe(v, media, index)),
      issue: "Clear",
    };
  }

  assert(Symbol.asyncIterator in body.data);

  const entries: Entry[] = [];
  let issue: ReturnType<typeof reason> | "Clear" = "Clear";

  try {
    for await (const value of body.data) {
      entries.push(value);
      assert.isAtMost(entries.length, 3);

      // Breaking out of for-await calls return() on the live iterator.
      if (open) {
        break;
      }
    }
  } catch (error) {
    issue = reason(error, media, cut);
  }

  return {
    body: "Iterator",
    values: entries.map((v, index) => observe(v, media, index)),
    issue,
  };
}

const initial = {
  input: "None",
  body: "Idle",
  values: [],
  issue: "Clear",
  cancelled: false,
};

function consumer() {
  const checks = [];

  for (const { media, mode, operationId } of operations()) {
    const method = `feed.${operationId}`;
    const single = mode === "Items";
    const item = media === "Events" ? "EventEntry" : "Entry";
    const pair = `[${item}, ${item}]`;
    const input = single ? `${item}[]` : pair;
    const output = single ? `AsyncIterable<${item}>` : pair;
    checks.push(
      `type Input${operationId} = Assert<Equal<Body<typeof client.${method}>, ${input}>>;`,
      `type Output${operationId} = Assert<Equal<Reply<typeof client.${method}>, ${output}>>;`,
      call(method, '{body: [{data: "a"}, {data: "猫"}]}'),
      call(
        method,
        '{body: [{data: "a"}]}',
        single ? undefined : [2322, "body"]
      ),
      call(method, '{body: [{data: "a"}, {/*TS2322*/data/*end*/: 2}]}')
    );
  }

  return `
    type Entry = {data: string};
    type EventEntry = Entry & {event?: string; id?: string; retry?: number};
    ${checks.join("\n")}
    const batch: api.ReadBothEventsResult = await client.feed.readBothEvents({
      body: [{data: "first", retry: 1}, {data: "second", id: "k"}],
    });
    if (batch.body.kind === "decoded") {
      const items: Entry[] = batch.body.data;
      // Complete sequences are not async iterators.
      batch.body.data[/*TS7015*/Symbol.asyncIterator/*end*/]();
    }
    const stream: api.ReadItemsEventsResult = await client.feed.readItemsEvents({body: []});
    if (stream.body.kind === "decoded") {
      // A first item is not synchronously indexable.
      /*TS7053*/stream.body.data[0]/*end*/;
      for await (const event of stream.body.data) {
        const id: string | undefined = event.id;
        const text: string = event.data;
      }
    }
  `;
}

async function client() {
  const { url, check } = await modelClient(api());
  await check(consumer());

  const { createClient } = await vi.importActual<{
    createClient: CreateClient;
  }>(url);

  let response: Response;
  const hooks: string[] = [];
  const sent: Request[] = [];

  const { feed } = createClient({
    baseUrl: "https://wire.test",
    authorize() {
      hooks.push("authorize");

      return { key: { headers: { "X-Auth": "ok" } } };
    },
    async fetch(message) {
      hooks.push("fetch");
      assert.instanceOf(message, Request);
      sent.push(message);

      return await Promise.resolve(response);
    },
  });

  return async (
    operation: string,
    format: Format,
    stream: ReadableStream<Uint8Array>,
    revision: number
  ) => {
    const read = feed[operation];
    assert.isDefined(read);

    const headers = {
      "Content-Type": format.type,
      "X-Trace": String(revision),
    };

    response = new Response(stream, { status: 207, headers });
    hooks.length = 0;

    const body = [{ data: "a\nb" }, { data: "猫" }];

    const reply = await read({ body }, { signal: AbortSignal.timeout(2000) });

    expect(hooks).toStrictEqual(["authorize", "fetch"]);

    const request = sent.pop();
    assert.isDefined(request);
    assert.strictEqual(request.method, "POST");
    assert.strictEqual(request.url, `https://wire.test/${operation}`);
    assert.strictEqual(request.headers.get("Content-Type"), format.type);
    assert.strictEqual(request.headers.get("X-Auth"), "ok");
    expect(new Uint8Array(await request.arrayBuffer())).toStrictEqual(
      new TextEncoder().encode(format.sent)
    );
    expect([reply.status, reply.match, reply.ok]).toStrictEqual([
      207,
      "2XX",
      true,
    ]);
    expect([...reply.headers]).toStrictEqual([...new Headers(headers)]);

    if (reply.body.kind === "decoded") {
      assert.strictEqual(reply.body.contentType, format.type);
    }

    return reply.body;
  };
}

describe("OpenAPI 3.2.1 sequential records", () => {
  it("refuses a short batch and a projected empty item before authorisation", async () => {
    const content = { "application/jsonl": { schema, itemSchema } };
    const send = await transport("3.2.1", [{ requestBody: { content } }]);
    const first = { data: "first" };
    const last = { data: "second", toJSON: () => ({ data: "" }) };
    await expect(
      send(0, { body: [first] }, "Invalid request body", shortArray)
    ).resolves.toStrictEqual({ hooks: "" });
    await expect(
      send(0, { body: [first, last] }, "Invalid request body item 1", emptyData)
    ).resolves.toStrictEqual({ hooks: "" });
  });

  it.each([false, true])(
    "checks ordered records and termination (single-byte chunks = %s)",
    { timeout: 30_000 },
    async (split) => {
      const exchange = await client();

      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      for (const { media, format, mode, operationId } of operations()) {
        for (const { first, tail, wire } of scenarios(format, mode)) {
          const input = { media, mode, first, tail };
          const open = tail === "Return";

          const { stream, stops } = source(format.prefix + wire, split, open);

          const body = await exchange(
            operationId,
            format,
            stream,
            trace.length
          );

          const result = await readBody(body, media, open, tail === "Cut");
          assert.isFalse(stream.locked);
          assert.lengthOf(stops, 1);

          const state = {
            input: { Some: input },
            ...result,
            cancelled: stops[0] === "cancel",
          };

          trace.push(
            { action: "read", args: [input], state },
            { action: "reset", args: [], state: initial }
          );
        }
      }

      expect(trace).toHaveLength(761);
      await expect(checkAllTransitions("records", trace)).resolves.toBe(760);
    }
  );
});
