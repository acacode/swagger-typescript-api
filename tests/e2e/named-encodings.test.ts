import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { assert, describe, expect, it, vi } from "vitest";

import { generateApi, writeFiles } from "../../src/index.ts";
import type { JsonValue } from "../../src/ir.ts";
import type {
  ClientOptions,
  HttpCase,
  Decoded,
} from "../../src/runtime/fetch.ts";
import { parts, transport } from "../conformance/transport.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";

const form = "application/x-www-form-urlencoded";
const multipart = "multipart/form-data";
const mixed = "multipart/mixed";
const text = { type: "string" };
const list = (items: JsonValue) => ({ type: "array", items });
const json = { contentType: "application/json" };
const packed = { style: "form", explode: false };

const query = (media: JsonValue) => ({
  parameters: [
    { name: "filter", in: "querystring", content: { [form]: media } },
  ],
});

const upload = (media: JsonValue, type = form) => ({
  requestBody: { content: { [type]: media } },
});

function field(schema: JsonValue, encoding: JsonValue) {
  return {
    schema: {
      type: "object",
      required: ["tags"],
      properties: { tags: schema },
    },
    encoding: { tags: encoding },
  };
}

async function posted(request: Request | undefined) {
  assert.instanceOf(request, Request);
  const entries = await parts(request);

  return entries.map((part) => [
    part.name,
    new TextDecoder().decode(part.arrayBuffer),
  ]);
}

async function observe(
  send: Awaited<ReturnType<typeof transport>>,
  body: JsonValue
) {
  const postedForm = await send(0, { body });
  const parameters = await send(1, { query: body });
  const message = await send(2, { body });

  return {
    body: await postedForm.request?.text(),
    query: parameters.request?.url,
    parts: await posted(message.request),
  };
}

