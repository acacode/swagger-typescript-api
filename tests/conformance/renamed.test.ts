import type { MultipartPart } from "@remix-run/multipart-parser";
import { assert, describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { formCall } from "./client.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { parts, transport } from "./transport.ts";

const json = "application/json";
const vendor = "application/vnd.parts+json";
const octets = "application/octet-stream";
const png = "image/png";

const styles = {
  Default: null,
  Joined: { style: "form", explode: false },
  Exploded: { style: "form", explode: true },
  Json: { contentType: json },
  Vendor: { contentType: vendor },
};

const pairs = [
  ["Default", "Exploded"],
  ["Exploded", "Default"],
  ["Default", "Joined"],
  ["Joined", "Exploded"],
  ["Json", "Json"],
  ["Json", "Vendor"],
  ["Vendor", "Json"],
  ["Vendor", "Vendor"],
] as const;

const untyped = new File([Uint8Array.of(0, 255)], "a.bin");
const first = (type: string) => new File([untyped], "a.bin", { type });

const second = (type: string) =>
  new File([Uint8Array.of(13, 10, 1)], "b.bin", { type });

const uploads = {
  Untyped: untyped,
  Typed: first(octets),
  Image: first(png),
  BothOctets: [untyped, second(octets)],
  BothPng: [first(png), second(png)],
  PngFirst: [first(png), second(octets)],
  PngLast: [first(octets), second(png)],
};

type Version = "3.1.2" | "3.2.1";

function examples(version: Version) {
  const texts = pairs.flatMap(([source, target]) =>
    [false, true].map((pair) => ({
      // In 3.2 form applies to each primitive, so explode: false still
      // yields the model's ordinary pair of one plain part per item.
      sample: {
        Text:
          version === "3.2.1" && pair && [source, target].includes("Joined")
            ? [pair, "Default", "Exploded"]
            : [pair, source, target],
      },
      value: pair ? ["hi", "bye"] : "hi",
      items: { type: "string" },
      from: styles[source],
      to: styles[target],
    }))
  );

  const files = Object.entries(uploads).flatMap(([upload, value]) =>
    Object.entries({ Octets: octets, Png: png }).map(
      ([target, contentType]) => ({
        sample: { Files: [upload, target] },
        value,
        items: {},
        from: null,
        to: { contentType },
      })
    )
  );

  return [...texts, ...files];
}

function cases(source: string, target: string, version: Version) {
  return examples(version).flatMap(({ sample, items, from, to, value }) =>
    [true, false].map((changed) => {
      const name = changed ? source : "stable";
      const field = Array.isArray(value) ? { type: "array", items } : items;

      const schema = {
        type: "object",
        properties: { [name]: field, [target]: field },
      };

      const encoding: Raw = {};

      if (from) {
        encoding[name] = from;
      }

      if (to) {
        encoding[target] = to;
      }

      const content = { "multipart/form-data": { schema, encoding } };

      return {
        name,
        input: { changed, sample },
        body: { [name]: value },
        operation: { requestBody: { required: true, content } },
      };
    })
  );
}

const payloads = new Map([
  ["hi", "Hi"],
  ["bye", "Bye"],
  ["hi,bye", "Combined"],
  ['"hi"', "QuotedHi"],
  ['"bye"', "QuotedBye"],
  ["\u0000\u00FF", "First"],
  ["\r\n\u0001", "Second"],
]);

const mediaTypes = new Map([
  [undefined, "Absent"],
  [json, "ApplicationJson"],
  [vendor, "VendorJson"],
  [octets, "Octets"],
  [png, "Png"],
]);

const filenames = new Map([
  ["First", "a.bin"],
  ["Second", "b.bin"],
]);

function observe({ headers, bytes }: MultipartPart, name: string) {
  const raw = Buffer.from(bytes).toString("latin1");
  const payload = payloads.get(raw);
  const type = headers["content-type"];
  const media = mediaTypes.get(type);
  assert.isDefined(payload, raw);
  assert.isDefined(media, type);

  const file = filenames.get(payload);
  const suffix = file === undefined ? "" : `; filename="${file}"`;

  expect({ ...headers }).toStrictEqual({
    "content-disposition": `form-data; name="${name}"${suffix}`,
    ...(type !== undefined && { "content-type": type }),
  });

  return [payload, media];
}

const initial = { input: "None", sent: false, parts: [] };

async function capture(
  version: Version,
  source: string,
  target: string,
  wire: string
) {
  const rows = cases(source, target, version);

  const send = await transport(
    version,
    rows.map(({ operation }) => operation),
    rows
      .flatMap(({ body, name }, index) => {
        const value = body[name];
        assert.isDefined(value);

        return [
          formCall(index, body),
          formCall(index, { [target]: value }),
          formCall(index, { [name]: 42 }, [2322, `[${JSON.stringify(name)}]`]),
          formCall(index, { [target]: 42 }, [
            2322,
            `[${JSON.stringify(target)}]`,
          ]),
        ];
      })
      .join("\n")
  );

  const trace: Observation[] = [{ action: "init", args: [], state: initial }];

  for (const [index, { input, name, body }] of rows.entries()) {
    const { request, hooks } = await send(
      index,
      { body },
      `Multipart representation changed for ${name}`
    );

    expect(hooks).toBe(request ? "authorize,fetch" : "");
    const fields = request ? await parts(request) : [];

    const state = {
      input: { Some: input },
      sent: request !== undefined,
      parts: fields.map((part) => observe(part, input.changed ? wire : name)),
    };

    trace.push(
      { action: "submit", args: [input], state },
      { action: "reset", args: [], state: initial }
    );
  }

  expect(trace).toHaveLength(121);

  return trace;
}

describe("OpenAPI multipart declarations selected by name normalisation", () => {
  it.each([
    ["LF", "a\nb", "a\r\nb", "a%0D%0Ab"],
    ["surrogate", "a\uD800b", "a\uFFFDb", "a\uFFFDb"],
  ] as const)(
    "preserves all effective representations (%s)",
    async (_kind, source, target, wire) => {
      const legacy = await capture("3.1.2", source, target, wire);
      const current = await capture("3.2.1", source, target, wire);
      await expect(
        checkAllTransitions("renamed", legacy, current)
      ).resolves.toBe(120);
    }
  );
});
