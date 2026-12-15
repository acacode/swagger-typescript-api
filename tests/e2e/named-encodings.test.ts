import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { assert, describe, expect, it } from "vitest";

import { generateApi } from "../../src/index.ts";
import type { JsonValue } from "../../src/ir.ts";
import { parts, transport } from "../conformance/transport.ts";
import { doc } from "../support.ts";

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
