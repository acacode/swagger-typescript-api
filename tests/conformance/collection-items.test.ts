import { assert, describe, expect, it } from "vitest";

import { generateApi } from "../../src/index.ts";
import { doc } from "../support.ts";
import { parts, transport } from "./transport.ts";

const row = {
  type: "array",
  collectionFormat: "pipes",
  items: { type: "integer", minimum: 1 },
};

const matrix = { type: "array", collectionFormat: "tsv", items: row };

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
        send(index, { query: { id }, body: invalid })
      ).resolves.toStrictEqual({ hooks: "" });
      await expect(
        send(index, { query: invalid, body: { id } })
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

  it.each([
    ["header", ""],
    ["path", ""],
    ["query", "/items/items"],
    ["formData", "/items/items"],
  ])(
    "rejects multi in %s at the collectionFormat declaration %s",
    async (location, path) => {
      const name = location === "path" ? "/{id}" : "/items";

      const items = path
        ? { ...matrix, items: { ...row, collectionFormat: "multi" } }
        : matrix;

      const parameters = [{ ...parameter, in: location, items }];
      const post = { parameters, responses: { 204: { description: "Sent" } } };
      const source = doc({ swagger: "2.0", paths: { [name]: { post } } });
      const result = await generateApi({ source });

      expect(result.ok).toBeFalsy();
      expect(result.diagnostics).toMatchObject([
        {
          code: "INPUT_PARAMETER",
          source: {
            pointer: `/paths/~1${name.slice(1)}/post/parameters/0${path}/collectionFormat`,
          },
        },
      ]);
    }
  );
});
