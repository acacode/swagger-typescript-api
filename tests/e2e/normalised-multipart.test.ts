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

const nested = { contentType: multipart };
const encoded = { ...nested, encoding: { label: json } };
const entry = { type: "object", properties: { label: text, id: text } };

describe("Nested parts selected by a normalised outer name", () => {
  it("protects both directions of a text and JSON switch in every repeated child", async () => {
    const send = await transport("3.2.1", [
      upload(entry, nested, encoded),
      upload(entry, encoded, nested),
      upload(list(entry), nested, encoded),
      upload(list(entry), encoded, nested),
    ]);

    const row = { label: "ok" };

    const values = [
      row,
      row,
      [{ id: "unchanged" }, row],
      [row, { id: "unchanged" }],
    ];

    for (const [index, value] of values.entries()) {
      const input = { body: { [source]: value } };
      await expect(send(index, input, changed)).resolves.toStrictEqual({
        hooks: "",
      });
    }

    const unused = await send(2, {
      body: { [source]: [{ id: "first" }, { id: "last" }] },
    });

    const sent = await fields(unused.request);
    expect(sent).toHaveLength(2);

    for (const [index, value] of ["first", "last"].entries()) {
      const [type, bytes] = sent[index] ?? [];
      expect(type).toMatch(/^multipart\/form-data; boundary=/u);
      expect(bytes).toContain(
        `name="id"\r\nContent-Type: text/plain\r\n\r\n${value}\r\n`
      );
    }
  });

  it("selects active children in each independent validator scope", async () => {
    const tagged = {
      type: "object",
      oneOf: ["first", "second"].map((kind) => ({
        properties: {
          kind: { const: kind },
          label: kind === "second" ? list(text) : text,
        },
        required: ["kind"],
      })),
    };

    const fixed = {
      type: "object",
      properties: { kind: text, label: list(text) },
    };

    const send = await transport("3.2.1", [
      upload(tagged, encoded, encoded),
      upload(tagged, encoded, nested),
      upload(fixed, nested, nested, tagged),
      upload(tagged, nested, nested, fixed),
    ]);

    const input = { body: { [source]: { kind: "second", label: ["ok"] } } };
    const ok = await send(0, input);
    const [[, bytes] = []] = await fields(ok.request);
    expect(bytes).toContain(
      'name="label"\r\nContent-Type: application/json\r\n\r\n"ok"\r\n'
    );
    await expect(send(1, input, changed)).resolves.toStrictEqual({ hooks: "" });

    for (const index of [2, 3]) {
      const result = await send(index, input);
      const [[, part] = []] = await fields(result.request);
      expect(part).toContain(
        'name="label"\r\nContent-Type: text/plain\r\n\r\nok\r\n'
      );
    }
  });

  it("checks the deepest supported encoding without reserialising the parent", async () => {
    let field: Raw = entry;
    let before: Raw = nested;
    let after: Raw = encoded;
    let value: Raw = { label: "deep" };

    for (let level = 1; level < 8; level += 1) {
      field = { type: "object", properties: { child: field } };
      before = { ...nested, encoding: { child: before } };
      after = { ...nested, encoding: { child: after } };
      value = { child: value };
    }

    const send = await transport("3.2.1", [
      upload(field, before, before),
      upload(field, before, after),
    ]);

    const input = { body: { [source]: value } };
    const result = await send(0, input);
    const [[, bytes] = []] = await fields(result.request);
    expect(bytes).toContain(
      'name="label"\r\nContent-Type: text/plain\r\n\r\ndeep\r\n'
    );
    await expect(send(1, input, changed)).resolves.toStrictEqual({ hooks: "" });
  });

  it("compares projected children without touching getters or invoking toJSON again", async () => {
    const meta = { type: "object", properties: { value: text } };
    const field = { type: "object", properties: { label: text, meta } };
    const send = await transport("3.2.1", [upload(field, nested, nested)]);
    let reads = 0;
    let conversions = 0;

    const child = {
      get label() {
        reads += 1;

        return reads === 1 ? "first" : "second";
      },
      meta: {
        value: "start",
        toJSON() {
          conversions += 1;

          return { value: "captured" };
        },
      },
    };

    const result = await send(0, { body: { [source]: child } });
    const [[, bytes] = []] = await fields(result.request);
    expect(bytes).toContain(
      'name="label"\r\nContent-Type: text/plain\r\n\r\nsecond\r\n'
    );
    expect(bytes).toContain(
      'name="meta"\r\nContent-Type: application/json\r\n\r\n{"value":"captured"}\r\n'
    );
    expect({ reads, conversions }).toStrictEqual({ reads: 2, conversions: 1 });
  });

  it("compares only occupied ordered positions including their MIME headers", async () => {
    const mixed = { contentType: "multipart/mixed" };
    const header = { headers: { "Content-ID": { schema: { const: "<id>" } } } };
    const rows = list(list(text));

    const operations = [json, header].map((second) =>
      upload(rows, mixed, { ...mixed, prefixEncoding: [{}, second] })
    );

    const send = await transport("3.2.1", operations);

    for (const index of operations.keys()) {
      const valid = await send(index, { body: { [source]: [["only"]] } });
      const [[type, bytes] = []] = await fields(valid.request);
      expect(type).toMatch(/^multipart\/mixed; boundary=/u);
      expect(bytes).toContain("Content-Type: text/plain\r\n\r\nonly\r\n");
      const input = { body: { [source]: [["one", "two"]] } };
      await expect(send(index, input, changed)).resolves.toStrictEqual({
        hooks: "",
      });
    }
  });
});
