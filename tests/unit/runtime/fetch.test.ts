import { setImmediate as nextTurn } from "node:timers/promises";
import { isPromise } from "node:util/types";
import { runInNewContext } from "node:vm";

import { parseMultipartStream } from "@remix-run/multipart-parser";
import { describe, expect, it, vi } from "vitest";
import * as z from "zod/mini";

import { request } from "../../../src/runtime/fetch.ts";
import type {
  ClientOptions,
  Decoded,
  HttpCase,
  OperationDescriptor,
  RequestMedia,
  RuntimeValidator,
} from "../../../src/runtime/types.ts";

const operation: OperationDescriptor = {
  method: "GET",
  path: "/search",
  operationId: "search",
  server: "https://example.test/api/",
  parameters: [],
  security: [],
  responses: [],
};

const usingFetch =
  (handle: (message: Request) => Response | Promise<Response>) =>
  async (message: RequestInfo | URL) => {
    if (!(message instanceof Request)) {
      throw new TypeError("Expected a serialised Request");
    }

    return await handle(message);
  };

const capture = async (
  changes: Partial<OperationDescriptor>,
  input: Parameters<typeof request>[2],
  options: ClientOptions = {}
) => {
  const sent: Request[] = [];

  const fetch = usingFetch((message) => {
    sent.push(message);

    return new Response(null, { status: 204 });
  });

  await request({ ...options, fetch }, { ...operation, ...changes }, input);
  const [message] = sent;

  if (!message || sent.length !== 1) {
    throw new Error("Expected exactly one request");
  }

  return message;
};

const post = async (
  media: RequestMedia<RuntimeValidator>,
  body: Blob | URLSearchParams | string
) =>
  await capture(
    { method: "POST", body: { required: true, media: [media] } },
    { body }
  );

const download = async (
  response: Response,
  changes: Partial<OperationDescriptor> = {},
  signal?: AbortSignal
) =>
  await request<
    HttpCase<
      string | null,
      number,
      Decoded<string, unknown> | { kind: "empty" }
    >
  >(
    { fetch: usingFetch(() => response) },
    {
      ...operation,
      responses: [
        { status: "default", media: [{ type: "*/*" }] },
        { status: "4XX", media: [{ type: "text/plain" }] },
        { status: "400", media: [{ type: "application/problem+json" }] },
        { status: "200", media: [{ type: "application/pdf", binary: true }] },
      ],
      ...changes,
    },
    {},
    signal ? { signal } : undefined
  );

const whole: OperationDescriptor = {
  ...operation,
  parameters: [
    { in: "querystring", name: "expression", required: false, content: "text" },
  ],
  security: [{ key: [] }],
};

const locale = { in: "cookie", name: "locale", required: true } as const;
const japanese = { cookies: { locale: "ja" } };

