import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { assert, describe, expect, it } from "vitest";

import type { JsonValue, Raw } from "../../src/ir.ts";
import { transport } from "../conformance/transport.ts";

const form = "multipart/form-data";
const mixed = "multipart/mixed";
const list = (items: JsonValue) => ({ type: "array", items });
const object = (properties: Raw) => ({ type: "object", properties });

const upload = (type: string, media: Raw) => ({
  requestBody: { content: { [type]: media } },
});

function uploads(name: string) {
  const schema = object({ [name]: {} });

  return [
    upload(form, { schema }),
    upload(form, { schema: list(schema) }),
    upload(mixed, {
      schema: list(schema),
      itemEncoding: { contentType: form },
    }),
  ];
}

async function disposition(request: Request | undefined) {
  assert.instanceOf(request, Request);
  const wire = await request.text();

  return wire
    .split("\r\n")
    .filter((line) => line.startsWith("Content-Disposition:"));
}

describe("Multipart Content-Disposition", () => {
  it("rejects invalid C0 and DEL bytes in file and field names before authorisation", async () => {
    const send = await transport("3.2.1", [
      ...uploads("x"),
      upload(form, { schema: object({}) }),
      upload(form, {
        schema: object({ values: object({}) }),
        encoding: { values: { style: "form" } },
      }),
    ]);

    for (let code = 0; code <= 0x7f; code += 1) {
      if ([9, 10, 13].includes(code) || (code >= 32 && code < 127)) {
        continue;
      }

      const name = `a${String.fromCodePoint(code)}b`;
      const data = { x: new File(["data"], name) };
      const fields = { [name]: "value" };

      await expect(
        send(2, { body: [fields] }, "Invalid nested multipart field name")
      ).resolves.toStrictEqual({ hooks: "" });

      const bodies = [data, [data], [data], fields, { values: fields }];

      for (const [index, body] of bodies.entries()) {
        await expect(
          send(
            index,
            { body },
            "Invalid control character in multipart disposition"
          )
        ).resolves.toStrictEqual({ hooks: "" });
      }
    }
  });

  it("uses the captured filename exactly once across all three writers", async () => {
    const send = await transport("3.2.1", uploads("x"));

    for (const index of [0, 1, 2]) {
      let reads = 0;

      const x = Object.defineProperty(new File(["data"], "ignored"), "name", {
        get() {
          reads += 1;

          return reads === 1 ? "first.txt" : "bad\u0000.txt";
        },
      });

      const { request } = await send(index, {
        body: index === 0 ? { x } : [{ x }],
      });

      await expect(disposition(request)).resolves.toStrictEqual([
        'Content-Disposition: form-data; name="x"; filename="first.txt"',
      ]);
      expect(reads).toBe(1);
    }
  });

  it("keeps HTML and MIME escaping distinct for quotes, backslashes, tabs and Unicode", async () => {
    const name = '名\t"\\x';
    const file = new File(["abc"], 'f\r\n\t"\\y雪');
    const send = await transport("3.2.1", uploads(name));
    const data = { [name]: file };
    const native = await send(0, { body: data });

    await expect(disposition(native.request)).resolves.toStrictEqual([
      'Content-Disposition: form-data; name="名\t%22\\x"; filename="f%0D%0A\t%22\\y雪"',
    ]);

    for (const index of [1, 2]) {
      const { request } = await send(index, { body: [data] });
      await expect(disposition(request)).resolves.toStrictEqual([
        'Content-Disposition: form-data; name="名\t\\"\\\\x"; filename="f%0D%0A\t\\"\\\\y雪"',
      ]);
    }
  });

  it("matches native FormData for balanced quoted-pairs and rejects unpaired endings", async () => {
    const send = await transport("3.2.1", [
      upload(form, { schema: object({}) }),
    ]);

    const prefix = gs.text({ alphabet: 'a"\\\r\n雪\t%', maxSize: 20 });

    await new Hegel(async (tc) => {
      const count = tc.draw(gs.integers({ minValue: 0, maxValue: 12 }));
      const name = `${tc.draw(prefix)}x${"\\\\".repeat(count)}`;
      const file = new File(["data"], name);
      const data = new FormData();
      data.append(name, file);

      const control = new Request("https://example.test", {
        method: "POST",
        body: data,
      });

      const result = await send(0, { body: { [name]: file } });
      await expect(disposition(result.request)).resolves.toStrictEqual(
        await disposition(control)
      );
      await expect(
        send(
          0,
          { body: { [`${name}\\`]: file } },
          "Native FormData cannot quote a trailing backslash in a multipart disposition"
        )
      ).resolves.toStrictEqual({ hooks: "" });
    })
      .settings({ testCases: 30 })
      .databaseKey("sta.multipart-native-quoted-pairs")
      .run();
  });

  it("rejects only dangling native quoted-pairs and leaves unnamed messages alone", async () => {
    const send = await transport("3.2.1", [
      ...uploads("x"),
      upload(mixed, { schema: list({}) }),
    ]);

    const error =
      "Native FormData cannot quote a trailing backslash in a multipart disposition";

    const x = new File(["data"], "tail\\");

    for (const body of [{ x }, { "tail\\": "value" }]) {
      await expect(send(0, { body }, error)).resolves.toStrictEqual({
        hooks: "",
      });
    }

    const even = await send(0, { body: { x: new File(["data"], "tail\\\\") } });
    await expect(disposition(even.request)).resolves.toStrictEqual([
      'Content-Disposition: form-data; name="x"; filename="tail\\\\"',
    ]);

    for (const index of [1, 2]) {
      const { request } = await send(index, { body: [{ x }] });
      await expect(disposition(request)).resolves.toStrictEqual([
        'Content-Disposition: form-data; name="x"; filename="tail\\\\"',
      ]);
    }

    const plain = await send(3, {
      body: [new File(["data"], "bad\u0000.txt")],
    });

    await expect(disposition(plain.request)).resolves.toStrictEqual([]);
  });
});
