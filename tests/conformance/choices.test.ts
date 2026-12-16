import { assert, describe, expect, it } from "vitest";

import * as Sta from "../../src/index.ts";
import { doc, schemaVersions } from "../support.ts";
import { call } from "./client.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { parts, transport } from "./transport.ts";

const url = "application/x-www-form-urlencoded";
const multipart = "multipart/form-data";

const primary = {
  Png: "image/png",
  Plain: "text/plain",
  Json: "application/json",
};

const alternatives = {
  Jpeg: "image/jpeg",
  Markdown: "text/markdown; charset=UTF-8",
  Vendor: 'application/vnd.example+json;profile="Case\\",Value"',
  Range: "image/*",
  Latin: "text/plain; charset=iso-8859-1",
  Empty: "",
  Duplicate: "image/png;v=1;V=2",
  Broken: 'text/plain;note="a,b',
};

// The JPEG is incompatible with these second choices. Diagnostics use
// the canonical spelling of each alternative, including quoted commas.
const incompatible = new Map([
  ["Markdown", "text/markdown;charset=UTF-8"],
  ["Latin", "text/plain;charset=iso-8859-1"],
  ["Vendor", alternatives.Vendor],
]);

const overrides = {
  Form: { style: "form" },
  Compact: { explode: false },
  Forbid: { allowReserved: false },
};

function rejection(target: string, firstType: string, second: string) {
  const other = incompatible.get(second);

  return target === "File" && other !== undefined
    ? `Expected a file of type ${firstType}, ${other} for v`
    : undefined;
}

function* declarations() {
  for (const target of ["UrlEncoded", "Part", "File"]) {
    for (const [first, left] of Object.entries(primary)) {
      for (const [second, right] of Object.entries(alternatives)) {
        const contentType = `${left}, ${right}`;
        const reason = rejection(target, left, second);
        const pair = { target, first, second, reason };
        yield { ...pair, style: "Absent", encoding: { contentType } };

        if (
          target !== "File" &&
          first === "Json" &&
          ["Vendor", "Markdown", "Duplicate"].includes(second)
        ) {
          for (const [style, options] of Object.entries(overrides)) {
            yield { ...pair, style, encoding: { contentType, ...options } };
          }
        }
      }
    }
  }
}

function cases(legacy: boolean) {
  const text = { type: "string" };
  const file = legacy ? { ...text, format: "binary" } : {};

  const encoded = legacy
    ? { ...text, format: "byte" }
    : { ...text, contentEncoding: "base64url" };

  const jpeg = new File([new Uint8Array([251, 255])], "v.jpg", {
    type: "image/jpeg",
  });

  const base64 = legacy ? "+/8=" : "-_8=";

  return Array.from(declarations(), ({ encoding, reason, ...fields }) => {
    // V31 covers raw binary and contentEncoding in both 3.1 and 3.2.
    const input = { dialect: legacy ? "V30" : "V31", ...fields };
    const binary = input.target === "File";
    const image = input.target === "UrlEncoded" && input.first === "Png";

    const scalar = image
      ? { schema: encoded, value: base64 }
      : { schema: text, value: "a,+水" };

    const v = binary ? file : scalar.schema;
    const schema = { type: "object", properties: { v }, required: ["v"] };
    const media = input.target === "UrlEncoded" ? url : multipart;
    const content = { [media]: { schema, encoding: { v: encoding } } };
    const requestBody = { required: true, content };
    const body = { v: binary ? jpeg : scalar.value };

    return { input, requestBody, body, media, reason };
  });
}

type Sample = ReturnType<typeof cases>[number];

async function diagnose(openapi: string, { requestBody, media }: Sample) {
  const post = { requestBody, responses: { 204: { description: "Sent" } } };

  const source = doc({
    openapi,
    info: { title: "Choices", version: "1" },
    paths: { "/send": { post } },
  });

  const result = await Sta.generate({ source });

  const pointer = `/paths/~1send/post/requestBody/content/${media.replace("/", "~1")}/encoding/v/contentType`;
  expect(result.diagnostics).toMatchObject(
    result.ok ? [] : [{ severity: "error", source: { pointer } }]
  );

  return result.diagnostics[0]?.code;
}

// Full bodies, with no URL decoding or normalisation of the bytes.
const fields = new Map([
  ["v=%2B%2F8%3D", "Base64"],
  ["v=-_8%3D", "Base64Url"],
  ["v=a%2C%2B%E6%B0%B4", "Escaped"],
  ["v=%22a%2C%2B%E6%B0%B4%22", "Quoted"],
]);

async function wire(request: Request, index: number) {
  expect(request.url).toBe(`https://wire.test/op${index}`);

  if (request.headers.get("content-type") === url) {
    const bytes = Buffer.from(await request.arrayBuffer()).toString("latin1");
    const token = fields.get(bytes);
    assert.isDefined(token, bytes);

    return token;
  }

  const list = await parts(request);
  expect(list).toHaveLength(1);
  const [part] = list;
  assert.isDefined(part);

  const file = part.headers["content-type"] !== undefined;
  expect({ ...part.headers }).toStrictEqual(
    file
      ? {
          "content-disposition": 'form-data; name="v"; filename="v.jpg"',
          "content-type": "image/jpeg",
        }
      : { "content-disposition": 'form-data; name="v"' }
  );
  expect([...part.bytes]).toStrictEqual(
    file ? [251, 255] : [97, 44, 43, 230, 176, 180]
  );

  return file ? "JpegPart" : "TextPart";
}

const initial = { input: "None", outcome: "Idle" };

describe("Encoding choices", () => {
  it(
    "checks media choices at generation and on the wire",
    { timeout: 30_000 },
    async () => {
      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      function record(
        input: Sample["input"],
        outcome: string | { Sent: string }
      ) {
        const state = { input: { Some: input }, outcome };
        trace.push(
          { action: "run", args: [input], state },
          { action: "reset", args: [], state: initial }
        );
      }

      for (const version of ["3.0.4", ...schemaVersions] as const) {
        const accepted: Sample[] = [];
        const samples = cases(version === "3.0.4");
        expect(samples).toHaveLength(90);

        for (const sample of samples) {
          const diagnostic = await diagnose(version, sample);

          if (diagnostic === undefined) {
            accepted.push(sample);
          } else {
            record(sample.input, diagnostic);
          }
        }

        const calls = accepted.flatMap(({ input, body }, index) => {
          const file = "{body: {v: new Blob()}}";
          const binary = input.target === "File";
          const method = `wire.op${index}`;

          return [
            call(method, binary ? file : JSON.stringify({ body })),
            call(method, binary ? '{body: {v: "text"}}' : file, [2322, "v"]),
          ];
        });

        const send = await transport(version, accepted, calls.join("\n"));

        for (const [index, { input, body, reason }] of accepted.entries()) {
          const { request, hooks } = await send(index, { body }, reason);
          expect(hooks).toBe(request ? "authorize,fetch" : "");
          record(
            input,
            request ? { Sent: await wire(request, index) } : "Rejected"
          );
        }
      }

      await expect(checkAllTransitions("choices", trace)).resolves.toBe(360);
    }
  );
});
