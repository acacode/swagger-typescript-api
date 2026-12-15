import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { assert, describe, expect, it, vi } from "vitest";

import { writeFiles } from "../../src/index.ts";
import type { JsonValue } from "../../src/ir.ts";
import type {
  ClientOptions,
  Decoded,
  HttpCase,
} from "../../src/runtime/fetch.ts";
import { parts, transport } from "../conformance/transport.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";

const form = "multipart/form-data";
const mixed = "multipart/mixed";
const text = { type: "string" };
const list = { type: "array", items: text };
const nested = { contentType: form };

const many = {
  properties: { which: { const: "a" }, tags: list },
  required: ["which"],
};

const open = { properties: { which: { const: "b" } }, required: ["which"] };

const single = {
  ...open,
  properties: { ...open.properties, tags: text },
};

const explicit = { type: "object", oneOf: [many, single] };
const shared = { $ref: "#/components/schemas/Tagged" };

function source(message: JsonValue) {
  return doc({
    openapi: "3.2.1",
    info: { title: "Mail", version: "1" },
    components: {
      schemas: { Tagged: explicit },
      securitySchemes: {
        key: { type: "apiKey", in: "header", name: "X-Auth" },
      },
    },
    security: [{ key: [] }],
    paths: {
      "/mail": {
        post: {
          operationId: "exchange",
          requestBody: { required: true, content: { [mixed]: message } },
          responses: { 204: { description: "Sent" } },
        },
      },
    },
  });
}

type Exchange = (input: {
  body: object;
}) => Promise<HttpCase<string, number, Decoded<string, JsonValue>>>;

type CreateClient = (options: ClientOptions) => {
  mail: { exchange: Exchange };
};

async function generated(message: JsonValue) {
  const result = await pets({ source: source(message) });
  const directory = await temporaryClientDirectory();
  await writeFiles(result, { directory });

  const { createClient } = await vi.importActual<{
    createClient: CreateClient;
  }>(pathToFileURL(join(directory, "index.ts")).href);

  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementation(
      async () => await Promise.resolve(new Response(null, { status: 204 }))
    );

  const { exchange } = createClient({
    baseUrl: "https://wire.test",
    fetch,
    async authorize() {
      return await Promise.resolve({ key: { headers: { "X-Auth": "ok" } } });
    },
  }).mail;

  return { exchange, fetch, result };
}

function media(items: JsonValue) {
  return { schema: { type: "array", items }, itemEncoding: nested };
}

function operation(items: JsonValue) {
  return {
    requestBody: { required: true, content: { [mixed]: media(items) } },
  };
}

interface Entry {
  which: string;
  tags: string | string[];
}

function fields(boundary: string, { which, tags }: Entry, type = "text/plain") {
  const items = Array.isArray(tags) ? tags : [tags];

  function part(name: string, value: string, mediaType: string) {
    const payload =
      mediaType === "application/json" ? JSON.stringify(value) : value;

    return `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\nContent-Type: ${mediaType}\r\n\r\n${payload}\r\n`;
  }

  const wire =
    part("which", which, "text/plain") +
    items.map((tag) => part("tags", tag, type)).join("");

  return `${wire}--${boundary}--\r\n`;
}

async function checkMessage(
  request: Request,
  entries: Entry[],
  types: string[] = []
) {
  const outer = request.headers.get("content-type")?.split("boundary=")[1];
  assert.isDefined(outer);
  const raw = await request.text();

  const boundaries = [
    ...raw.matchAll(/multipart\/form-data; boundary=(?<id>[\w-]+)/gu),
  ];

  expect(boundaries).toHaveLength(entries.length);

  const expected = entries.map((item, i) => {
    const inner = boundaries[i]?.groups?.["id"];
    assert.isDefined(inner);

    return `--${outer}\r\nContent-Type: multipart/form-data; boundary=${inner}\r\n\r\n${fields(inner, item, types[i])}\r\n`;
  });

  expect(raw).toBe(`${expected.join("")}--${outer}--\r\n`);
}

