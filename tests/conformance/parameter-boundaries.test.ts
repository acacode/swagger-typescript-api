import { describe, expect, it, vi } from "vitest";

import type { JsonValue } from "../../src/ir.ts";
import { transport } from "./transport.ts";

const text = { type: "string" };
const list = { type: "array", items: text };
const object = { type: "object", additionalProperties: text };

const changed = () => vi.fn<() => number>(() => 0).mockReturnValueOnce(1);

describe("generated parameter boundaries", () => {
  it("validates the members captured for the wire before authorisation", async () => {
    const id = { type: "integer", minimum: 1 };
    const record = { type: "object", properties: { id }, required: ["id"] };

    const send = await transport("3.1.2", [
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

    const inputs = [
      { path: { v: array } },
      { headers: { v: header } },
      { cookies: { v: hidden } },
    ];

    for (const [index, input] of inputs.entries()) {
      await expect(send(index, input)).resolves.toStrictEqual({ hooks: "" });
    }

    const toJSON = vi
      .fn<() => { id: number }>(() => ({ id: 2 }))
      .mockReturnValueOnce({ id: 0 });

    const query = { v: [{ id: 1, toJSON }] };
    await expect(send(3, { query })).resolves.toStrictEqual({ hooks: "" });
    expect(toJSON).toHaveBeenCalledOnce();

    const { request } = await send(3, { query });
    expect(request?.url).toBe("https://wire.test/op3?v=%7B%22id%22%3A2%7D");
    expect(toJSON).toHaveBeenCalledTimes(2);
  });

  it.each(["deepObject", "pipeDelimited", "spaceDelimited"])(
    "checks dynamic %s shapes before expanding query and form fields",
    async (style) => {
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

      const send = await transport("3.1.2", [
        { parameters: [{ in: "query", name: "v", schema: {}, ...options }] },
        form("application/x-www-form-urlencoded", {}),
        form("multipart/form-data", { type: "object" }),
      ]);

      async function check(v: JsonValue, hooks: string) {
        const inputs = [{ query: { v } }, { body: { v } }];

        if (!Array.isArray(v)) {
          inputs.push({ body: { v } });
        }

        for (const [index, input] of inputs.entries()) {
          await expect(send(index, input)).resolves.toMatchObject({ hooks });
        }
      }

      for (const v of ["x", { a: [1] }, { a: { b: 2 } }, [["a"]]]) {
        await check(v, "");
      }

      await check(["a", "b"], style === "deepObject" ? "" : "authorize,fetch");
      await check({ a: 1, b: false }, "authorize,fetch");
    }
  );

  it("omits the equals sign only for empty matrix values", async () => {
    const matrix = { in: "path", name: "id", required: true, style: "matrix" };

    const send = await transport(
      "3.1.2",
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

  it.each(["3.0.4", "3.1.2"] as const)(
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