describe("Fetch client", () => {
  it.each([locale, { ...locale, cookieStyle: "cookie" } as const])(
    "awaits the cookie hook before constructing a request %#",
    async (parameter) => {
      const message = await capture({ parameters: [parameter] }, japanese, {
        async applyCookies(_url, cookies, headers, line) {
          await nextTurn();
          headers.set(
            "Cookie",
            line ?? `locale=${z.string().parse(cookies["locale"])}`
          );
        },
      });

      expect(message.headers.get("cookie")).toBe("locale=ja");
      expect(message.redirect).toBe("error");
    }
  );

  it("prevents dispatch when asynchronous cookie handling fails", async () => {
    const cause = new Error("Cookie store unavailable");
    const fetch = vi.fn<typeof globalThis.fetch>();

    const applyCookies = vi
      .fn<NonNullable<ClientOptions["applyCookies"]>>()
      .mockRejectedValue(cause);

    const reply = request(
      { fetch, applyCookies },
      { ...operation, parameters: [locale] },
      japanese
    );

    await expect(reply).rejects.toBe(cause);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps repeated cookies in order when credentials replace a parameter", async () => {
    const message = await capture(
      {
        parameters: [
          { in: "query", name: "q", required: false },
          { ...locale, cookieStyle: "cookie" },
          { ...locale, name: "tag", cookieStyle: "cookie" },
        ],
        security: [{}, { session: [] }],
      },
      { cookies: { locale: ["en", "fr"], tag: ["a", '""', "b"] } },
      {
        authorize: () => ({ session: { cookies: { locale: "ja" } } }),
        applyCookies(_url, grouped, headers, line) {
          expect(grouped).toStrictEqual({
            locale: "ja",
            tag: ["a", '""', "b"],
          });
          headers.set("Cookie", line ?? "");
        },
      }
    );

    expect(message.headers.get("cookie")).toBe(
      'tag=a; tag=""; tag=b; locale=ja'
    );
  });

  it.each(['"', '"open', 'closed"', '"a;b"'])(
    "rejects a malformed literal cookie %j before calling the adapter",
    async (value) => {
      const applyCookies = vi.fn<NonNullable<ClientOptions["applyCookies"]>>();
      await expect(
        capture(
          { parameters: [{ ...locale, cookieStyle: "cookie" }] },
          { cookies: { locale: value } },
          { applyCookies }
        )
      ).rejects.toThrow(TypeError);
      expect(applyCookies).not.toHaveBeenCalled();
    }
  );

  it.each(["authorize", "applyCookies"] as const)(
    "interrupts a pending %s promise from another realm",
    async (hook) => {
      const pending = z
        .custom<Promise<never>>(isPromise)
        .parse(runInNewContext("new Promise(() => {})"));

      expect(pending).not.toBeInstanceOf(Promise);
      const controller = new AbortController();
      const fetch = vi.fn<typeof globalThis.fetch>();
      const wait = vi.fn<() => Promise<never>>().mockReturnValue(pending);
      const remove = vi.spyOn(controller.signal, "removeEventListener");

      const reply = request(
        { fetch, [hook]: wait },
        {
          ...operation,
          parameters: [locale],
          security: hook === "authorize" ? [{ key: [] }] : [],
        },
        japanese,
        { signal: controller.signal }
      );

      const cause = new Error("cancelled");
      await Promise.resolve();
      expect(wait.mock.results[0]?.value).toBe(pending);
      controller.abort(cause);
      await expect(Promise.race([reply, nextTurn()])).rejects.toBe(cause);
      expect(remove).toHaveBeenCalledOnce();
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it.each(["?", "?#", "?#fragment"])(
    "rejects an empty base query %s before authorising a whole query",
    async (suffix) => {
      const baseUrl = `https://wire.test/${suffix}`;
      const authorize = vi.fn<NonNullable<ClientOptions["authorize"]>>();
      const fetch = vi.fn<typeof globalThis.fetch>();

      await expect(
        request({ baseUrl, authorize, fetch }, whole, { query: "x" })
      ).rejects.toThrow(
        "Cannot combine a querystring parameter with a base URL query"
      );
      expect(authorize).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it.each([
    { input: { query: "" }, change: "", suffix: "?" },
    { input: {}, change: "?", suffix: "" },
  ])(
    "prevents request hooks from changing query presence for $input",
    async ({ input, change, suffix }) => {
      const seen: string[] = [];
      const fetch = vi.fn<typeof globalThis.fetch>();

      const config: ClientOptions = {
        baseUrl: "https://wire.test/#?",
        authorize({ url }) {
          seen.push(url.href);
          url.search = change;

          return { key: { headers: { "X-Auth": "ok" } } };
        },
        fetch,
      };

      await expect(request(config, whole, input)).rejects.toThrow(
        "Cannot change a querystring parameter in a request hook"
      );
      expect(seen).toStrictEqual([`https://wire.test/search${suffix}#?`]);
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it("preserves empty whole queries, ignores fragment delimiters and permits named parameters on an empty base query", async () => {
    const input = { query: "" };
    const baseUrl = "https://wire.test/#part?";

    const requestWithEmpty = await capture({ ...whole, security: [] }, input, {
      baseUrl,
    });

    const omitted = await capture({ ...whole, security: [] }, {}, { baseUrl });

    const named = await capture(
      {
        parameters: [{ in: "query", name: "q", required: true }],
      },
      { query: { q: "a" } },
      { baseUrl: "https://wire.test/?" }
    );

    expect([requestWithEmpty.url, omitted.url, named.url]).toStrictEqual([
      "https://wire.test/search?#part?",
      "https://wire.test/search#part?",
      "https://wire.test/search?q=a",
    ]);
  });

  it("keeps whole queries exclusive of the base URL and returned credentials", async () => {
    const plan: Partial<OperationDescriptor> = {
      parameters: [
        { in: "querystring", name: "json", required: false, content: "json" },
      ],
      security: [{ key: [] }],
    };

    const authorize = vi.fn<NonNullable<ClientOptions["authorize"]>>(() => ({
      key: { query: { token: "added" } },
    }));

    const fetch = vi.fn<typeof globalThis.fetch>();
    const config = { authorize, fetch };
    const input = { query: { id: 42 } };

    await expect(
      request(
        { ...config, baseUrl: "https://wire.test/?a=b" },
        { ...operation, ...plan },
        input
      )
    ).rejects.toThrow(/base URL query/u);
    expect(authorize).not.toHaveBeenCalled();
    await expect(
      request(config, { ...operation, ...plan }, input)
    ).rejects.toThrow(/query credentials/u);
    expect(authorize).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("accepts query interfaces without a string index signature", async () => {
    interface Search {
      count: number;
    }

    const query: Search = { count: 3 };

    const message = await capture(
      { parameters: [{ name: "count", in: "query", required: true }] },
      { query }
    );

    expect(new URL(message.url).searchParams.get("count")).toBe("3");
  });

  it("serialises mixed query items without reading undeclared getters", async () => {
    const query = {
      tags: ["first", { toJSON: () => ({ id: 3 }) }, [0, false]],
      get unused() {
        throw new Error("Undeclared query property was read");
      },
    };

    const message = await capture(
      { parameters: [{ name: "tags", in: "query", required: true }] },
      { query }
    );

    expect(new URL(message.url).searchParams.getAll("tags")).toStrictEqual([
      "first",
      '{"id":3}',
      "[0,false]",
    ]);
  });

  it("reads the declared property through a proxy and preserves empty header items", async () => {
    const values = ["first", "", "third"];

    const headers = new Proxy({ "X-List": ["raw"] }, { get: () => values });

    const message = await capture(
      { parameters: [{ name: "X-List", in: "header", required: true }] },
      { headers }
    );

    expect(message.headers.get("X-List")).toBe("first,,third");
  });

  it("preserves internal header whitespace and rejects values Fetch would trim", async () => {
    const name = "X-Label";
    const parameters = [{ name, in: "header", required: true }] as const;

    const send = async (value: string) =>
      await capture({ parameters }, { headers: { [name]: value } });

    const message = await send("a b\tc");
    expect(message.headers.get(name)).toBe("a b\tc");

    for (const value of [" a", "a ", "\ta", "a\t"]) {
      await expect(send(value)).rejects.toThrow(TypeError);
    }
  });

  it("encodes only declared path values and preserves the server prefix", async () => {
    const message = await capture(
      {
        path: `/truck/{truck.id}/\${unknown}/{truck.id}.json`,
        parameters: [{ in: "path", name: "truck.id", required: true }],
      },
      { path: { "truck.id": "a/b ?#%=!()" } }
    );

    expect(message.method).toBe("GET");
    expect(message.url).toBe(
      "https://example.test/api/truck/a%2Fb%20%3F%23%25%3D%21%28%29/$%7Bunknown%7D/a%2Fb%20%3F%23%25%3D%21%28%29.json"
    );
    await expect(capture({ server: "/v1" }, {})).rejects.toThrow(/baseUrl/u);

    const overridden = await capture(
      { server: "/v1" },
      {},
      { baseUrl: "https://override.test" }
    );

    expect(overridden.url).toBe("https://override.test/search");
  });

  it.each([
    ["/files/{name}", "."],
    ["/files/{name}", ".."],
    ["/files/.{name}/info", "."],
    ["/files/%2e{name}/info", "."],
  ])("rejects dot segments in %s for %s before Fetch", async (path, name) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response(null, { status: 204 }));

    const descriptor: OperationDescriptor = {
      ...operation,
      path,
      parameters: [{ name: "name", in: "path", required: true }],
    };

    await expect(
      request({ fetch }, descriptor, { path: { name } })
    ).rejects.toThrow(TypeError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("preserves dots inside a path segment and encodes literal percent signs once", async () => {
    const message = await capture(
      {
        path: "/files/{name}.txt/{escaped}",
        parameters: [
          { name: "name", in: "path", required: true },
          { name: "escaped", in: "path", required: true },
        ],
      },
      { path: { name: "..", escaped: "%2E" } }
    );

    expect(message.url).toBe("https://example.test/api/files/...txt/%252E");
  });

  it("query and form values omit undefined and empty arrays while preserving false, zero and empty strings", async () => {
    const fields = {
      first: [],
      count: 0,
      enabled: false,
      search: "",
      tags: ["a b", "x&y"],
      last: [],
      omitted: new Map<string, string>().get("value"),
    };

    const encoded = "count=0&enabled=false&search=&tags=a%20b&tags=x%26y";

    const parameters = Object.keys(fields).map((name) => ({
      name,
      in: "query" as const,
      required: false,
    }));

    const message = await capture(
      {
        parameters,
        method: "POST",
        body: {
          required: true,
          media: [{ type: "application/x-www-form-urlencoded" }],
        },
      },
      { query: fields, body: fields }
    );

    expect(message.url).toBe(`https://example.test/api/search?${encoded}`);
    await expect(message.text()).resolves.toBe(
      "count=0&enabled=false&search=&tags=a+b&tags=x%26y"
    );
    const empty = await capture({ parameters }, { query: { tags: [] } });
    expect(empty.url).toBe("https://example.test/api/search");
  });

  it("rejects lone surrogates in form names and values before authorisation", async () => {
    const authorize = vi.fn<NonNullable<ClientOptions["authorize"]>>();
    const media = [{ type: "application/x-www-form-urlencoded" }];

    const descriptor = {
      method: "POST",
      security: [{ key: [] }],
      body: { required: true, media },
    };

    for (const body of [{ "a\uD800": "b" }, { a: ["b", "\uDC00"] }]) {
      await expect(
        capture(descriptor, { body }, { authorize })
      ).rejects.toThrow(URIError);
    }

    expect(authorize).not.toHaveBeenCalled();
  });

  const emptyCollections = [
    [],
    {},
    { id: new Map<string, string>().get("id") },
  ];

  it.each(["simple", "matrix", "label"])(
    "rejects empty collections before adding %s path delimiters",
    async (style) => {
      const descriptor: Partial<OperationDescriptor> = {
        path: "/{ids}/items",
        parameters: [{ in: "path", name: "ids", required: true, style }],
      };

      for (const ids of emptyCollections) {
        await expect(capture(descriptor, { path: { ids } })).rejects.toThrow(
          TypeError
        );
      }
    }
  );

  it("omits empty header collections and preserves empty strings", async () => {
    const parameter = {
      in: "header" as const,
      name: "X-Filter",
      required: true,
    };

    for (const value of emptyCollections) {
      const headers = { "X-Filter": value };
      await expect(
        capture({ parameters: [parameter] }, { headers })
      ).rejects.toThrow(TypeError);

      const message = await capture(
        { parameters: [{ ...parameter, required: false }] },
        { headers }
      );

      expect(message.headers.has("X-Filter")).toBeFalsy();
    }

    const message = await capture(
      { parameters: [parameter] },
      { headers: { "X-Filter": [""] } }
    );

    expect(message.headers.get("X-Filter")).toBe("");
  });

  it("honours matrix, label, simple, form, deep object, reserved and delimited parameters", async () => {
    const message = await capture(
      {
        path: "/pets{ids}/{label}",
        parameters: [
          {
            in: "path",
            name: "ids",
            required: true,
            style: "matrix",
            explode: true,
          },
          {
            in: "path",
            name: "label",
            required: true,
            style: "label",
            explode: true,
          },
          { in: "header", name: "X-Filter", required: true, explode: true },
          { in: "query", name: "colour", required: true, explode: false },
          { in: "query", name: "filter", required: true, style: "deepObject" },
          { in: "query", name: "tags", required: true, style: "pipeDelimited" },
          {
            in: "query",
            name: "size",
            required: true,
            style: "spaceDelimited",
          },
          { in: "query", name: "tuple", required: true, style: "tabDelimited" },
          { in: "query", name: "link", required: true, allowReserved: true },
        ],
      },
      {
        path: { ids: [1, "a/b"], label: { name: "x,y", count: 0 } },
        headers: { "X-Filter": { low: 1, high: 3 } },
        query: {
          colour: { red: 0, blue: 1 },
          filter: { active: true },
          tags: [1, 2],
          size: [3, 4],
          tuple: [5, 6],
          link: "https://a.test/1",
        },
      }
    );

    expect(message.url).toBe(
      "https://example.test/api/pets;ids=1;ids=a%2Fb/.name=x%2Cy.count=0?colour=red,0,blue,1&filter%5Bactive%5D=true&tags=1%7C2&size=3%204&tuple=5%096&link=https://a.test/1"
    );
    expect(message.headers.get("X-Filter")).toBe("low=1,high=3");
  });

  it("keeps query delimiters inside allowReserved values", async () => {
    const url = "https://a.test/a/b?first=A+B&second=C=D#part";

    const message = await capture(
      {
        parameters: [
          { in: "query", name: "url", required: true, allowReserved: true },
        ],
      },
      { query: { url } }
    );

    const sent = new URL(message.url);
    expect([...sent.searchParams]).toStrictEqual([["url", url]]);
    expect(sent.search).toBe(
      "?url=https://a.test/a/b?first%3DA%2BB%26second%3DC%3DD%23part"
    );
  });

  it("requires declared inputs without consulting inherited object properties", async () => {
    const descriptor = {
      ...operation,
      parameters: [{ in: "query" as const, name: "toString", required: true }],
    };

    await expect(capture(descriptor, { query: {} })).rejects.toThrow(
      /toString/u
    );
    const message = await capture(descriptor, { query: { toString: false } });
    expect(message.url).toMatch(/\?toString=false$/u);
  });

  it("distinguishes an absent body from JSON null", async () => {
    const method = "POST";

    const descriptor = {
      method,
      body: { required: false, media: [{ type: "application/json" }] },
    };

    const empty = await capture(descriptor, {});
    const present = await capture(descriptor, { body: null });
    expect(empty.headers.has("content-type")).toBeFalsy();
    await expect(present.text()).resolves.toBe("null");
  });

  const representations = {
    method: "POST",
    body: {
      required: true,
      media: [
        { type: "application/problem+json", validator: z.string() },
        { type: "text/plain", validator: z.literal("x") },
        { type: "application/octet-stream" },
      ],
    },
  };

  it("rejects invalid inputs before authorisation or Fetch with the validation cause", async () => {
    const authorize = vi.fn<NonNullable<ClientOptions["authorize"]>>(
      () => ({})
    );

    const fetch = vi.fn<typeof globalThis.fetch>(
      usingFetch(() => new Response())
    );

    const descriptor: OperationDescriptor = {
      ...operation,
      ...representations,
      security: [{ key: [] }],
      parameters: [
        { in: "query", name: "count", required: false, validator: z.number() },
      ],
    };

    await expect(
      request({ authorize, fetch }, descriptor, { query: { count: "1" } })
    ).rejects.toMatchObject({
      name: "TypeError",
      message: "Invalid query parameter count",
      cause: { issues: [{ code: "invalid_type" }] },
    });
    await expect(
      request({ authorize, fetch }, descriptor, {
        contentType: "text/plain",
        body: "wrong",
      })
    ).rejects.toMatchObject({
      name: "TypeError",
      message: "Invalid request body",
      cause: { issues: [{ code: "invalid_value" }] },
    });
    expect(authorize).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["body", "query"])(
    "checks both the supplied and serialised JSON %s before authorisation",
    async (location) => {
      const validator = z.object({ id: z.number() });

      const descriptor: OperationDescriptor = {
        ...operation,
        method: "POST",
        security: [{ key: [] }],
        parameters: [
          {
            in: "query",
            name: "filter",
            required: false,
            encoding: "json",
            validator,
          },
        ],
        body: {
          required: false,
          media: [{ type: "application/json", validator }],
        },
      };

      const input = (value: Parameters<typeof request>[2]["body"]) =>
        location === "body" ? { body: value } : { query: { filter: value } };

      const authorize = vi.fn<NonNullable<ClientOptions["authorize"]>>(() => ({
        key: { headers: { token: "ok" } },
      }));

      const fetch = vi.fn<typeof globalThis.fetch>(
        usingFetch(() => new Response())
      );

      let reads = 0;

      for (const value of [
        { id: 1, toJSON: () => ({}) },
        { id: 1, toJSON: vi.fn<() => void>() },
        { id: "bad", toJSON: () => ({ id: 1 }) },
        {
          get id() {
            reads += 1;

            return reads === 1 ? 1 : "bad";
          },
        },
      ]) {
        await expect(
          request({ authorize, fetch }, descriptor, input(value))
        ).rejects.toThrow(TypeError);
      }

      expect(authorize).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();

      const toJSON = vi.fn<() => { id: number; extra: bigint }>(() => ({
        id: 2,
        extra: 9_223_372_036_854_775_807n,
      }));

      const message = await capture(descriptor, input({ id: 1, toJSON }), {
        authorize,
      });

      const sent =
        location === "body"
          ? await message.text()
          : new URL(message.url).searchParams.get("filter");

      expect(sent).toBe('{"id":2,"extra":9223372036854775807}');
      expect(toJSON).toHaveBeenCalledOnce();
    }
  );

  it("keeps additional object properties on the wire after validation", async () => {
    const validator = z.object({ id: z.number() });
    const value = { id: 1, extra: true };

    const message = await capture(
      {
        method: "POST",
        parameters: [
          { in: "query", name: "filter", required: true, validator },
        ],
        body: {
          required: true,
          media: [{ type: "application/json", validator }],
        },
        security: [{ key: [] }],
      },
      { query: { filter: value }, body: value },
      {
        authorize: () => ({
          key: { headers: { "Content-Type": "text/plain" } },
        }),
      }
    );

    expect(message.headers.get("content-type")).toBe("application/json");
    expect(message.url).toContain("?id=1&extra=true");
    await expect(message.json()).resolves.toStrictEqual(value);
  });

  it("sends validated fields in order and leaves the boundary to Fetch", async () => {
    const validator = z.object({
      files: z.array(z.instanceof(Blob)),
      name: z.string(),
      tags: z.array(z.string()),
    });

    const media = [
      {
        type: "multipart/form-data",
        validator,
        form: {
          fields: {
            files: { kind: "binary", repeated: true },
            name: { kind: "string" },
            tags: { kind: "string", repeated: true },
          },
        },
      },
    ] satisfies NonNullable<OperationDescriptor["body"]>["media"];

    const descriptor = { method: "POST", body: { required: true, media } };
    const files = [new File(["one"], "a.txt"), new File(["two"], "b.txt")];
    const body = { files, name: "", tags: ["a", "b"] };

    const message = await capture(descriptor, { body });
    expect(message.headers.get("content-type")).toMatch(
      /^multipart\/form-data; boundary=/u
    );
    const form = await message.formData();
    expect([...form]).toMatchObject([
      ["files", { name: "a.txt" }],
      ["files", { name: "b.txt" }],
      ["name", ""],
      ["tags", "a"],
      ["tags", "b"],
    ]);

    await expect(capture(descriptor, { body: form })).rejects.toThrow(
      /Invalid request body/u
    );
    await expect(
      capture(descriptor, { body: { ...body, files: ["x"] } })
    ).rejects.toThrow(/Invalid request body/u);
  });

  it("keeps multipart parameters when Fetch replaces a stale boundary", async () => {
    const type = "multipart/form-data; version=2";
    const form = { fields: { name: { kind: "string" } } } as const;

    const message = await capture(
      {
        method: "POST",
        body: { required: true, media: [{ type, form }] },
        security: [{ upload: [] }],
      },
      { body: { name: "Ada" } },
      {
        authorize: () => ({
          upload: {
            headers: { "Content-Type": "multipart/form-data; boundary=old" },
          },
        }),
      }
    );

    expect(message.headers.get("content-type")).toMatch(
      /^multipart\/form-data; boundary=[^;]+; version=2$/u
    );
    const fields = await message.formData();
    expect(fields.get("name")).toBe("Ada");
  });

  it("keeps literal field names and rejects files embedded in JSON", async () => {
    const descriptor: Partial<OperationDescriptor> = {
      method: "POST",
      body: {
        required: true,
        media: [
          {
            type: "multipart/form-data",
            form: {
              fields: {
                item: { kind: "json" },
                "item[file]": { kind: "string" },
              },
            },
          },
        ],
      },
    };

    const message = await capture(descriptor, {
      body: { item: { name: "x" }, "item[file]": "literal" },
    });

    const form = await message.formData();
    expect([...form.keys()]).toStrictEqual(["item", "item[file]"]);
    expect(form.get("item[file]")).toBe("literal");
    await expect(
      capture(descriptor, { body: { item: { file: new Blob() } } })
    ).rejects.toThrow(/Blob as JSON/u);
  });

  it("avoids inventing a representation for null or empty repeated fields (#485)", async () => {
    const descriptor: Partial<OperationDescriptor> = {
      method: "POST",
      body: {
        required: true,
        media: [
          {
            type: "multipart/form-data",
            form: {
              fields: {
                title: { kind: "string" },
                tags: { kind: "string", repeated: true },
                meta: { kind: "json" },
              },
            },
          },
        ],
      },
    };

    await expect(
      capture(descriptor, { body: { title: null } })
    ).rejects.toThrow(/title/u);
    await expect(capture(descriptor, { body: { tags: [] } })).rejects.toThrow(
      /tags/u
    );

    const sent = await capture(descriptor, {
      body: { title: new Map<string, string>().get("title"), meta: null },
    });

    const form = await sent.formData();
    expect([...form.keys()]).toStrictEqual(["meta"]);
    await expect(new Response(form.get("meta")).json()).resolves.toBeNull();
  });

  it("keeps single file arrays in a union without retrying validation", async () => {
    const files = z.array(z.instanceof(Blob));

    const validator = z.xor([
      z.object({ files }),
      z.object({ ref: z.string() }),
    ]);

    const validate = vi.spyOn(validator, "safeParse");

    const media = [
      {
        type: "multipart/form-data",
        validator,
        form: {
          parse: parseMultipartStream,
          fields: {
            files: { kind: "binary", repeated: true },
            ref: { kind: "string" },
          },
        },
      },
    ] satisfies OperationDescriptor["responses"][number]["media"];

    const form = new FormData();
    form.set("files", new Blob(["image"]), "file.png");

    const result = await download(new Response(form), {
      responses: [{ status: "200", media }],
    });

    expect(result.body).toMatchObject({
      kind: "decoded",
      data: { files: [{ name: "file.png" }] },
    });
    expect(validate).toHaveBeenCalledOnce();
  });

  it("retains UTF-8 field names and filenames from Fetch", async () => {
    const body = new FormData();
    body.set("画像", new File(["bytes"], "日本語💯.txt"));
    const type = "multipart/form-data";

    const form = {
      parse: parseMultipartStream,
      fields: { 画像: { kind: "binary" } },
    } as const;

    const reply = await download(new Response(body), {
      responses: [{ status: "200", media: [{ type, form }] }],
    });

    expect(reply.body).toMatchObject({
      kind: "decoded",
      data: { 画像: { name: "日本語💯.txt" } },
    });
  });

  it.each([
    ["filename=Raw%2FFile.bin", "Raw%2FFile.bin"],
    ['filename="folder/画像;v1.png"', "画像;v1.png"],
    [String.raw`filename="folder\\a\"b.txt"`, 'a"b.txt'],
    ["filename=given.bin; filename*=UTF-8''other.bin", "given.bin"],
    ["filename*=UTF-8''other.bin", undefined],
  ])("reads a form-data filename from %s", async (parameter, expected) => {
    const type = "multipart/form-data";

    const form = {
      parse: parseMultipartStream,
      fields: { file: { kind: "binary" } },
    } as const;

    const reply = await download(
      new Response(
        `--b\r\nContent-Disposition: form-data; name=file; ${parameter}\r\n\r\nbytes\r\n--b--\r\n`,
        { headers: { "Content-Type": `${type}; boundary=b;` } }
      ),
      { responses: [{ status: "200", media: [{ type, form }] }] }
    );

    if (reply.body.kind !== "decoded") {
      throw new Error("Expected a decoded binary part");
    }

    const { file } = z
      .object({ file: z.instanceof(Blob) })
      .parse(reply.body.data);

    expect(file instanceof File ? file.name : undefined).toBe(expected);
    await expect(file.text()).resolves.toBe("bytes");
  });

  it.each([
    "duplicate",
    "array",
    "boolean",
    "truncated",
    "missing name",
    "wrong disposition",
    "json",
    "transfer",
  ])(
    "rejects a malformed multipart response (%s) and keeps the HTTP status",
    async (fault) => {
      const media = [
        {
          type: "multipart/form-data",
          validator: z.object({ field: z.boolean() }),
          form: {
            parse: parseMultipartStream,
            fields: { field: { kind: "boolean" } },
          },
        },
      ] satisfies OperationDescriptor["responses"][number]["media"];

      const name = fault === "missing name" ? "" : '; name="field"';
      const type = fault === "json" ? "application/json" : "text/plain";

      const transfer =
        fault === "transfer" ? "Content-Transfer-Encoding: base64\r\n" : "";

      const values = new Map([
        ["array", "[true]"],
        ["boolean", "yes"],
        ["json", "{"],
      ]);

      const disposition =
        fault === "wrong disposition" ? "attachment" : "form-data";

      const part = `--b\r\nContent-Disposition: ${disposition}${name}\r\nContent-Type: ${type}\r\n${transfer}\r\n${values.get(fault) ?? "true"}\r\n`;

      const body =
        part +
        (fault === "duplicate" ? part : "") +
        (fault === "truncated" ? "" : "--b--\r\n");

      const response = new Response(body, {
        status: 422,
        headers: {
          "content-type": "multipart/form-data; boundary=b",
          "x-test": "test",
        },
      });

      const result = await download(response, {
        responses: [{ status: "422", media }],
      });

      expect(result).toMatchObject({
        status: 422,
        match: "422",
        body: { kind: "invalid" },
      });
      expect(result.headers.get("x-test")).toBe("test");
    }
  );

  it("requires a body and an explicit choice of representation", async () => {
    await expect(capture(representations, {})).rejects.toThrow(/body/u);
    await expect(capture(representations, { body: "x" })).rejects.toThrow(
      /contentType/u
    );
  });

  it.each([
    { contentType: "application/problem+json", body: "x", encoded: '"x"' },
    { contentType: "text/plain", body: "x", encoded: "x" },
    {
      contentType: "application/octet-stream",
      body: new Blob(["bytes"]),
      encoded: "bytes",
    },
  ])(
    "encodes $contentType request bodies",
    async ({ contentType, body, encoded }) => {
      const message = await capture(representations, { contentType, body });
      expect(message.headers.get("content-type")).toBe(contentType);
      await expect(message.text()).resolves.toBe(encoded);
    }
  );

  it("infers a Blob's JSON type only for an untyped media range", async () => {
    const type = "application/json";
    const raw = '{"id":9007199254740993}';
    const body = new Blob([raw], { type });
    const message = await post({ type: "application/*" }, body);

    expect(message.headers.get("content-type")).toBe(type);
    await expect(message.text()).resolves.toBe(raw);
    await expect(post({ type }, body)).rejects.toThrow(/Invalid request body/u);
  });

  it("requires caller-supplied bytes for non-UTF-8 text", async () => {
    const type = "text/plain; charset=iso-8859-1";
    const bytes = Uint8Array.of(0xe9);
    const message = await post({ type }, new Blob([bytes]));

    expect(message.headers.get("content-type")).toBe(type);
    expect(new Uint8Array(await message.arrayBuffer())).toStrictEqual(bytes);
    await expect(post({ type }, "é")).rejects.toThrow(
      /Unsupported request charset/u
    );
  });

  it("preserves raw URLSearchParams only for a form without field encodings", async () => {
    const type = "application/x-www-form-urlencoded";

    const body = new URLSearchParams([
      ["tag", "a b"],
      ["tag", "x+y"],
    ]);

    const message = await post({ type }, body);

    await expect(message.text()).resolves.toBe("tag=a+b&tag=x%2By");
    await expect(post({ type, urlEncoded: {} }, body)).rejects.toThrow(
      /Invalid request body/u
    );
    await expect(post({ type: "application/json" }, body)).rejects.toThrow(
      /Invalid request body/u
    );
  });

  it("sends all schemes of one complete alternative and applies cookies once", async () => {
    const security = [
      { other: [], missing: [] },
      { bearer: ["read"], api: [] },
    ];

    const message = await capture(
      {
        security,
        parameters: [
          { in: "cookie", name: "locale", required: true },
          { in: "cookie", name: "id", required: true },
          { in: "query", name: "q", required: true },
        ],
      },
      { cookies: { locale: "ja", id: ["a", "b"] }, query: { q: "a b" } },
      {
        authorize(context) {
          expect(context).toMatchObject({
            operationId: "search",
            method: "GET",
            security,
          });
          expect(context.url.href).toBe(
            "https://example.test/api/search?q=a%20b"
          );

          return {
            other: { headers: { "X-Other": "unused" } },
            bearer: { headers: { Authorization: "Bearer value" } },
            api: { query: { token: "a&b" }, cookies: { id: "cookie" } },
          };
        },
        applyCookies(url, cookies, headers) {
          expect(url.search).toBe("?q=a%20b&token=a%26b");
          expect(cookies).toStrictEqual({ locale: "ja", id: "cookie" });
          headers.set(
            "Cookie",
            Object.entries(cookies)
              .map(([k, v]) => `${k}=${z.string().parse(v)}`)
              .join("; ")
          );
        },
      }
    );

    expect(message.headers.get("authorization")).toBe("Bearer value");
    expect(message.headers.get("cookie")).toBe("locale=ja; id=cookie");
    expect(message.headers.has("x-other")).toBeFalsy();
  });

  it("rejects missing credentials, authorization errors and cookies without an adapter before Fetch", async () => {
    const secured = { ...operation, security: [{ api: [], bearer: [] }] };

    const fetch = usingFetch(() => {
      throw new Error("unexpected fetch");
    });

    await expect(request({ fetch }, secured, {})).rejects.toThrow(
      /credentials/u
    );
    await expect(
      request(
        {
          fetch,
          authorize: () => ({ api: { headers: { key: "one" } }, bearer: {} }),
        },
        secured,
        {}
      )
    ).rejects.toThrow(/credentials/u);
    await expect(
      request(
        {
          fetch,
          authorize: () => {
            throw new Error("unavailable");
          },
        },
        secured,
        {}
      )
    ).rejects.toThrow(/unavailable/u);
    await expect(
      request(
        { fetch },
        {
          ...operation,
          parameters: [{ in: "cookie", name: "id", required: true }],
        },
        { cookies: { id: 1 } }
      )
    ).rejects.toThrow(/applyCookies/u);
  });

  it.each([
    { headers: { "X-Key": "value" } },
    { query: { key: "value" } },
    { cookies: { key: "value" } },
  ])("disables redirects for selected credentials %j", async (credentials) => {
    const message = await capture(
      { security: [{}, { api: [] }] },
      {},
      {
        authorize: () => ({ api: credentials }),
        applyCookies: vi.fn<NonNullable<ClientOptions["applyCookies"]>>(),
      }
    );

    expect(message.redirect).toBe("error");
  });

  it("rejects nonempty credentials for an unavailable scheme on an optional operation", async () => {
    const descriptor: OperationDescriptor = {
      ...operation,
      server: "http://example.test",
      security: [{ Auth: [] }, {}],
      securitySchemes: {
        Auth: {
          type: "oauth2",
          deprecated: false,
          flows: { clientCredentials: { tokenUrl: "token", scopes: {} } },
        },
      },
    };

    const fetch = vi.fn<typeof globalThis.fetch>();

    const authorize = vi.fn<NonNullable<ClientOptions["authorize"]>>(() => ({
      Auth: { headers: { Authorization: "one" } },
    }));

    await expect(request({ fetch, authorize }, descriptor, {})).rejects.toThrow(
      /HTTPS/u
    );
    expect(authorize).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();

    const anonymous = await capture(
      descriptor,
      {},
      {
        authorize: () => ({ Auth: {} }),
      }
    );

    expect(anonymous.redirect).toBe("follow");
  });

  it("allows anonymous alternatives and leaves operations without security alone", async () => {
    const message = await capture({ security: [{ api: [] }, {}] }, {});
    expect(message.headers.has("authorization")).toBeFalsy();
    expect(message.redirect).toBe("follow");

    for (const security of [[], [{}]]) {
      const open = await capture(
        { security },
        {},
        {
          authorize: () => {
            throw new Error("unexpected authorization");
          },
        }
      );

      expect(open.url).toBe(message.url);
      expect(open.redirect).toBe("follow");
    }
  });

  it("propagates transport errors and aborts before, during and after sending", async () => {
    const controller = new AbortController();
    const { signal } = controller;

    const fetch = usingFetch(() => {
      throw new Error("offline");
    });

    await expect(request({ fetch }, operation, {})).rejects.toThrow(/offline/u);

    const stop = usingFetch((message) => {
      controller.abort(new Error("stopped"));
      expect(message.signal.aborted).toBeTruthy();

      return new Response(null, { status: 204 });
    });

    await expect(
      request({ fetch: stop }, operation, {}, { signal })
    ).rejects.toThrow(/stopped/u);

    const authorize = vi.fn<NonNullable<ClientOptions["authorize"]>>(
      () => ({})
    );

    await expect(
      request({ fetch, authorize }, whole, {}, { signal })
    ).rejects.toThrow(/stopped/u);
    expect(authorize).not.toHaveBeenCalled();
  });

  it("rejects an abort while waiting for asynchronous credentials", async () => {
    const controller = new AbortController();

    const reply = request(
      {
        authorize: async () => {
          await nextTurn();
          throw new Error("late credential failure");
        },
      },
      { ...operation, security: [{ api: [] }] },
      {},
      { signal: controller.signal }
    );

    controller.abort(new Error("stop waiting"));
    await expect(reply).rejects.toThrow(/stop waiting/u);
  });

  it("interrupts a pending custom fetch and discards its late response", async () => {
    const transport = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<undefined>();
    const controller = new AbortController();
    const cause = new Error("stop waiting for headers");
    const cancel = vi.fn<() => void>();
    const stream = new ReadableStream<Uint8Array>({ cancel });

    const fetch = usingFetch(async () => {
      started.resolve(undefined);

      return await transport.promise;
    });

    const pending = request(
      { fetch },
      operation,
      {},
      { signal: controller.signal }
    );

    await started.promise;
    controller.abort(cause);

    try {
      await expect(Promise.race([pending, nextTurn()])).rejects.toBe(cause);
    } finally {
      transport.resolve(new Response(stream));
    }

    await nextTurn();
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBeFalsy();
  });

  it.each([
    ["application/json", { type: "application/json" }],
    ["application/pdf", { type: "application/pdf", binary: true }],
    ["text/plain", { type: "text/plain" }],
    ["text/csv", { type: "text/plain" }],
    [
      "application/x-www-form-urlencoded",
      { type: "application/x-www-form-urlencoded", urlEncoded: { fields: {} } },
    ],
    [
      "multipart/form-data; boundary=b",
      {
        type: "multipart/form-data",
        form: { parse: parseMultipartStream, fields: {} },
      },
    ],
    ["multipart/form-data; boundary=b", { type: "multipart/form-data" }],
  ] as const)(
    "aborts a pending buffered %s body and unlocks its stream (%#)",
    async (type, media) => {
      const started = Promise.withResolvers<undefined>();
      const controller = new AbortController();
      const cause = new Error("stop reading");

      const cancel = vi.fn<() => void>(() => {
        throw new Error("cleanup failed");
      });

      const stream = new ReadableStream<Uint8Array>(
        {
          pull() {
            started.resolve(undefined);
          },
          cancel,
        },
        { highWaterMark: 0 }
      );

      const response = new Response(stream, {
        headers: { "content-type": type },
      });

      const responses = [{ status: "200", media: [media] }];

      const pending = request(
        { fetch: usingFetch(() => response) },
        { ...operation, responses },
        {},
        { signal: controller.signal }
      );

      await started.promise;
      controller.abort(cause);
      await expect(Promise.race([pending, nextTurn()])).rejects.toBe(cause);
      expect(cancel).toHaveBeenCalledOnce();
      expect(stream.locked).toBeFalsy();
    }
  );

  it("does not turn an already consumed response into an empty download when a signal is present", async () => {
    const response = new Response("file bytes", {
      headers: { "content-type": "application/pdf" },
    });

    const reader = response.body?.getReader();
    await reader?.read();
    reader?.releaseLock();
    expect(response.bodyUsed).toBeTruthy();
    const { signal } = new AbortController();

    await expect(download(response, {}, signal)).rejects.toThrow(TypeError);
  });

  it.each(["application/*", "*/*"])(
    "distinguishes text and binary subtypes within %s",
    async (type) => {
      const media = [
        { type, validator: z.string(), binaryValidator: z.instanceof(Blob) },
      ];

      const bytes = Uint8Array.of(0xe9);

      const receive = async (contentType: string) => {
        const response = new Response(bytes, {
          headers: { "Content-Type": `${contentType}; charset=iso-8859-1` },
        });

        const { body } = await download(response, {
          responses: [{ status: "200", media }],
        });

        return body;
      };

      for (const text of ["application/sdp", "Application/Vnd.Example+XML"]) {
        await expect(receive(text)).resolves.toStrictEqual({
          kind: "decoded",
          contentType: type,
          data: "é",
        });
      }

      const binary = await receive("application/vnd.example+zip");

      if (binary.kind !== "decoded" || !(binary.data instanceof Blob)) {
        throw new Error("Expected a binary response");
      }

      expect(binary.contentType).toBe(type);
      await expect(binary.data.arrayBuffer()).resolves.toStrictEqual(
        bytes.buffer
      );
    }
  );

  it("returns binary responses as blobs", async () => {
    const reply = await download(
      new Response("file bytes", {
        headers: { "Content-Type": "application/pdf" },
      })
    );

    expect(reply).toMatchObject({
      match: "200",
      status: 200,
      ok: true,
      body: { kind: "decoded", contentType: "application/pdf" },
    });

    if (reply.body.kind !== "decoded" || !(reply.body.data instanceof Blob)) {
      throw new Error("Expected PDF blob");
    }

    await expect(reply.body.data.text()).resolves.toBe("file bytes");
  });

  it.each([
    ["typed", false],
    ["schema-free", false],
    ["typed", true],
    ["schema-free", true],
  ] as const)(
    "propagates the original read failure for a %s multipart response (signal: %s)",
    async (mode, withSignal) => {
      const cause = new TypeError("Connection lost");

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("--b\r\n"));
        },
        pull(controller) {
          controller.error(cause);
        },
      });

      const response = new Response(stream, {
        headers: { "content-type": "multipart/form-data; boundary=b" },
      });

      const type = "multipart/form-data";
      const form = { parse: parseMultipartStream, fields: {} };
      const media = mode === "typed" ? [{ type, form }] : [{ type }];
      const signal = withSignal ? new AbortController().signal : undefined;

      await expect(
        download(response, { responses: [{ status: "200", media }] }, signal)
      ).rejects.toBe(cause);
      expect(stream.locked).toBeFalsy();
    }
  );

  it("cancels the stream before reading beyond an invalid typed part", async () => {
    const cancel = vi.fn<() => void>(() => {
      throw new Error("Cleanup failed");
    });

    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              '--b\r\nContent-Disposition: form-data; name="field"\r\n\r\nbad\r\n--b\r\n'
            )
          );
        },
        pull(controller) {
          controller.error(new Error("Read past the invalid part"));
        },
        cancel,
      },
      { highWaterMark: 0 }
    );

    const response = new Response(stream, {
      headers: { "content-type": "multipart/form-data; boundary=b" },
    });

    const result = await download(response, {
      responses: [
        {
          status: "200",
          media: [
            {
              type: "multipart/form-data",
              form: {
                parse: parseMultipartStream,
                fields: { field: { kind: "number" } },
              },
            },
          ],
        },
      ],
    });

    expect(result.body.kind).toBe("invalid");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("returns schema-free multipart as FormData and keeps metadata if decoding fails", async () => {
    const form = new FormData();
    form.append("text", "A");
    form.append("text", "B");

    const responses = [
      { status: "200", media: [{ type: "multipart/form-data" }] },
    ];

    const reply = await download(new Response(form), { responses });

    if (
      reply.body.kind !== "decoded" ||
      !(reply.body.data instanceof FormData)
    ) {
      throw new Error("Expected FormData");
    }

    expect(reply.body.data.getAll("text")).toStrictEqual(["A", "B"]);

    const missingBoundary = new Response("invalid", {
      headers: { "Content-Type": "multipart/form-data" },
    });

    await expect(
      download(missingBoundary, { responses })
    ).resolves.toMatchObject({
      status: 200,
      match: "200",
      body: { kind: "invalid" },
    });
  });

  it("selects exact status before a range or default and preserves error details", async () => {
    const problem = { title: "Invalid report", status: 400 };
    const contentType = "Application/Problem+JSON; charset=utf-8";

    const error = await download(
      Response.json(problem, {
        status: 400,
        headers: { "Content-Type": contentType },
      })
    );

    expect(error).toMatchObject({
      match: "400",
      status: 400,
      ok: false,
      body: {
        kind: "decoded",
        contentType: "application/problem+json",
        data: problem,
      },
    });
    expect(error.headers.get("content-type")).toBe(contentType);
    await expect(
      download(
        new Response("missing", {
          status: 404,
          headers: { "content-type": "text/plain" },
        })
      )
    ).resolves.toMatchObject({
      match: "4XX",
      status: 404,
      ok: false,
      body: { kind: "decoded", data: "missing" },
    });
    await expect(
      download(
        new Response("created", {
          status: 201,
          headers: { "content-type": "text/plain" },
        })
      )
    ).resolves.toMatchObject({
      match: "default",
      status: 201,
      ok: true,
      body: { kind: "decoded", contentType: "*/*", data: "created" },
    });
    await expect(
      download(new Response("bad gateway", { status: 502 }), {
        responses: [],
      })
    ).resolves.toMatchObject({
      match: null,
      status: 502,
      ok: false,
      body: { kind: "untyped" },
    });
  });

  it.each(["2xx", "DEFAULT"])(
    "ignores incorrectly cased response key %s",
    async (status) => {
      const responses = [{ status, media: [] }];
      await expect(
        download(new Response("data"), { responses })
      ).resolves.toMatchObject({ match: null, body: { kind: "untyped" } });
    }
  );

  it("matches exact media before subtype and full wildcards, keeping the declared key", async () => {
    const responses = [
      {
        status: "200",
        media: [
          { type: "*/*" },
          { type: "application/*" },
          { type: "application/json", validator: z.object({}) },
        ],
      },
    ];

    const json = await download(Response.json({ a: true }), { responses });
    expect(json).toMatchObject({
      body: {
        kind: "decoded",
        contentType: "application/json",
        data: { a: true },
      },
    });

    const vendor = await download(
      new Response("null", {
        headers: { "Content-Type": "application/vnd.api+json" },
      }),
      { responses }
    );

    expect(vendor).toMatchObject({
      body: { kind: "decoded", contentType: "application/*", data: null },
    });
    const missing = new Response("payload");
    missing.headers.delete("content-type");
    await expect(download(missing, { responses })).resolves.toMatchObject({
      body: { kind: "untyped" },
    });
    await expect(download(Response.json({ a: 1 }))).resolves.toMatchObject({
      match: "200",
      body: { kind: "untyped" },
    });
  });

  const json = "application/json";
  const utf8 = "application/json;charset=UTF-8";
  const version = "application/json;v=2";
  const versionUtf8 = "application/json;v=2;charset=UTF-8";
  const problem = 'application/problem+json;v=2; charset="utf-8"';

  it.each([
    [json, [utf8], 200, utf8],
    ["application/problem+json;v=2", [problem], 422, problem],
    ["application/json;v=1", [versionUtf8], 200, null],
    [json, ["application/json;charset=latin1"], 200, null],
    ["application/json;charset=latin1", [utf8], 200, null],
    ["text/plain", ["text/plain;charset=UTF-8"], 200, null],
    [json, [utf8, json], 200, json],
    [version, [versionUtf8, version], 200, version],
    [versionUtf8, [version, versionUtf8], 200, versionUtf8],
  ] as const)(
    "matches %s against %j with implicit UTF-8 only for JSON",
    async (header, types, status, expected) => {
      const response = new Response("42", {
        status,
        headers: { "Content-Type": header },
      });

      const media = types.map((type) => ({ type, validator: z.number() }));

      const reply = await download(response, {
        responses: [{ status: String(status), media }],
      });

      expect(reply.body).toMatchObject(
        expected === null
          ? { kind: "untyped" }
          : { kind: "decoded", contentType: expected, data: 42 }
      );
    }
  );

  it.each([
    ["text/plain; CHARSET=utf-8", "text/plain; charset=UTF-8"],
    ["text/plain; charset=latin1", "text/plain"],
    ['text/plain; profile="abc;v=2"', "text/plain"],
    ["text/html; v=2", "text/*; v=2"],
  ])(
    "chooses the most specific matching declaration for %s",
    async (header, expected) => {
      const media = [
        { type: "text/*; v=2" },
        { type: "text/plain" },
        { type: "text/plain; v=2" },
        { type: "text/plain; charset=UTF-8" },
      ];

      const response = new Response("value", {
        headers: { "Content-Type": header },
      });

      const reply = await download(response, {
        responses: [{ status: "200", media }],
      });

      expect(reply.body).toStrictEqual({
        kind: "decoded",
        contentType: expected,
        data: "value",
      });
    }
  );

  it.each([
    Response.json({ id: "wrong" }, { status: 409 }),
    new Response("wrong", { status: 409 }),
  ])(
    "preserves HTTP details when a matched response fails validation",
    async (response) => {
      const reply = await download(response, {
        responses: [
          {
            status: "4XX",
            media: [
              {
                type: "application/json",
                validator: z.object({ id: z.number() }),
              },
              { type: "text/plain", validator: z.literal("missing") },
            ],
          },
        ],
      });

      expect(reply).toMatchObject({
        match: "4XX",
        status: 409,
        ok: false,
        body: { kind: "invalid", cause: { issues: [expect.anything()] } },
      });
      expect(reply.headers).toBe(response.headers);
    }
  );

  it.each(["", "{"])(
    "reports invalid JSON %j with HTTP metadata and a cause",
    async (payload) => {
      const reply = await download(
        new Response(payload, {
          status: 400,
          headers: { "Content-Type": "application/problem+json" },
        })
      );

      expect(reply).toMatchObject({
        match: "400",
        status: 400,
        ok: false,
        body: { kind: "invalid" },
      });

      if (reply.body.kind !== "invalid") {
        throw new Error("Expected a JSON decode error");
      }

      expect(reply.body.cause).toBeInstanceOf(SyntaxError);
    }
  );

  it.each([204, 205, 304])(
    "status %i overrides a declared representation",
    async (status) => {
      const reply = await download(
        new Response(null, {
          status,
          headers: { "Content-Type": "application/json" },
        })
      );

      expect(reply).toMatchObject({
        status,
        match: "default",
        body: { kind: "empty" },
      });
    }
  );

  it("HEAD returns without waiting for another reader of a cloned response", async () => {
    const original = new Response("data");
    const copy = original.clone();

    await expect(download(copy, { method: "HEAD" })).resolves.toMatchObject({
      match: "200",
      body: { kind: "empty" },
    });
    expect(copy.bodyUsed).toBeTruthy();
    await expect(original.text()).resolves.toBe("data");
  });

  it("ignores errors while discarding an undeclared response body", async () => {
    const stream = new ReadableStream({
      cancel() {
        throw new Error("cleanup failed");
      },
    });

    const message = new Response(stream);
    await expect(
      download(message, { responses: [{ status: "2XX", media: [] }] })
    ).resolves.toMatchObject({ match: "2XX", body: { kind: "empty" } });
    expect(message.bodyUsed).toBeTruthy();
  });

  it("returns an empty body for unmatched responses without content", async () => {
    await expect(
      download(new Response(null), { responses: [] })
    ).resolves.toMatchObject({
      match: null,
      body: { kind: "empty" },
    });
  });
});
