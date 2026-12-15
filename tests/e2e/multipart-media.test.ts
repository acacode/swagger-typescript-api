import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { assert, describe, expect, it, vi } from "vitest";

import { writeFiles } from "../../src/index.ts";
import type { JsonValue, Raw } from "../../src/ir.ts";
import type {
  ClientOptions,
  Decoded,
  HttpCase,
} from "../../src/runtime/fetch.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";

const form = "multipart/form-data";
const mixed = "multipart/mixed";
const range = "multipart/*";
const object = (x: JsonValue) => ({ type: "object", properties: { x } });
const list = (items: JsonValue) => ({ type: "array", items });

type Exchange = (input: {
  body?: unknown;
  contentType?: string;
}) => Promise<HttpCase<"2XX", number, Decoded<string, unknown>>>;

async function client(content: Raw, components: Raw = {}, openapi = "3.2.1") {
  const source = doc({
    openapi,
    security: [{ key: [] }],
    components: {
      ...components,
      securitySchemes: {
        key: { type: "apiKey", in: "header", name: "X-Auth" },
      },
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

  const directory = await temporaryClientDirectory();
  await writeFiles(await pets({ source }), { directory });

  const { createClient } = await vi.importActual<{
    createClient: (options: ClientOptions) => { mail: { exchange: Exchange } };
  }>(pathToFileURL(join(directory, "index.ts")).href);

  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    assert.instanceOf(input, Request);
    const request = input.clone();

    return new Response(await request.arrayBuffer(), {
      status: 201,
      headers: request.headers,
    });
  });

  const authorize = vi.fn<NonNullable<ClientOptions["authorize"]>>(() => ({
    key: { headers: { "X-Auth": "ok" } },
  }));

  const { exchange } = createClient({
    baseUrl: "https://example.test",
    fetch,
    authorize,
  }).mail;

  return { exchange, fetch, authorize };
}

const textItem = object({ type: "string" });
const message = { schema: list(textItem) };

describe("Ordered multipart media ranges", () => {
  const modes = [
    { mode: "complete", media: message },
    { mode: "streamed", media: { itemSchema: textItem } },
  ];

  const error = "Declare multipart/form-data explicitly to name ordered parts";

  it.each(modes)(
    "rejects a form selected by a $mode range before authorisation",
    async ({ media }) => {
      const { exchange, fetch, authorize } = await client({ [range]: media });
      const body = [{ x: "one" }];

      await expect(
        exchange({ body, contentType: "Multipart/Form-Data; version=2" })
      ).rejects.toThrow(error);
      expect(authorize).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it.each(modes)(
    "cancels a $mode form reply selected by a range without consuming it",
    async ({ media }) => {
      const { exchange, fetch } = await client(
        { [range]: { $ref: "#/components/mediaTypes/Message" } },
        { mediaTypes: { Message: media } }
      );

      const cancel = vi.fn<() => void>();

      const pull = vi.fn<
        (controller: ReadableStreamDefaultController<Uint8Array>) => void
      >((controller) => {
        controller.close();
      });

      const stream = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });

      const response = new Response(stream, {
        status: 201,
        headers: { "content-type": "MULTIPART/FORM-DATA; boundary=inner" },
      });

      fetch.mockResolvedValueOnce(response);

      const result = await exchange({});

      expect(result).toStrictEqual({
        status: 201,
        ok: true,
        headers: response.headers,
        match: "2XX",
        body: { kind: "invalid", cause: new TypeError(error) },
      });
      expect(cancel).toHaveBeenCalledOnce();
      expect(pull).not.toHaveBeenCalled();
      expect(stream.locked).toBeFalsy();
    }
  );

  it("prefers an explicit form descriptor and still echoes ordinary mixed messages", async () => {
    const { exchange, fetch, authorize } = await client(
      {
        [range]: message,
        [form]: { $ref: "#/components/mediaTypes/Message" },
      },
      { mediaTypes: { Message: message } }
    );

    const body = [{ x: "one" }];

    for (const contentType of [mixed, form]) {
      const reply = await exchange({ body, contentType });
      const request = fetch.mock.lastCall?.[0];
      assert.instanceOf(request, Request);
      const wire = await request.text();
      expect(wire).toContain(
        contentType === form
          ? 'Content-Disposition: form-data; name="x"'
          : '{"x":"one"}'
      );
      expect(reply.body).toStrictEqual({
        kind: "decoded",
        contentType: contentType === form ? form : range,
        data: body,
      });
    }

    expect(authorize).toHaveBeenCalledTimes(2);
  });
});