describe("OpenAPI 3.2 encoding by name", () => {
  it("repeats explicit JSON values and applies styles to each row of forms and whole queries", async () => {
    const media = {
      schema: {
        type: "object",
        properties: {
          tags: list(text),
          rows: list(list(text)),
          groups: list(list(text)),
          config: list({ type: "object" }),
          labels: list(text),
        },
      },
      encoding: { tags: json, rows: json, labels: packed },
    };

    const send = await transport("3.2.1", [
      upload(media),
      query(media),
      upload(media, multipart),
    ]);

    const body: JsonValue = {
      tags: ["雪", "a,b"],
      rows: [["x", "y"], []],
      groups: [["a"], ["b"]],
      config: [{ a: 1 }, { b: 2 }],
      labels: ["one", "two"],
    };

    const expected = [
      ["tags", '"雪"'],
      ["tags", '"a,b"'],
      ["rows", '["x","y"]'],
      ["rows", "[]"],
      ["groups", '["a"]'],
      ["groups", '["b"]'],
      ["config", '{"a":1}'],
      ["config", '{"b":2}'],
      ["labels", "one"],
      ["labels", "two"],
    ];

    const wire = new URLSearchParams(expected).toString();
    await expect(observe(send, body)).resolves.toStrictEqual({
      body: wire,
      query: `https://wire.test/op1?${wire}`,
      parts: expected,
    });
  });

  it("encodes rows and objects as one styled value per item", async () => {
    const media = {
      schema: {
        type: "object",
        properties: {
          rows: list(list(text)),
          objects: list({ type: "object" }),
        },
      },
      encoding: {
        rows: { style: "pipeDelimited", explode: false },
        objects: packed,
      },
    };

    const send = await transport("3.2.1", [
      upload(media),
      query(media),
      upload(media, multipart),
    ]);

    const body: JsonValue = {
      rows: [
        ["桜", "a b"],
        ["c", "d"],
      ],
      objects: [{ a: "x", b: "y" }, { c: "d" }],
    };

    const wire =
      "rows=%E6%A1%9C%7Ca%20b&rows=c%7Cd&objects=a,x,b,y&objects=c,d";

    await expect(observe(send, body)).resolves.toStrictEqual({
      body: wire,
      query: `https://wire.test/op1?${wire}`,
      parts: [
        ["rows", "桜|a b"],
        ["rows", "c|d"],
        ["objects", "a,x,b,y"],
        ["objects", "c,d"],
      ],
    });
  });

  it("repeats scalar values in nested forms even with explode disabled", async () => {
    const media = field({ ...list(text), minItems: 2 }, packed);

    const nested = {
      schema: list(media.schema),
      itemEncoding: { contentType: multipart, encoding: media.encoding },
    };

    const send = await transport("3.2.1", [upload(nested, mixed)]);

    const { request } = await send(0, {
      body: [{ tags: ["first", "second"] }],
    });

    assert.instanceOf(request, Request);
    const raw = await request.text();
    expect(raw.match(/name="tags"/gu)).toHaveLength(2);
    expect(raw).toContain("\r\n\r\nfirst\r\n");
    expect(raw).toContain("\r\n\r\nsecond\r\n");
  });

  it("rejects missing entries and items with the wrong output name or arity before authorisation", async () => {
    const rows = field(list(list(text)), { style: "form", explode: true });

    const members = field(list({ type: "object" }), {
      style: "form",
      explode: true,
    });

    const media = field(list(text), json);

    const send = await transport("3.2.1", [
      upload(media),
      query(media),
      upload(media, multipart),
      upload(rows),
      query(rows),
      upload(rows, multipart),
      upload(members),
      query(members),
      upload(members, multipart),
    ]);

    const tags = ["first"];
    tags[2] = "last";
    Object.setPrototypeOf(tags, Object.assign([], { 1: "inherited" }));

    for (const index of [0, 1, 2]) {
      const input = index === 1 ? { query: { tags } } : { body: { tags } };
      const rejected = await send(index, input, "Missing array item for tags");
      expect(rejected.hooks).toBe("");
    }

    for (const index of [3, 4, 5, 6, 7, 8]) {
      const invalid = { tags: index < 6 ? [["a", "b"]] : [{ renamed: "x" }] };

      const input =
        index === 4 || index === 7 ? { query: invalid } : { body: invalid };

      const rejected = await send(
        index,
        input,
        "Expected one field named tags per item"
      );

      expect(rejected.hooks).toBe("");
    }
  });

  it.each(["3.0.4", "3.1.2"] as const)(
    "keeps aggregate encodings in %s",
    async (version) => {
      const media = field(list(text), packed);

      const send = await transport(version, [
        upload(media),
        upload(field(list(text), json)),
        upload(media, multipart),
      ]);

      const body = { tags: ["first", "second"] };
      const styled = await send(0, { body });
      const content = await send(1, { body });
      const message = await send(2, { body });
      await expect(styled.request?.text()).resolves.toBe("tags=first,second");
      await expect(content.request?.text()).resolves.toBe(
        "tags=%5B%22first%22%2C%22second%22%5D"
      );
      await expect(posted(message.request)).resolves.toStrictEqual(
        version === "3.0.4"
          ? [
              ["tags", "first"],
              ["tags", "second"],
            ]
          : [["tags", "first,second"]]
      );
    }
  );

  it("rejects item styles with no scalar representation at the Encoding Object", async () => {
    for (const type of [form, multipart]) {
      const media = field(list(text), {
        style: "pipeDelimited",
        explode: false,
      });

      const result = await generateApi({
        source: doc({
          openapi: "3.2.1",
          paths: {
            "/fields": {
              post: {
                ...upload(media, type),
                responses: { "204": { description: "Sent" } },
              },
            },
          },
        }),
      });

      expect(result).toMatchObject({
        ok: false,
        diagnostics: [
          {
            code: type === form ? "INPUT_BODY" : "INPUT_MULTIPART",
            source: {
              pointer: `/paths/~1fields/post/requestBody/content/${type.replace(
                "/",
                "~1"
              )}/encoding/tags`,
            },
          },
        ],
      });
    }
  });

  it("preserves item boundaries across escaping and repeated keys", async () => {
    const media = field(list(text), packed);

    const send = await transport("3.2.1", [
      upload(media),
      query(media),
      upload(media, multipart),
    ]);

    await new Hegel(async (tc) => {
      const tags = tc.draw(
        gs.arrays(gs.text({ alphabet: "桜abc% +&=|,", maxSize: 10 }), {
          minSize: 1,
          maxSize: 4,
        })
      );

      const expected = tags.map((value) => ["tags", value]);

      const wire = tags
        .map((value) => `tags=${encodeURIComponent(value)}`)
        .join("&");

      await expect(observe(send, { tags })).resolves.toStrictEqual({
        body: wire,
        query: `https://wire.test/op1?${wire}`,
        parts: expected,
      });
    })
      .settings({ testCases: 32 })
      .databaseKey("sta.named-encoding")
      .run();
  });
});

