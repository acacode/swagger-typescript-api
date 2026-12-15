import { assert, describe, expect, it } from "vitest";

import type { JsonValue, Raw } from "../../src/ir.ts";
import { invalidType, validationIssues } from "../conformance/issues.ts";
import { parts, transport } from "../conformance/transport.ts";

const source = "a\nb";
const target = "a\r\nb";
const multipart = "multipart/form-data";
const text = { type: "string" };
const list = (items: JsonValue) => ({ type: "array", items });
const packed = { style: "form", explode: false };
const json = { contentType: "application/json" };
const changed = `Multipart representation changed for ${source}`;

function upload(field: JsonValue, before: Raw, after: Raw, other = field) {
  const schema = {
    type: "object",
    properties: { [source]: field, [target]: other },
  };

  const encoding = { [source]: before, [target]: after };
  const content = { [multipart]: { schema, encoding } };

  return { requestBody: { required: true, content } };
}

async function fields(request: Request | undefined) {
  assert.instanceOf(request, Request);
  const entries = await parts(request);

  return entries.map(({ headers, bytes }) => {
    assert.strictEqual(
      headers["content-disposition"],
      'form-data; name="a%0D%0Ab"'
    );

    return [headers["content-type"], new TextDecoder().decode(bytes)];
  });
}

describe("OpenAPI 3.2 multipart names after HTML normalisation", () => {
  it("compares each primitive as text without losing item constraints or rereading getters", async () => {
    const numbers = list({ type: "integer" });

    const send = await transport("3.2.1", [
      upload(numbers, packed, { contentType: "text/plain" }),
      upload(numbers, { contentType: "text/plain" }, packed),
      upload(list(text), packed, {}, list({ ...text, minLength: 2 })),
    ]);

    for (const index of [0, 1]) {
      let reads = 0;

      const numbersWithGetter = Object.defineProperty([12, 34], 1, {
        get() {
          reads += 1;

          return reads === 1 ? 34 : 56;
        },
      });

      const result = await send(index, {
        body: { [source]: numbersWithGetter },
      });

      await expect(fields(result.request)).resolves.toStrictEqual([
        [undefined, "12"],
        [undefined, "56"],
      ]);
      expect(reads).toBe(2);
    }

    const invalid = await send(
      2,
      { body: { [source]: ["long", "x"] } },
      "Invalid request body",
      validationIssues({
        code: "too_small",
        origin: "string",
        minimum: 2,
        inclusive: true,
        path: [target, 1],
      })
    );

    expect(invalid).toStrictEqual({ hooks: "" });
  });

  it("rejects incompatible media and structured item styles before authorisation", async () => {
    const cases = [
      { field: list(text), value: ["one", "two"], from: packed, to: json },
      {
        field: list(text),
        value: ["a\nb", "two"],
        from: packed,
        to: { contentType: "text/plain;charset=utf-8" },
      },
      {
        field: list(list(text)),
        value: [["a"], ["b", "c"]],
        from: {},
        to: packed,
      },
      {
        field: list({ type: "object", properties: { x: text } }),
        value: [{ x: "a" }, { x: "b" }],
        from: packed,
        to: {},
      },
    ];

    const operations = cases.flatMap(({ field, from, to }) => [
      upload(field, from, to),
      upload(field, to, from),
    ]);

    const send = await transport("3.2.1", operations);

    for (const [index, { value }] of cases.entries()) {
      const input = { body: { [source]: value } };

      for (const id of [index * 2, index * 2 + 1]) {
        await expect(send(id, input, changed)).resolves.toStrictEqual({
          hooks: "",
        });
      }
    }
  });

  it("checks a scalar and a one-element array against their distinct targets", async () => {
    const send = await transport("3.2.1", [
      upload(text, {}, packed, list(text)),
      upload(list(text), packed, {}, text),
    ]);

    for (const [index, value] of ["x", ["x"]].entries()) {
      const issue = invalidType(index === 0 ? "array" : "string", target);

      const result = await send(
        index,
        { body: { [source]: value } },
        "Invalid request body",
        validationIssues(issue)
      );

      expect(result).toStrictEqual({ hooks: "" });
    }
  });
});
