import { describe, expect, it } from "vitest";

import type { JsonValue } from "../../../src/ir.ts";
import { document, read } from "./helpers.ts";

const schema = { type: "string" };
const json = { "application/json": { schema } };
const query = { in: "querystring", name: "q", content: json };
const named = { in: "query", name: "q", schema };
const cookie = { in: "cookie", name: "id", schema };

async function operation(
  parameters: JsonValue[],
  inherited: JsonValue[] = [],
  openapi = "3.2.1"
) {
  return await read(
    document({
      openapi,
      paths: { "/": { parameters: inherited, get: { parameters } } },
    })
  );
}

describe("OpenAPI 3.2 parameter declarations", () => {
  it("enforces a single whole query across both declaration lists", async () => {
    const second = { ...query, name: "other" };

    for (const pair of [
      [query, named],
      [named, query],
      [query, second],
    ]) {
      await expect(operation(pair)).rejects.toMatchObject({
        code: "INPUT_PARAMETER",
        source: { pointer: "/paths/~1/get/parameters/1" },
      });
      await expect(
        operation(pair.slice(1), pair.slice(0, 1))
      ).rejects.toMatchObject({
        code: "INPUT_PARAMETER",
        source: { pointer: "/paths/~1/get/parameters/0" },
      });
    }

    await expect(operation([query, query])).rejects.toMatchObject({
      code: "INPUT_PARAMETER",
      source: { pointer: "/paths/~1/get/parameters/1" },
    });
  });

  it("checks querystring declarations even when the operation overrides them", async () => {
    await expect(
      operation([query], [{ ...query, explode: false }])
    ).rejects.toMatchObject({
      code: "INPUT_PARAMETER",
      source: { pointer: "/paths/~1/parameters/0/explode" },
    });
  });

  it("rejects schema parameters, conflicting styles and unsupported query media", async () => {
    for (const parameter of [
      { in: "querystring", name: "q", schema },
      { ...query, schema },
      { ...query, content: {} },
      { ...query, content: { ...json, "text/plain": { schema } } },
      { ...query, content: { "image/png": { schema } } },
      { ...query, style: "form" },
      { ...query, explode: true },
      { ...query, allowReserved: false },
      { ...query, allowEmptyValue: false },
      { ...cookie, style: "cookie", allowReserved: true },
    ]) {
      await expect(operation([parameter])).rejects.toMatchObject({
        code: "INPUT_PARAMETER",
      });
    }
  });

  it("keeps cookie and querystring extensions local to the selected dialect", async () => {
    for (const style of ["form", "cookie"]) {
      await expect(
        operation([{ ...cookie, style, explode: false }])
      ).rejects.toMatchObject({
        code: "INPUT_PARAMETER",
        source: { pointer: "/paths/~1/get/parameters/0/explode" },
      });
    }

    for (const parameter of [query, { ...cookie, style: "cookie" }]) {
      await expect(operation([parameter], [], "3.1.2")).rejects.toMatchObject({
        code: "INPUT_PARAMETER",
      });
    }

    await expect(
      operation([{ ...cookie, explode: false }], [], "3.1.2")
    ).resolves.toMatchObject({ diagnostics: [] });
  });
});
