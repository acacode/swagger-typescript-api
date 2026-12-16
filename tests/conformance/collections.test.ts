import { assert, describe, expect, it } from "vitest";

import swagger from "../../vendor/openapi/2.0.json" with { type: "json" };
import { call } from "./client.ts";
import { validationIssues, invalidType } from "./issues.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { modelTransport, parts } from "./transport.ts";

const locations = [
  "path",
  "header",
  "query",
  "UrlEncoded",
  "Multipart",
] as const;

type Location = (typeof locations)[number];

type Input = "Flat" | "RequiredEmpty" | "OptionalEmpty" | { Nested: string };

interface Example {
  at: Location;
  format: string;
  input: Input;
}

const { collectionFormat, collectionFormatWithMulti } = swagger.definitions;
const joined = ["Default", ...collectionFormat.enum];
const repeated = ["Default", ...collectionFormatWithMulti.enum];

function* examples(): Generator<Example> {
  for (const at of locations) {
    for (const format of at === "path" || at === "header" ? joined : repeated) {
      yield { at, format, input: "Flat" };

      for (const nested of joined) {
        yield { at, format, input: { Nested: nested } };
      }

      yield { at, format, input: "RequiredEmpty" };

      if (at !== "path") {
        yield { at, format, input: "OptionalEmpty" };
      }
    }
  }
}

const urlEncoded = "application/x-www-form-urlencoded";
const multipart = "multipart/form-data";
const file = { in: "formData", name: "upload", type: "file", required: true };
const bytes = new Uint8Array([0, 255, 10, 13, 42]);

const upload = new File([bytes], "sample.bin", {
  type: "application/octet-stream",
});

const formatOf = (format: string) =>
  format === "Default" ? {} : { collectionFormat: format };

const isNested = (input: Input) =>
  input !== "Flat" && input !== "RequiredEmpty" && input !== "OptionalEmpty";

function operation({ at, format, input }: Example) {
  const scalar = { type: "string" };
  const form = at === "Multipart" || at === "UrlEncoded";

  const parameter = {
    in: form ? "formData" : at,
    name: "id",
    required: input !== "OptionalEmpty",
    type: "array",
    ...formatOf(format),
    items: isNested(input)
      ? { type: "array", items: scalar, ...formatOf(input.Nested) }
      : scalar,
  };

  return {
    suffix: at === "path" ? "/{id}" : "",
    ...(form && { consumes: [at === "Multipart" ? multipart : urlEncoded] }),
    parameters: at === "Multipart" ? [parameter, file] : [parameter],
  };
}

function values(input: Input) {
  if (isNested(input)) {
    return [
      ["a,", "b/"],
      ["c|", "d&"],
    ];
  }

  return input === "Flat" ? ["a,", "b/"] : [];
}

function argument({ at, input }: Example) {
  const id = values(input);

  if (at === "Multipart") {
    return { body: { id, upload } };
  }

  if (at === "UrlEncoded") {
    return { body: { id } };
  }

  return { [at === "header" ? "headers" : at]: { id } };
}

function rejection({ at, format, input }: Example) {
  const empty = input === "RequiredEmpty" || input === "OptionalEmpty";

  if (empty && at === "Multipart" && format === "multi") {
    return { reason: "Expected at least one multipart value for id" };
  }

  if (input !== "RequiredEmpty") {
    return {};
  }

  if (at === "Multipart" || at === "UrlEncoded") {
    return {
      reason: "Invalid request body",
      inspect: validationIssues(invalidType("array", "id")),
    };
  }

  return { reason: `Missing ${at} parameter id` };
}

// Index all recognisable byte sequences without consulting the declaration.
// In particular an implicit CSV and an explicit CSV have the same observation.
const separators = {
  Comma: ",",
  Space: " ",
  Tab: "\t",
  Pipe: "|",
  EncodedComma: "%2C",
  EncodedSpace: "%20",
  FormSpace: "+",
  EncodedTab: "%09",
  EncodedPipe: "%7C",
};

const absent = {
  data: "Absent",
  fields: 0,
  inner: "AbsentSeparator",
  outer: "AbsentSeparator",
};

const dictionary = new Map([["[]", absent]]);