describe("nested multipart form alternatives", () => {
  it("uses each position's media type before awaiting credentials for concurrent requests", async () => {
    const types = ["text/markdown", "application/json"];

    const { exchange, fetch } = await generated({
      schema: { type: "array", items: shared, maxItems: 2 },
      prefixEncoding: types.map((contentType) => ({
        ...nested,
        encoding: { tags: { contentType } },
      })),
    });

    const a = { which: "a", tags: ["one", "two"] };
    const b = { which: "b", tags: "three" };
    const body = [a, b];
    const first = exchange({ body });
    body.reverse();
    const second = exchange({ body });
    body.length = 0;
    expect(fetch).not.toHaveBeenCalled();
    await Promise.all([first, second]);
    expect(fetch).toHaveBeenCalledTimes(2);
    const [forward] = fetch.mock.calls[0] ?? [];
    const [reverse] = fetch.mock.calls[1] ?? [];
    assert.instanceOf(forward, Request);
    assert.instanceOf(reverse, Request);
    await checkMessage(forward, [a, b], types);
    await checkMessage(reverse, [b, a], types);
  });

  it("keeps inactive array rules out of each open form", async () => {
    const schemas = [
      { type: "object", oneOf: [many, open] },
      {
        type: "object",
        properties: { which: text },
        if: { properties: { which: { const: "b" } } },
        else: { properties: { tags: list } },
      },
    ];

    const send = await transport("3.2.1", schemas.map(operation));
    const a = { which: "a", tags: ["first", "second"] };
    const b = { which: "b", tags: "hello" };

    for (const index of schemas.keys()) {
      for (const body of [
        [a, b],
        [b, a, b],
      ]) {
        const { request } = await send(index, { body });
        assert.isDefined(request);
        await checkMessage(request, body);
      }
    }
  });

  it("selects each tagged scalar or array independently, including singletons", async () => {
    const send = await transport("3.2.1", [operation(explicit)]);
    await new Hegel(async (tc) => {
      const sizes = tc.draw(
        gs.arrays(gs.integers({ minValue: 0, maxValue: 3 }), {
          minSize: 1,
          maxSize: 5,
        })
      );

      const body = sizes.map((size, index) =>
        size === 0
          ? { which: "b", tags: `one${index}` }
          : {
              which: "a",
              tags: Array.from({ length: size }, (_, i) => `many${index}.${i}`),
            }
      );

      const { request } = await send(0, { body });
      assert.isDefined(request);
      await checkMessage(request, body);
    })
      .settings({ testCases: 25 })
      .databaseKey("sta.nested-form-branches")
      .run();
  });

  it("separates repeated nested forms of one shared schema", async () => {
    const schema = {
      type: "object",
      properties: { uploads: { type: "array", items: explicit } },
    };

    const send = await transport("3.2.1", [
      {
        requestBody: {
          content: { [form]: { schema, encoding: { uploads: nested } } },
        },
      },
    ]);

    const a = { which: "a", tags: ["x", "y"] };
    const uploads = [a, { which: "b", tags: "last" }, a];
    const { request } = await send(0, { body: { uploads } });
    assert.isDefined(request);
    const items = await parts(request);
    expect(items.map((item) => item.name)).toStrictEqual([
      "uploads",
      "uploads",
      "uploads",
    ]);

    for (const [index, item] of items.entries()) {
      const boundary = item.headers["content-type"]?.split("boundary=")[1];
      const input = uploads[index];
      assert.isDefined(boundary);
      assert.isDefined(input);
      expect(item.text).toBe(fields(boundary, input));
    }
  });

  it("detects a new branch after JSON serialisation or line ending conversion before authorising", async () => {
    const meta = {
      type: "object",
      properties: { enabled: { type: "boolean" } },
    };

    const conditional = {
      type: "object",
      properties: { meta, which: text },
      if: {
        anyOf: [
          {
            required: ["meta"],
            properties: { meta: { properties: { enabled: { const: false } } } },
          },
          { required: ["which"], properties: { which: { const: "\r\n" } } },
        ],
      },
      else: { properties: { tags: list } },
    };

    const send = await transport("3.2.1", [operation(conditional)]);

    const toJSON = vi.fn<() => { enabled: boolean }>(() => ({
      enabled: false,
    }));

    const items = [
      { meta: { enabled: true, toJSON }, tags: ["one"] },
      { which: "\n", tags: ["two"] },
    ];

    for (const value of items) {
      const capture = await send(
        0,
        { body: [value] },
        "Multipart representation changed for tags"
      );

      expect(capture).toStrictEqual({ hooks: "" });
    }

    expect(toJSON).toHaveBeenCalledOnce();
  });
});
