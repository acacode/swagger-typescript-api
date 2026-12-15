import { describe, expect, it, vi } from "vitest";

import type { JsonValue } from "../../src/ir.ts";
import { schemaVersions } from "../support.ts";
import { validationIssues, invalidType } from "./issues.ts";
import { transport } from "./transport.ts";

const text = { type: "string" };
const list = { type: "array", items: text };
const object = { type: "object", additionalProperties: text };

const changed = () => vi.fn<() => number>(() => 0).mockReturnValueOnce(1);

describe.each(schemaVersions)("Parameter boundaries in %s", (openapi) => {
  it("rejects missing members of expanded arrays before authorisation", async () => {
    const schema = { type: "array", minItems: 2, items: {} };

    const form = (encoding: JsonValue) => ({
      requestBody: {
        content: {
          "application/x-www-form-urlencoded": {
            schema: { type: "object", properties: { v: schema } },
            encoding,
          },
        },
      },
    });

    const send = await transport(openapi, [
      {
        suffix: "/{v}",
        parameters: [{ in: "path", name: "v", schema, required: true }],
      },
      { parameters: [{ in: "query", name: "v", schema }] },
      { parameters: [{ in: "header", name: "v", schema }] },
      { parameters: [{ in: "cookie", name: "v", schema }] },
      form({}),
      form({ v: { style: "form" } }),
    ]);

    const keys = ["path", "query", "headers", "cookies", "body", "body"];
    const sparse: string[] = [];
    sparse[1] = "ok";

    for (const [index, key] of keys.entries()) {
      const disappearing = Object.defineProperty(["a", "ok"], 0, {
        get: vi.fn<() => string | undefined>().mockReturnValueOnce("a"),
      });

      for (const v of [[undefined, "ok"], sparse, disappearing]) {
        await expect(
          send(index, { [key]: { v } }, "Missing array item for v")
        ).resolves.toStrictEqual({ hooks: "" });
      }

      const present = ["", "ok"];

      for (const v of key === "path" ? [present] : [present, undefined]) {
        const { request } = await send(index, { [key]: { v } });
        expect(request).toBeDefined();
      }
    }
  });

  it("requires own array indices even without schema constraints", async () => {
    const send = await transport(openapi, [
      {
        suffix: "/{v}",
        parameters: [
          { in: "path", name: "v", required: true, schema: {} },
          { in: "header", name: "v", schema: true },
          { in: "cookie", name: "v", schema: {} },
        ],
      },
    ]);

    const present = { v: ["", "ok"] };
    const input = { path: present, headers: present, cookies: present };
    const { request, cookies } = await send(0, input);
    expect(request?.url).toBe("https://wire.test/op0/,ok");
    expect(request?.headers.get("v")).toBe(",ok");
    expect(cookies).toStrictEqual({ v: ["", "ok"] });

    const sparse: string[] = [];
    sparse[1] = "ok";
    const inherited: string[] = [];
    inherited[1] = "ok";
    const get = vi.fn<() => string>(() => "secret");
    Object.setPrototypeOf(inherited, Object.defineProperty([], 0, { get }));

    for (const key of Object.keys(input)) {
      for (const v of [inherited, sparse, [undefined, "ok"]]) {
        const result = await send(
          0,
          { ...input, [key]: { v } },
          "Missing array item for v"
        );

        expect(result).toStrictEqual({ hooks: "" });
      }
    }

    expect(get).not.toHaveBeenCalled();
  });

  it("keeps non-JSON content as a single text value", async () => {
    const send = await transport(
      openapi,
      ["text/plain; charset=UtF-8", "application/xml"].map((type) => ({
        parameters: [
          { in: "query", name: "v", content: { [type]: { schema: {} } } },
        ],
      }))
    );

    for (const index of [0, 1]) {
      for (const v of [{ a: "b" }, ["one", "two"]]) {
        await expect(
          send(index, { query: { v } }, "Expected text for query parameter v")
        ).resolves.toStrictEqual({ hooks: "" });
      }

      for (const v of ["<a/>", 0, false]) {
        const { request } = await send(index, { query: { v } });
        expect(request?.url).toBe(
          `https://wire.test/op${index}?v=${encodeURIComponent(String(v))}`
        );
      }
    }
  });

  it("validates the members captured for the wire before authorisation", async () => {
    const id = { type: "integer", minimum: 1 };
    const record = { type: "object", properties: { id }, required: ["id"] };

    const send = await transport(openapi, [
      {
        suffix: "/{v}",
        parameters: [
          {
            in: "path",
            name: "v",
            required: true,
            schema: { type: "array", items: id, minItems: 2 },
          },
        ],
      },
      { parameters: [{ in: "header", name: "v", schema: record }] },
      { parameters: [{ in: "cookie", name: "v", schema: record }] },
      {
        parameters: [
          { in: "query", name: "v", schema: { type: "array", items: record } },
        ],
      },
    ]);

    const array = Object.defineProperty([1, 2], 0, { get: changed() });

    const header = Object.defineProperty({}, "id", {
      get: changed(),
      enumerable: true,
    });

    const hidden = Object.defineProperty({ extra: "ok" }, "id", { value: 1 });

    const minimum = {
      code: "too_small",
      origin: "number",
      minimum: 1,
      inclusive: true,
    } as const;

    const tooSmall = (...path: (string | number)[]) =>
      validationIssues({ ...minimum, path });

    const inputs = [
      ["path", { path: { v: array } }, tooSmall(0)],
      ["header", { headers: { v: header } }, tooSmall("id")],
      [
        "cookie",
        { cookies: { v: hidden } },
        validationIssues(invalidType("number", "id")),
      ],
    ] as const;

    for (const [index, [location, input, inspect]] of inputs.entries()) {
      await expect(
        send(index, input, `Invalid ${location} parameter v`, inspect)
      ).resolves.toStrictEqual({ hooks: "" });
    }

    const toJSON = vi
      .fn<() => { id: number }>(() => ({ id: 2 }))
      .mockReturnValueOnce({ id: 0 });

    const query = { v: [{ id: 1, toJSON }] };
    await expect(
      send(3, { query }, "Invalid query parameter v", tooSmall(0, "id"))
    ).resolves.toStrictEqual({ hooks: "" });
    expect(toJSON).toHaveBeenCalledOnce();

    const { request } = await send(3, { query });
    expect(request?.url).toBe("https://wire.test/op3?v=%7B%22id%22%3A2%7D");
    expect(toJSON).toHaveBeenCalledTimes(2);
  });
});