function indexPairs(data: string, a: string, b: string, c: string, d: string) {
  function add(inner: string, first: string, second: string) {
    dictionary.set(JSON.stringify([first, second]), {
      data,
      inner,
      outer: "AbsentSeparator",
      fields: 2,
    });

    for (const [outer, separator] of Object.entries(separators)) {
      dictionary.set(JSON.stringify([first + separator + second]), {
        data,
        inner,
        outer,
        fields: 1,
      });
    }
  }

  add("AbsentSeparator", a, b);

  for (const [inner, separator] of Object.entries(separators)) {
    add(inner, a + separator + b, c + separator + d);
  }
}

indexPairs("Literal", "a,", "b/", "c|", "d&");

indexPairs("Escaped", "a%2C", "b%2F", "c%7C", "d%26");

function named(fields: string) {
  if (!fields) {
    return [];
  }

  return fields.split("&").map((field) => {
    expect(field).toMatch(/^id=/u);

    return field.slice(3);
  });
}

async function multipartValues(request: Request) {
  const fields = await parts(request);
  const files = fields.filter((part) => part.name === "upload");
  expect(files).toHaveLength(1);
  const [part] = files;
  assert.isDefined(part);
  expect(part.headers["content-disposition"]).toBe(
    'form-data; name="upload"; filename="sample.bin"'
  );
  expect(part.filename).toBe(upload.name);
  expect(part.headers["content-type"]).toBe(upload.type);
  expect(part.bytes).toStrictEqual(bytes);

  return fields
    .filter((field) => field !== part)
    .map((field) => {
      expect(field.headers["content-disposition"]).toBe('form-data; name="id"');
      expect(field.headers["content-type"]).toBeUndefined();

      return Buffer.from(field.bytes).toString("latin1");
    });
}

async function observe(request: Request, at: Location, index: number) {
  const base = `https://wire.test/op${index}`;
  const header = request.headers.get("id");
  const media = request.headers.get("Content-Type");

  if (at !== "header") {
    assert.isNull(header);
  }

  if (at !== "Multipart" && at !== "UrlEncoded") {
    assert.isNull(media);
    assert.isNull(request.body);
  }

  if (at === "path") {
    assert.isTrue(request.url.startsWith(`${base}/`));

    return [request.url.slice(base.length + 1)];
  }

  if (at === "query" && request.url !== base) {
    assert.isTrue(request.url.startsWith(`${base}?id=`));

    return named(request.url.slice(base.length + 1));
  }

  expect(request.url).toBe(base);

  if (at === "Multipart") {
    return await multipartValues(request);
  }

  if (at === "UrlEncoded") {
    assert.strictEqual(media, urlEncoded);

    return named(Buffer.from(await request.arrayBuffer()).toString("latin1"));
  }

  return header === null ? [] : [header];
}

const initial = {
  example: { at: "path", format: "Default", input: "Flat" },
  hooks: "Ready",
  wire: absent,
};

describe("Swagger 2.0 collectionFormat", () => {
  it(
    "covers every Parameter and Items combination on the wire",
    { timeout: 60_000 },
    async () => {
      const cases = [...examples()];
      expect(cases.filter(({ input }) => input === "Flat")).toHaveLength(28);
      expect(cases.filter(({ input }) => isNested(input))).toHaveLength(140);
      expect(cases).toHaveLength(219);
      const { send, check } = await modelTransport("2.0", cases.map(operation));
      const calls = ['const upload = new File([], "sample.bin");'];

      const events: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      for (const [index, example] of cases.entries()) {
        const { at } = example;
        const { reason, inspect } = rejection(example);

        const args = argument(example);

        const { request, hooks } = await send(index, args, reason, inspect);

        expect(hooks).toBe(request ? "authorize,fetch" : "");

        const input =
          at === "Multipart"
            ? `{body: {upload, id: ${JSON.stringify(values(example.input))}}}`
            : JSON.stringify(args);

        calls.push(
          call(
            `wire.op${index}`,
            input,
            request ? undefined : [2322, at === "Multipart" ? "id" : '"id"']
          )
        );
        const fields = request ? await observe(request, at, index) : [];
        const wire = dictionary.get(JSON.stringify(fields));

        if (!wire) {
          throw new Error(
            `Unrecognised collection ${JSON.stringify({ ...example, fields })}`
          );
        }

        const state = {
          example,
          hooks: request ? "AuthorizeFetch" : "Rejected",
          wire,
        };

        events.push(
          { action: "run", args: [example], state },
          { action: "reset", args: [], state: initial }
        );
      }

      await expect(checkAllTransitions("collections", events)).resolves.toBe(
        438
      );
      await check(calls.join("\n"));
    }
  );
});
