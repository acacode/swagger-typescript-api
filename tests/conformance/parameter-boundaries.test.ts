import { describe, expect, it } from "vitest";

import { transport } from "./transport.ts";

const text = { type: "string" };
const list = { type: "array", items: text };
const object = { type: "object", additionalProperties: text };

describe("generated parameter boundaries", () => {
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
