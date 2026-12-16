import { assert, describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { formCall } from "./client.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { parts, transport } from "./transport.ts";

const multipart = "multipart/form-data";
const urlEncoded = "application/x-www-form-urlencoded";

const samples = {
  Lf: "a\nb",
  Cr: "a\rb",
  CrLf: "a\r\nb",
  Two: "ab",
  Three: "abc",
  Four: "abcd",
  Five: "abcde",
};

const targets = [
  "Scalar",
  "First",
  "Last",
  "Json",
  "UrlEncoded",
  "File",
] as const;

const bounds = {
  AtMost3: { maxLength: 3 },
  AtLeast4: { minLength: 4 },
  Open: {},
};

type Target = (typeof targets)[number];

type Version = "3.0.4" | "3.1.2" | "3.2.1";

function operations(version: Version, styled: boolean) {
  const binary =
    version === "3.0.4" ? { type: "string", format: "binary" } : {};

  return targets.flatMap((target) =>
    Object.entries(bounds).flatMap(([bound, limit]) => {
      if (target === "File" && bound === "AtLeast4") {
        return [];
      }

      const text = { type: "string", ...limit };
      const item = target === "File" ? { ...binary, ...limit } : text;
      const list = target === "First" || target === "Last";
      const x = list ? { type: "array", items: text } : item;
      const schema = { type: "object", required: ["x"], properties: { x } };
      const type = target === "UrlEncoded" ? urlEncoded : multipart;
      const encoding: Raw = {};

      if (target === "Json") {
        encoding["x"] = { contentType: "application/json" };
      } else if (styled && (list || target === "Scalar")) {
        encoding["x"] = { style: "form", explode: true };
      }

      const content = { [type]: { schema, encoding } };

      return [{ target, bound, requestBody: { required: true, content } }];
    })
  );
}

function field(target: Target, text: string, sibling: string) {
  if (target === "File") {
    return new File([text], "x.bin");
  }

  if (target === "First") {
    return [text, sibling];
  }

  return target === "Last" ? [sibling, text] : text;
}

function* submissions(target: Target, bound: string) {
  const sibling = bound === "AtLeast4" ? samples.Four : samples.Three;

  for (const [supplied, text] of Object.entries(samples)) {
    const original = field(target, text, sibling);
    const input = { target, bound, supplied, captured: supplied };
    yield { input, body: { x: original } };

    if (!Array.isArray(original)) {
      continue;
    }

    const index = target === "First" ? 0 : 1;

    for (const [captured, next] of Object.entries(samples)) {
      if (supplied === captured) {
        continue;
      }

      let reads = 0;

      const x = Object.defineProperty([...original], index, {
        get() {
          reads += 1;
          assert.isAtMost(reads, 2);

          return reads === 1 ? text : next;
        },
      });

      yield { input: { ...input, captured }, body: { x } };
    }
  }
}

// Invert the exact bytes. Never apply line-ending conversion in the observer.
const values = new Map(
  Object.entries(samples).map(([key, text]) => [text, key])
);

const json = new Map([
  ['"a\\nb"', "Lf"],
  ['"a\\rb"', "Cr"],
  ['"a\\r\\nb"', "CrLf"],
  ['"ab"', "Two"],
  ['"abc"', "Three"],
  ['"abcd"', "Four"],
  ['"abcde"', "Five"],
]);

const encoded = new Map([
  ["x=a%0Ab", "Lf"],
  ["x=a%0Db", "Cr"],
  ["x=a%0D%0Ab", "CrLf"],
  ["x=ab", "Two"],
  ["x=abc", "Three"],
  ["x=abcd", "Four"],
  ["x=abcde", "Five"],
]);

async function observe(request: Request, target: Target) {
  if (target === "UrlEncoded") {
    assert.strictEqual(request.headers.get("content-type"), urlEncoded);
    const body = Buffer.from(await request.arrayBuffer()).toString("latin1");
    const value = encoded.get(body);
    assert.isDefined(value, body);

    return [value];
  }

  const fields = await parts(request);

  return fields.map(({ headers, bytes }) => {
    const data = Buffer.from(bytes).toString("latin1");
    const value = (target === "Json" ? json : values).get(data);
    assert.isDefined(value, JSON.stringify(data));
    const filename = target === "File" ? '; filename="x.bin"' : "";

    expect({ ...headers }).toStrictEqual({
      "content-disposition": `form-data; name="x"${filename}`,
      ...(target === "Json" && { "content-type": "application/json" }),
      ...(target === "File" && { "content-type": "application/octet-stream" }),
    });

    return value;
  });
}

function inspect(target: Target, bound: string, error: TypeError) {
  const index = { First: 0, Last: 1 };

  const path =
    target === "First" || target === "Last" ? ["x", index[target]] : ["x"];

  const issue =
    bound === "AtMost3"
      ? { code: "too_big", maximum: 3 }
      : { code: "too_small", minimum: 4 };

  expect(error.cause).toMatchObject({
    issues: [{ path, ...(target === "File" ? { code: "custom" } : issue) }],
  });
}

const initial = { input: "None", hooks: "Idle", values: [] };

describe("Form field line breaks", () => {
  it.each([
    ["3.0.4", false],
    ["3.1.2", false],
    ["3.1.2", true],
    ["3.2.1", false],
    ["3.2.1", true],
  ] as const)(
    "validates supplied, captured and transmitted values in %s (styled = %s)",
    async (version, styled) => {
      const cases = operations(version, styled);

      const send = await transport(
        version,
        cases,
        cases
          .flatMap(({ target }, index) => {
            const x = field(target, samples.Cr, samples.Four);

            const wrong =
              x instanceof File || Array.isArray(x) ? samples.Lf : new Blob();

            return [
              formCall(index, { x }),
              formCall(index, { x: wrong }, [2322, '["x"]']),
            ];
          })
          .join("\n")
      );

      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      for (const [index, { target, bound }] of cases.entries()) {
        for (const { input, body } of submissions(target, bound)) {
          const { request, hooks } = await send(
            index,
            { body },
            bound === "Open" ? undefined : "Invalid request body",
            (error) => {
              inspect(target, bound, error);
            }
          );

          expect(hooks).toBe(request ? "authorize,fetch" : "");

          const state = {
            input: { Some: input },
            hooks: request ? "Sent" : "Rejected",
            values: request ? await observe(request, target) : [],
          };

          trace.push(
            { action: "submit", args: [input], state },
            { action: "reset", args: [], state: initial }
          );
        }
      }

      await expect(checkAllTransitions("linebreaks", trace)).resolves.toBe(742);
    }
  );
});
