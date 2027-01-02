import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { assert, describe, expect, it, vi } from "vitest";

import * as Sta from "../../src/index.ts";
import type { JsonValue } from "../../src/ir.ts";
import type {
  ClientOptions,
  Decoded,
  HttpCase,
} from "../../src/runtime/types.ts";
import { parts, transport } from "../conformance/transport.ts";
import { consumerDiagnostics } from "../consumer.ts";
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

const explicit = {
  type: "object",
  oneOf: [
    { type: "object", ...many },
    { type: "object", ...single },
  ],
};

const shared = { $ref: "#/components/schemas/Tagged" };

function source(message: JsonValue, reply?: JsonValue) {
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
          responses: {
            200: {
              description: "Received",
              ...(reply !== undefined && { content: { [mixed]: reply } }),
            },
          },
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

async function generated(message: JsonValue, reply?: JsonValue) {
  const result = await pets({ source: source(message, reply) });
  const directory = await temporaryClientDirectory();
  await Sta.write(result, { directory });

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

async function checkBundles(request: Request, name: string, values: string[]) {
  const wire = await request.text();

  const boundaries = [
    ...wire.matchAll(/multipart\/mixed; boundary=(?<id>[\w-]+)/gu),
  ];

  expect(boundaries).toHaveLength(values.length);

  for (const [index, value] of values.entries()) {
    const boundary = boundaries[index]?.groups?.["id"];
    assert.isDefined(boundary);
    expect(wire).toContain(
      `Content-Disposition: form-data; name="${name}"\r\n` +
        `Content-Type: multipart/mixed; boundary=${boundary}\r\n\r\n` +
        `--${boundary}\r\nContent-Type: text/plain\r\n\r\n${value}\r\n--${boundary}--\r\n`
    );
  }
}

describe("nested multipart form alternatives", () => {
  it("requires a part in each branch's nested message and allows an empty JSON sibling", async () => {
    const bundles = { type: "array", items: list };

    const choice = {
      type: "object",
      oneOf: [
        { properties: { left: bundles }, required: ["left"] },
        { properties: { right: bundles }, required: ["right"] },
      ],
    };

    const encoding = {
      left: { contentType: mixed },
      right: { contentType: mixed },
    };

    const { exchange, fetch, result } = await generated({
      schema: { type: "array", prefixItems: [choice, list], items: false },
      prefixEncoding: [
        { ...nested, encoding },
        { contentType: "application/json" },
      ],
    });

    await expect(exchange({ body: [{ left: [[]] }, []] })).rejects.toThrow(
      "Expected at least one multipart item"
    );
    await expect(exchange({ body: [{ right: [] }, []] })).rejects.toThrow(
      "Expected at least one multipart value for right"
    );
    expect(fetch).not.toHaveBeenCalled();

    await exchange({ body: [{ left: [["a"], ["b"]] }, []] });
    await exchange({ body: [{ right: [["c"]] }, []] });
    expect(fetch).toHaveBeenCalledTimes(2);
    const [left] = fetch.mock.calls[0] ?? [];
    const [right] = fetch.mock.calls[1] ?? [];
    assert.instanceOf(left, Request);
    assert.instanceOf(right, Request);
    await checkBundles(left, "left", ["a", "b"]);
    await checkBundles(right, "right", ["c"]);

    await expect(
      consumerDiagnostics(
        result,
        `
        const a: api.ExchangeInput = { body: [{ left: [["a"], ["b"]] }, []] };
        const b: api.ExchangeInput = { body: [{ right: [["c"]] }, []] };
        const missing: api.ExchangeInput = { body: [/*TS2322*/{}/*end*/, []] };
        const empty: api.ExchangeInput = { body: [/*TS2322*/{ left: [[]] }/*end*/, []] };
        const none: api.ExchangeInput = { body: [/*TS2322*/{ right: [] }/*end*/, []] };
        `
      )
    ).resolves.toStrictEqual([]);
  });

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

function incoming(...forms: [string, string][][]) {
  const wire = forms.map((entries, index) => {
    const content = entries
      .map(
        ([name, value]) =>
          `--inside${index}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
      )
      .join("");

    return `--outer\r\nContent-Type: multipart/form-data; boundary=inside${index}\r\n\r\n${content}--inside${index}--\r\n\r\n`;
  });

  return new Response(`${wire.join("")}--outer--\r\n`, {
    headers: { "content-type": "multipart/mixed; boundary=outer" },
  });
}

const branch = (names: string[], payload: JsonValue) => ({
  properties: { category: { enum: names }, payload },
});

describe("decoding tagged nested forms", () => {
  it("requires one recognised tag even when all other fields decode", async () => {
    const { exchange, fetch } = await generated(media(shared), media(shared));

    const cases = [
      [incoming([["tags", "x"]]), "Missing multipart tag which"],
      [
        incoming([
          ["which", "other"],
          ["tags", "x"],
        ]),
        "Unknown multipart tag which",
      ],
      [
        incoming([
          ["which", "a"],
          ["which", "b"],
        ]),
        "Unexpected repeated multipart field which",
      ],
    ] as const;

    for (const [response, message] of cases) {
      fetch.mockResolvedValueOnce(response);

      const { body } = await exchange({
        body: [{ which: "b", tags: "request" }],
      });

      assert(body.kind === "invalid");
      assert.instanceOf(body.cause, TypeError);
      expect(body.cause.message).toBe(message);
    }
  });

  it("rejects an untagged open alternative that would coerce a scalar to a singleton array", async () => {
    const array = { properties: { tags: list } };

    const alternatives = [
      { if: { properties: { which: { const: "b" } } }, else: array },
      {
        oneOf: [
          { ...array, required: ["a"] },
          { properties: { b: text }, required: ["b"] },
        ],
      },
    ];

    for (const alternative of alternatives) {
      const response = media({ type: "object", ...alternative });

      const result = await Sta.generate({
        source: source(media(shared), response),
      });

      expect(result).toMatchObject({
        ok: false,
        diagnostics: [
          {
            code: "INPUT_MULTIPART",
            source: {
              pointer:
                "/paths/~1mail/post/responses/200/content/multipart~1mixed/schema/items",
            },
            message:
              "Nested response field tags may be repeated or undeclared. Use a required string tag with disjoint values.",
          },
        ],
      });
    }
  });

  it("keeps a common array declaration and a closed alternative unambiguous", async () => {
    for (const rest of [
      { properties: { other: text, tags: list } },
      { properties: { other: text }, additionalProperties: false },
    ]) {
      const response = media({
        type: "object",
        oneOf: [many, { ...rest, required: ["other"] }],
      });

      const { exchange, fetch } = await generated(media(shared), response);
      fetch.mockResolvedValueOnce(
        incoming([
          ["tags", "x"],
          ["which", "a"],
        ])
      );

      const { body } = await exchange({
        body: [{ which: "b", tags: "request" }],
      });

      expect(body).toStrictEqual({
        kind: "decoded",
        contentType: mixed,
        data: [{ which: "a", tags: ["x"] }],
      });
    }
  });

  it("keeps an open field scalar when its array declaration is inactive", async () => {
    const message = media({ type: "object", oneOf: [many, open] });
    const { exchange, fetch } = await generated(message, message);
    fetch.mockResolvedValueOnce(
      incoming(
        [
          ["tags", "hello"],
          ["which", "b"],
        ],
        [
          ["which", "a"],
          ["tags", "item"],
        ]
      )
    );

    const data = [
      { which: "b", tags: "hello" },
      { which: "a", tags: ["item"] },
    ];

    const { body } = await exchange({ body: data });
    expect(body).toStrictEqual({ kind: "decoded", contentType: mixed, data });
  });

  it("uses required disjoint tags in any order and preserves the consumer's union", async () => {
    const { exchange, fetch, result } = await generated(
      media(shared),
      media(shared)
    );

    fetch.mockResolvedValueOnce(
      incoming(
        [
          ["tags", "first"],
          ["which", "a"],
          ["tags", "second"],
        ],
        [
          ["tags", "third"],
          ["which", "b"],
        ],
        [
          ["tags", "fourth"],
          ["which", "a"],
        ]
      )
    );
    const input = { body: [{ which: "a", tags: ["request"] }] };
    const { body } = await exchange(input);
    expect(body).toStrictEqual({
      kind: "decoded",
      contentType: mixed,
      data: [
        { which: "a", tags: ["first", "second"] },
        { which: "b", tags: "third" },
        { which: "a", tags: ["fourth"] },
      ],
    });
    await expect(
      consumerDiagnostics(
        result,
        `
      const send:api.ExchangeInput={body:[{which:"a",tags:["a"]},{which:"b",tags:"b"}]};
      // The single tag is a string.
      const bad:api.ExchangeInput={body:[/*TS2322*/{which:"b",tags:["a"]}/*end*/]};
      declare const result:api.ExchangeResult;
      if(result.body.kind==="decoded"){
        for(const item of result.body.data){
          if(item.which==="a"){const many: string[]|undefined=item.tags;}
          else {const single: string|undefined=item.tags;}
        }
      }
    `
      )
    ).resolves.toStrictEqual([]);
    fetch.mockResolvedValueOnce(
      incoming([
        ["tags", "one"],
        ["tags", "two"],
        ["which", "b"],
      ])
    );
    const invalid = await exchange(input);
    assert(invalid.body.kind === "invalid");
    assert.instanceOf(invalid.body.cause, TypeError);
    expect(invalid.body.cause.message).toBe(
      "Unexpected repeated multipart field tags"
    );
  });

  it("dispatches more than two alternatives and disjoint string enums", async () => {
    const response = media({
      type: "object",
      required: ["category"],
      anyOf: [
        branch(["a", "b"], list),
        branch(["c"], text),
        branch(["d"], { type: "number" }),
      ],
    });

    const { fetch, exchange } = await generated(media(shared), response);
    fetch.mockResolvedValueOnce(
      incoming(
        [
          ["payload", "42"],
          ["category", "d"],
        ],
        [
          ["payload", "42"],
          ["category", "b"],
        ],
        [
          ["payload", "42"],
          ["category", "c"],
        ]
      )
    );

    const { body } = await exchange({
      body: [{ which: "a", tags: ["request"] }],
    });

    expect(body).toStrictEqual({
      kind: "decoded",
      contentType: mixed,
      data: [
        { payload: 42, category: "d" },
        { payload: ["42"], category: "b" },
        { payload: "42", category: "c" },
      ],
    });
  });

  it("diagnoses incompatible multiplicity without a unique required tag", async () => {
    for (const oneOf of [
      [many, { ...single, required: [] }],
      [many, { ...single, properties: { which: { const: "a" }, tags: text } }],
      [{ properties: { tags: list } }, { properties: { tags: text } }],
    ]) {
      const result = await Sta.generate({
        source: source(media(shared), media({ type: "object", oneOf })),
      });

      expect(result).toMatchObject({
        ok: false,
        diagnostics: [
          {
            code: "INPUT_MULTIPART",
            source: {
              pointer:
                "/paths/~1mail/post/responses/200/content/multipart~1mixed/schema/items/oneOf/1/properties/tags",
            },
            message:
              "Multipart alternatives must share one field representation.",
          },
        ],
      });
    }
  });
});
