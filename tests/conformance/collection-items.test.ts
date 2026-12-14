import { assert, describe, expect, it } from "vitest";

import { generateApi } from "../../src/index.ts";
import { doc } from "../support.ts";
import { validationIssues } from "./issues.ts";
import { parts, transport } from "./transport.ts";

const row = {
  type: "array",
  collectionFormat: "pipes",
  items: { type: "integer", minimum: 1 },
};

const matrix = { type: "array", collectionFormat: "tsv", items: row };

const belowMinimum = {
  code: "too_small",
  minimum: 1,
  inclusive: true,
} as const;

const id = [
  [[1, 2], [3]],
  [[4], [5, 6]],
];

const parameter = {
  name: "id",
  required: true,
  type: "array",
  collectionFormat: "multi",
  items: matrix,
};

describe("Swagger 2.0 Items Objects", () => {
  it("uses collection formats only for arrays", async () => {
    const scalar = { name: "v", type: "string", required: true };
    const locations = ["query", "path", "header", "formData"];

    const send = await transport(
      "2.0",
      ["ssv", "pipes"].map((collectionFormat) => ({
        suffix: "/{v}",
        parameters: locations.map((location) => ({
          ...scalar,
          in: location,
          collectionFormat,
        })),
      }))
    );

    for (const index of [0, 1]) {
      const field = { v: "a b" };

      const { request } = await send(index, {
        query: field,
        path: field,
        headers: field,
        body: field,
      });

      assert.isDefined(request);
      expect(request.url).toBe(`https://wire.test/op${index}/a%20b?v=a%20b`);
      expect(request.headers.get("v")).toBe("a b");
      await expect(request.text()).resolves.toBe("v=a+b");
    }
  });

  it("joins each dimension before repeating the outer query and form values", async () => {
    const parameters = ["query", "formData"].map((location) => ({
      ...parameter,
      in: location,
    }));

    const send = await transport("2.0", [
      { parameters },
      { parameters, consumes: ["multipart/form-data"] },
    ]);

    const text = "id=1%7C2%093&id=4%095%7C6";

    async function checked(index: number) {
      const { request } = await send(index, { query: { id }, body: { id } });
      assert.isDefined(request);
      expect(request.url).toBe(`https://wire.test/op${index}?${text}`);

      const invalid = { id: [[[1, 0]]] };
      await expect(
        send(
          index,
          { query: { id }, body: invalid },
          "Invalid request body",
          validationIssues({ ...belowMinimum, path: ["id", 0, 0, 1] })
        )
      ).resolves.toStrictEqual({ hooks: "" });
      await expect(
        send(
          index,
          { query: invalid, body: { id } },
          "Invalid query parameter id",
          validationIssues({ ...belowMinimum, path: [0, 0, 1] })
        )
      ).resolves.toStrictEqual({ hooks: "" });

      return request;
    }

    const urlEncoded = await checked(0);
    await expect(urlEncoded.text()).resolves.toBe(text);
    const fields = await parts(await checked(1));
    expect(fields.map((part) => [part.name, part.text])).toStrictEqual([
      ["id", "1|2\t3"],
      ["id", "4\t5|6"],
    ]);
  });

  it("rejects a changed item before authorisation", async () => {
    const parameters = [{ ...parameter, in: "query" }];
    const send = await transport("2.0", [{ parameters }]);
    let reads = 0;

    const values = Object.defineProperty([1], 0, {
      get() {
        reads += 1;

        return reads === 1 ? 1 : 0;
      },
    });

    await expect(
      send(
        0,
        { query: { id: [[values]] } },
        "Invalid query parameter id",
        validationIssues({ ...belowMinimum, path: [0, 0, 0] })
      )
    ).resolves.toStrictEqual({ hooks: "" });
  });

  it("rejects an empty repeated multipart field before authorisation", async () => {
    const parameters = [{ ...parameter, in: "formData", required: false }];

    const send = await transport("2.0", [
      { parameters, consumes: ["multipart/form-data"] },
    ]);

    await expect(
      send(
        0,
        { body: { id: [] } },
        "Expected at least one multipart value for id"
      )
    ).resolves.toStrictEqual({ hooks: "" });
  });

  const nested = { ...matrix, items: { ...row, collectionFormat: "multi" } };
  const unknown = { collectionFormat: "commas" };
  const multipart = "multipart/form-data";
  const urlEncoded = "application/x-www-form-urlencoded";

  it.each([
    ["header", "", {}, undefined],
    ["path", "", {}, undefined],
    ["query", "/items/items", { items: nested }, undefined],
    ["formData", "/items/items", { items: nested }, urlEncoded],
    [
      "formData",
      "/items",
      { items: { type: "integer", collectionFormat: "multi" } },
      multipart,
    ],
    ["query", "", unknown, undefined],
    ["formData", "", unknown, urlEncoded],
    ["formData", "", { type: "string", ...unknown }, urlEncoded],
    ["formData", "", { type: "string", ...unknown }, multipart],
    ["formData", "/items", { items: { ...matrix, ...unknown } }, multipart],
  ])(
    "rejects invalid %s formats at %s/collectionFormat for %j (%s)",
    async (location, path, format, media) => {
      const name = location === "path" ? "/{id}" : "/items";
      const parameters = [{ $ref: "#/parameters/id" }];
      const post = { parameters, responses: { 204: { description: "Sent" } } };

      const source = doc({
        swagger: "2.0",
        ...(media !== undefined && { consumes: [media] }),
        parameters: { id: { ...parameter, in: location, ...format } },
        paths: { [name]: { post } },
      });

      const result = await generateApi({ source });

      expect(result.ok).toBeFalsy();
      expect(result.diagnostics).toMatchObject([
        {
          code: "INPUT_PARAMETER",
          source: { pointer: `/parameters/id${path}/collectionFormat` },
        },
      ]);
    }
  );
});