describe("generated parameter boundaries", () => {
  it.each([
    ["deepObject", "3.1.2"],
    ["deepObject", "3.2.1"],
    ["pipeDelimited", "3.1.2"],
    ["pipeDelimited", "3.2.1"],
    ["spaceDelimited", "3.1.2"],
    ["spaceDelimited", "3.2.1"],
  ] as const)(
    "checks dynamic %s shapes before expanding query and form fields in %s",
    async (style, version) => {
      const options = { style, explode: style === "deepObject" };

      const form = (media: string, v: JsonValue) => ({
        requestBody: {
          content: {
            [media]: {
              schema: { type: "object", properties: { v } },
              encoding: { v: options },
            },
          },
        },
      });

      const send = await transport(version, [
        { parameters: [{ in: "query", name: "v", schema: {}, ...options }] },
        form("application/x-www-form-urlencoded", {}),
        form("multipart/form-data", { type: "object" }),
      ]);

      const flat = `Expected flat ${style} values for v`;

      async function check(
        v: JsonValue,
        hooks: string,
        multipart = flat,
        formHooks = hooks
      ) {
        const inputs = [
          { args: { query: { v } }, reason: flat, hooks },
          { args: { body: { v } }, reason: flat, hooks: formHooks },
        ];

        if (!Array.isArray(v)) {
          inputs.push({ args: { body: { v } }, reason: multipart, hooks });
        }

        for (const [
          index,
          { args, reason, hooks: expected },
        ] of inputs.entries()) {
          const inspect =
            reason === "Invalid request body"
              ? validationIssues(invalidType("object", "v"))
              : undefined;

          await expect(
            send(index, args, reason, inspect)
          ).resolves.toMatchObject({
            hooks: expected,
          });
        }
      }

      // Only multipart has an object schema before style expansion.
      await check("x", "", "Invalid request body");

      await check({ a: [1] }, "");
      await check({ a: { b: 2 } }, "");

      const sent = style === "deepObject" ? "" : "authorize,fetch";
      const byItem = version === "3.2.1";
      await check([["a"]], "", flat, byItem ? sent : "");
      await check(["a", "b"], sent, flat, byItem ? "" : sent);
      await check({ a: 1, b: false }, "authorize,fetch");
    }
  );

  it.each(schemaVersions)("empty matrix values omit = in %s", async (oas) => {
    const matrix = { in: "path", name: "id", required: true, style: "matrix" };

    const send = await transport(
      oas,
      [
        { schema: list, explode: false },
        { schema: list, explode: true },
        { schema: object, explode: true },
      ].map((options) => ({
        suffix: "{id}",
        parameters: [{ ...matrix, ...options }],
      }))
    );

    for (const [index, id, suffix] of [
      [0, [""], ";id"],
      [0, ["a", ""], ";id=a,"],
      [1, ["", "a", ""], ";id;id=a;id"],
      [2, { "a/b": "", b: "x" }, ";a%2Fb;b=x"],
    ] as const) {
      const { request } = await send(index, { path: { id } });
      expect(request?.url).toBe(`https://wire.test/op${index}${suffix}`);
    }
  });

  it("preserves repeated cookie keys, literal ampersands and single strings", async () => {
    const send = await transport("3.1.2", [
      {
        parameters: [
          { in: "cookie", name: "id", schema: list },
          { in: "cookie", name: "filter", schema: object },
          { in: "cookie", name: "tag", schema: list },
        ],
      },
    ]);

    const { cookies } = await send(0, {
      cookies: {
        id: ["", "a&id=b", "a&id=b"],
        filter: { id: "last", mode: "x&y" },
        tag: ["one"],
      },
    });

    expect(cookies).toStrictEqual({
      id: ["", "a&id=b", "a&id=b", "last"],
      mode: "x&y",
      tag: "one",
    });
  });

  it.each(["3.0.4", ...schemaVersions] as const)(
    "ignores reserved header parameters in OpenAPI %s",
    async (version) => {
      const names = ["aCcEpT", "Content-Type", "AUTHORIZATION"];

      const parameters = names.map((name) => ({
        in: "header",
        name,
        required: true,
        schema: text,
      }));

      const send = await transport(version, [
        {
          parameters: [
            ...parameters,
            { in: "query", name: "Accept", schema: text },
          ],
        },
      ]);

      for (const headers of [
        {},
        Object.fromEntries(names.map((name) => [name, "ignored"])),
      ]) {
        const { request } = await send(0, { headers, query: { Accept: "ok" } });
        expect(request?.url).toBe("https://wire.test/op0?Accept=ok");
        expect(request && Object.fromEntries(request.headers)).toStrictEqual({
          "x-auth": "ok",
        });
      }
    }
  );

  it("escapes Swagger pipes in paths but keeps raw header values", async () => {
    const parameter = {
      ...list,
      name: "id",
      required: true,
      collectionFormat: "pipes",
    };

    const send = await transport("2.0", [
      {
        suffix: "/{id}",
        parameters: [
          { ...parameter, in: "path" },
          { ...parameter, in: "header" },
          { in: "header", name: "Accept", type: "string" },
        ],
      },
    ]);

    const id = ["a/b", "c"];

    const { request } = await send(0, {
      path: { id },
      headers: { id, Accept: "text/plain" },
    });

    expect(request?.url).toBe("https://wire.test/op0/a%2Fb%7Cc");
    expect(request?.headers.get("id")).toBe("a/b|c");
    expect(request?.headers.get("Accept")).toBe("text/plain");
  });
});
