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

type Exchange<Data> = (input: {
  body?: unknown;
  contentType?: string;
}) => Promise<HttpCase<"2XX", number, Decoded<string, Data>>>;

async function client<Data = unknown>(
  content: Raw,
  components: Raw = {},
  openapi = "3.2.1"
) {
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
    createClient: (options: ClientOptions) => {
      mail: { exchange: Exchange<Data> };
    };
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

function imageResponse(nested: boolean, parameter: string, file: boolean) {
  const filename = file ? '; filename="f.png"' : "";

  const inner = [
    "--Inner",
    `Content-Disposition: form-data; name="x"${filename}`,
    `Content-Type: IMAGE/PNG; ${parameter}; charset=UTF-8`,
    "",
    "abc",
    "--Inner--",
    "",
  ].join("\r\n");

  const outer = [
    "--Outer",
    "Content-Type: multipart/form-data; boundary=Inner",
    "",
    inner,
    "--Outer--",
    "",
  ].join("\r\n");

  return new Response(nested ? outer : inner, {
    status: 201,
    headers: {
      "Content-Type": nested
        ? "multipart/mixed; boundary=Outer"
        : "multipart/form-data; boundary=Inner",
      "X-Trace": "one",
    },
  });
}

describe("Multipart binary content type preservation", () => {
  const error = "Blob would change a multipart content type parameter";

  it("protects an undeclared file field when a nested form is streamed", async () => {
    const { exchange, fetch } = await client<
      AsyncIterableIterator<{ x: File }>
    >({
      [mixed]: {
        itemSchema: {
          type: "object",
          properties: { note: { type: "string" } },
        },
        itemEncoding: { contentType: form },
      },
    });

    async function stream(profile: string) {
      fetch.mockResolvedValueOnce(
        imageResponse(true, `profile=${profile}`, true)
      );
      const { body } = await exchange({});
      assert(body.kind === "decoded");

      return body.data;
    }

    const invalid = await stream("V2");
    await expect(invalid.next()).rejects.toThrow(error);
    await expect(invalid.next()).resolves.toMatchObject({ done: true });

    const valid = await stream("v2");
    await expect(valid.next()).resolves.toMatchObject({
      done: false,
      value: {
        x: { name: "f.png", type: "image/png; profile=v2; charset=utf-8" },
      },
    });
    await expect(valid.next()).resolves.toMatchObject({ done: true });
  });

  it.each([
    { openapi: "3.0.4", nested: false },
    { openapi: "3.1.2", nested: false },
    { openapi: "3.2.1", nested: false },
    { openapi: "3.2.1", nested: true },
  ])(
    "keeps file metadata or rejects lossy parameters in $openapi (nested=$nested)",
    async ({ openapi, nested }) => {
      const schema = object(
        openapi === "3.0.4" ? { type: "string", format: "binary" } : {}
      );

      const encoding = { x: { contentType: "image/*" } };

      const content = nested
        ? {
            [mixed]: {
              schema: list(schema),
              itemEncoding: { contentType: form, encoding },
            },
          }
        : { [form]: { schema, encoding } };

      const { exchange, fetch } = await client<{ x: Blob } | { x: Blob }[]>(
        content,
        {},
        openapi
      );

      for (const file of [true, false]) {
        for (const parameter of [
          "profile=V2",
          'profile="V2"',
          'profile="a\tb"',
        ]) {
          const response = imageResponse(nested, parameter, file);
          fetch.mockResolvedValueOnce(response);
          const result = await exchange({});
          expect(result.headers).toBe(response.headers);
          expect(result).toStrictEqual({
            ok: true,
            match: "2XX",
            status: 201,
            headers: response.headers,
            body: {
              kind: "invalid",
              cause: new TypeError(error),
            },
          });
        }

        fetch.mockResolvedValueOnce(imageResponse(nested, "profile=v2", file));
        const { body } = await exchange({});
        assert(body.kind === "decoded");
        const image = Array.isArray(body.data) ? body.data[0]?.x : body.data.x;
        assert.instanceOf(image, Blob);
        expect(image.type).toBe("image/png; profile=v2; charset=utf-8");
        expect(image instanceof File ? image.name : null).toBe(
          file ? "f.png" : null
        );
        await expect(image.text()).resolves.toBe("abc");
      }
    }
  );
});
