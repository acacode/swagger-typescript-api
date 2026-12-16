import { setImmediate } from "node:timers/promises";

import { assert, describe, expect, it, vi } from "vitest";
import * as z from "zod/mini";

import type {
  CallOptions,
  ClientOptions,
  Decoded,
  HttpCase,
} from "../../src/runtime/types.ts";
import { doc } from "../support.ts";
import { modelClient } from "./client.ts";
import { validationIssues } from "./issues.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";

const events = "text/event-stream";
const mixed = "multipart/mixed";
const value = { type: "string", enum: ["ok"] };

const formats = [
  { type: events, bad: "data: bad\n\n" },
  { type: "application/jsonl", bad: '"bad"\n' },
  { type: "application/x-ndjson", bad: '"bad"\n' },
  { type: "application/json-seq", bad: '\u001E"bad"\n' },
  { type: mixed, bad: "--b\r\nContent-Type: text/plain\r\n\r\nbad\r\n--b\r\n" },
];

type Reply = HttpCase<
  "200",
  200,
  Decoded<string, AsyncIterable<unknown> | unknown[]>
>;

type Download = (
  input: Record<string, never>,
  options: CallOptions
) => Promise<Reply>;

async function client(type: string, legacy: boolean, complete: boolean) {
  const itemSchema =
    type === events ? { type: "object", properties: { data: value } } : value;

  const media = legacy
    ? { schema: value }
    : {
        itemSchema,
        ...(complete && { schema: { type: "array" } }),
        ...(type === mixed && { itemEncoding: { contentType: "text/plain" } }),
      };

  const source = doc({
    openapi: legacy ? "3.1.2" : "3.2.1",
    paths: {
      "/feed": {
        get: {
          operationId: "download",
          responses: {
            200: { description: "Feed", content: { [type]: media } },
          },
        },
      },
    },
  });

  const event = legacy
    ? '{event: string; id: string; data: "ok"}'
    : '{data: "ok"; event?: string; id?: string; retry?: number}';

  const item = type === events ? event : '"ok"';
  const expected = complete ? "Item[]" : "AsyncIterable<Item>";
  const { url, check } = await modelClient(source);
  await check(`
    type Item = ${item};
    const reply = await client.feed.download({}, {signal: new AbortController().signal});
    type Delivery = Assert<Equal<Data<typeof reply>, ${expected}>>;
    if (reply.body.kind === "decoded") {
      for await (const entry of reply.body.data) {
        const value: "ok" = ${type === events ? "entry.data" : "entry"};
      }
    }
  `);

  const { createClient } = await vi.importActual<{
    createClient: (options: ClientOptions) => { feed: { download: Download } };
  }>(url);

  const fetch = vi.fn<typeof globalThis.fetch>();

  const { download } = createClient({
    baseUrl: "https://example.test",
    fetch,
  }).feed;

  return async (body: ReadableStream<Uint8Array>, signal: AbortSignal) => {
    const headers = {
      "Content-Type": type === mixed ? `${type}; boundary=b` : type,
    };

    fetch.mockResolvedValueOnce(new Response(body, { headers }));

    return await download({}, { signal });
  };
}

type Read = Awaited<ReturnType<typeof client>>;

type Phase = "Unread" | "Pending" | "Collecting";

type Stop = "Return" | "Abort" | "Disconnect" | "Malformed";

async function observe(
  read: Read,
  { type, bad }: (typeof formats)[number],
  phase: Phase,
  stop: Stop
) {
  const malformed = validationIssues({
    code: "invalid_value",
    values: ["ok"],
    path: type === events ? ["data"] : [],
  });

  const abort = new AbortController();
  const cause = new TypeError("Connection lost");
  const cancel = vi.fn<() => void>();
  let pulls = 0;

  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls += 1;

        if (stop === "Abort") {
          abort.abort();
        } else if (stop === "Disconnect") {
          controller.error(cause);
        } else if (stop === "Malformed") {
          controller.enqueue(new TextEncoder().encode(bad));
        }
      },
      cancel,
    },
    { highWaterMark: 0 }
  );

  const response = read(stream, abort.signal);

  async function consume() {
    const { body } = await response;

    if (body.kind === "invalid") {
      expect(
        body.cause,
        "Transport failure reported as invalid input"
      ).not.toBe(cause);
      malformed(body);

      return "Invalid";
    }

    assert(body.kind === "decoded" && !Array.isArray(body.data));
    const iterator = body.data[Symbol.asyncIterator]();
    const pending = phase === "Pending" ? iterator.next() : undefined;

    if (stop === "Return") {
      await setImmediate();
      expect(pulls).toBe(phase === "Pending" ? 1 : 0);
      const returned = iterator.return?.();
      expect(cancel, "Return must interrupt the source").toHaveBeenCalledOnce();
      await returned;
    } else if (phase === "Unread") {
      abort.abort();
    }

    const result = await (pending ?? iterator.next());
    assert.isTrue(result.done);

    return "Done";
  }

  let outcome: string;

  try {
    outcome = await consume();
  } catch (error) {
    if (error === cause) {
      outcome = "Transport";
    } else if (abort.signal.aborted && error === abort.signal.reason) {
      outcome = "Aborted";
    } else if (error instanceof z.core.$ZodError) {
      malformed({ cause: error });
      outcome = "Thrown";
    } else {
      throw error;
    }
  }

  assert.isFalse(stream.locked);
  assert.isAtMost(cancel.mock.calls.length, 1);

  return {
    input: { Some: { phase, stop } },
    result: outcome,
    cancelled: cancel.mock.calls.length === 1,
  };
}

const initial = { input: "None", result: "Idle", cancelled: false };

describe("Response stream lifetime", () => {
  it.each(formats)(
    "classifies each termination of $type",
    { timeout: 60_000 },
    async (format) => {
      const { type } = format;
      const streaming = await client(type, false, false);
      const batch = await client(type, false, true);

      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      const cases = [
        ["Unread", ["Return", "Abort"]],
        ["Pending", ["Return", "Abort", "Disconnect", "Malformed"]],
        ["Collecting", ["Abort", "Disconnect", "Malformed"]],
      ] as const;

      for (const [phase, stops] of cases) {
        for (const stop of stops) {
          const state = await observe(
            phase === "Collecting" ? batch : streaming,
            format,
            phase,
            stop
          );

          trace.push(
            { action: "finish", args: [{ phase, stop }], state },
            { action: "reset", args: [], state: initial }
          );
        }
      }

      await expect(checkAllTransitions("streams", trace)).resolves.toBe(18);
    }
  );

  it.each(["Unread", "Pending"] as const)(
    "interrupts %s pre-3.2 event streams",
    { timeout: 60_000 },
    async (phase) => {
      const read = await client(events, true, false);

      const result = await observe(
        read,
        { type: events, bad: "" },
        phase,
        "Return"
      );

      expect(result).toMatchObject({
        result: "Done",
        cancelled: true,
      });
    }
  );
});