function responseSource(media: JsonValue, type = form, openapi = "3.2.1") {
  const content = { [type]: media };

  return doc({
    openapi,
    paths: {
      "/fields": {
        get: {
          operationId: "download",
          responses: { "201": { description: "Result", content } },
        },
      },
    },
  });
}

async function responseClient(
  media: JsonValue,
  type = form,
  version = "3.2.1"
) {
  const directory = await temporaryClientDirectory();
  const result = await pets({ source: responseSource(media, type, version) });
  await writeFiles(result, { directory });

  const { createClient } = await vi.importActual<{
    createClient: (options: ClientOptions) => {
      fields: {
        download: () => Promise<
          HttpCase<string, number, Decoded<string, unknown>>
        >;
      };
    };
  }>(pathToFileURL(join(directory, "index.ts")).href);

  const fetch = vi.fn<typeof globalThis.fetch>();

  const { download } = createClient({
    baseUrl: "https://wire.test",
    fetch,
  }).fields;

  return async (bytes: BodyInit, mediaType = type) => {
    fetch.mockResolvedValueOnce(
      new Response(bytes, {
        status: 201,
        headers: { "Content-Type": mediaType },
      })
    );

    return await download();
  };
}

describe("OpenAPI 3.2 named form responses", () => {
  it("collapses same-name fields in order and decodes each declared value once", async () => {
    const media = {
      schema: {
        type: "object",
        properties: {
          tags: list(text),
          ids: list({ type: "integer", format: "int64" }),
          words: list(text),
          rows: list(list(text)),
          meta: { type: "object" },
          flag: { type: "boolean" },
          raw: {},
        },
      },
      encoding: { tags: packed, words: json },
    };

    const download = await responseClient(media);

    const raw =
      "tags=one+two&ids=9223372036854775807&tags=%E9%9B%AA%2B&words=%22%2C%22&rows=%5B%22one%22%5D&rows=%5B%5D&meta=%7B%22a%22%3A1%7D&flag=true&raw=false&extra=42&extra=false";

    await expect(download(raw)).resolves.toMatchObject({
      status: 201,
      body: {
        kind: "decoded",
        contentType: form,
        data: {
          tags: ["one two", "雪+"],
          ids: [9_223_372_036_854_775_807n],
          words: [","],
          rows: [["one"], []],
          meta: { a: 1 },
          flag: true,
          raw: "false",
          extra: ["42", "false"],
        },
      },
    });
  });

  it("applies the schema at each repeated position and keeps unknown values textual", async () => {
    const download = await responseClient({
      schema: {
        type: "object",
        properties: {
          mixed: { type: "array", prefixItems: [{ type: "integer" }, text] },
          other: {
            type: "array",
            prefixItems: [{}],
            items: { type: "boolean" },
          },
          raw: {},
        },
      },
    });

    await expect(
      download(
        "mixed=1&other=false&mixed=2&mixed=true&other=true&raw=1&raw=false"
      )
    ).resolves.toMatchObject({
      body: {
        kind: "decoded",
        data: {
          mixed: [1, "2", "true"],
          other: ["false", true],
          raw: ["1", "false"],
        },
      },
    });
  });

  it("uses the complete typed result and selects JSON for mixed scalar declarations", async () => {
    const media = {
      schema: {
        type: "object",
        required: ["ids", "choice"],
        properties: {
          ids: list({ type: "integer", format: "int64" }),
          choice: { oneOf: [text, { type: "integer" }] },
        },
      },
      encoding: { choice: json },
    };

    const result = await pets({ source: responseSource(media) });
    await expect(
      consumerDiagnostics(
        result,
        `
      declare const reply:api.DownloadResult;
      if(reply.body.kind === "decoded"){
        const ids: bigint[] = reply.body.data.ids;
        const choice: string | number = reply.body.data.choice;
      }
    `
      )
    ).resolves.toStrictEqual([]);

    const download = await responseClient(media);
    await expect(download("ids=7&choice=%227%22")).resolves.toMatchObject({
      body: { kind: "decoded", data: { ids: [7n], choice: "7" } },
    });
    await expect(download("ids=7&choice=7")).resolves.toMatchObject({
      body: { kind: "decoded", data: { ids: [7n], choice: 7 } },
    });
  });

  it("validates the complete object after decoding and rejects malformed fields", async () => {
    const media = {
      schema: {
        type: "object",
        required: ["id", "tags"],
        additionalProperties: false,
        properties: {
          id: { type: "integer", minimum: 1 },
          tags: { ...list(text), minItems: 2 },
        },
      },
      encoding: { tags: json },
    };

    const download = await responseClient(media);
    const valid = "id=1&tags=%22a%22&tags=%22b%22";

    for (const raw of [
      "id=1&tags=%22a%22",
      "tags=%22a%22&tags=%22b%22",
      valid.replace("id=1", "id=0"),
      `${valid}&id=2`,
      `${valid}&other=3`,
      valid.replace("%22a%22", "true"),
      valid.replace("%22a%22", "%5B"),
      valid.replace("%22a%22", "%22bad%zz%22"),
      valid.replace("%22a%22", "%22%FF%22"),
      new Blob([valid.slice(0, -3), Uint8Array.of(255), "%22"]),
    ]) {
      await expect(download(raw)).resolves.toMatchObject({
        status: 201,
        body: { kind: "invalid" },
      });
    }

    await expect(
      download(valid, `${form}; charset=iso-8859-1`)
    ).resolves.toMatchObject({
      status: 201,
      body: { kind: "invalid" },
    });
    await expect(download(valid)).resolves.toMatchObject({
      status: 201,
      body: { kind: "decoded", data: { id: 1, tags: ["a", "b"] } },
    });
  });

  it("handles declared dictionary fields and leaves untyped strings untouched", async () => {
    const download = await responseClient({
      schema: {
        type: "object",
        additionalProperties: list({ type: "integer" }),
      },
    });

    const reply = await download("a=2&__proto__=4&a=3");
    assert(reply.body.kind === "decoded");
    expect(reply.body.data).toStrictEqual({ a: [2, 3], ["__proto__"]: [4] });

    for (const version of ["3.1.2", "3.2.1"]) {
      const raw = await responseClient({}, form, version);
      await expect(raw("x=1+2")).resolves.toMatchObject({
        body: { kind: "decoded", data: "x=1+2" },
      });
    }
  });

  it("distinguishes repeated scalar values from ambiguous structured styles", async () => {
    for (const type of [form, multipart]) {
      const result = await generateApi({
        source: responseSource(field(list(list(text)), packed), type),
      });

      const path = type.replace("/", "~1");
      expect(result).toMatchObject({
        ok: false,
        diagnostics: [
          {
            code: type === form ? "INPUT_BODY" : "INPUT_MULTIPART",
            source: {
              pointer: `/paths/~1fields/get/responses/201/content/${path}/encoding/tags`,
            },
          },
        ],
      });
    }

    const media = field({ ...list(text), minItems: 2 }, packed);
    const download = await responseClient(media, multipart);
    const data = new FormData();
    data.append("tags", "one");
    data.append("tags", "two");
    const body = new Response(data);
    const type = body.headers.get("content-type");
    assert(type !== null);
    await expect(
      download(await body.arrayBuffer(), type)
    ).resolves.toMatchObject({
      body: { kind: "decoded", data: { tags: ["one", "two"] } },
    });
  });

  it("validates branch constraints only after selecting the field codecs", async () => {
    const schema = {
      type: "object",
      properties: {
        status: { const: [0, "1"] },
        other: list({ type: "integer" }),
      },
      oneOf: [{ required: ["status"] }, { required: ["other"] }],
    };

    const download = await responseClient({ schema });
    await expect(download("status=0&status=1")).resolves.toMatchObject({
      body: { kind: "decoded", data: { status: [0, "1"] } },
    });
    await expect(download("other=1")).resolves.toMatchObject({
      body: { kind: "decoded", data: { other: [1] } },
    });
    await expect(download("status=0&status=1&other=1")).resolves.toMatchObject({
      body: { kind: "invalid" },
    });

    const incompatible = await generateApi({
      source: responseSource({
        schema: {
          type: "object",
          oneOf: [
            { properties: { value: text } },
            { properties: { value: list(text) } },
          ],
        },
      }),
    });

    expect(incompatible).toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: "INPUT_BODY",
          source: {
            pointer:
              "/paths/~1fields/get/responses/201/content/application~1x-www-form-urlencoded/schema/oneOf/0",
          },
        },
      ],
    });
  });

  it("diagnoses ambiguous field cardinality at the declaration", async () => {
    const result = await generateApi({
      source: responseSource(field({ oneOf: [text, list(text)] }, json)),
    });

    expect(result).toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: "INPUT_BODY",
          source: {
            pointer:
              "/paths/~1fields/get/responses/201/content/application~1x-www-form-urlencoded/schema/properties/tags",
          },
        },
      ],
    });
  });
});
