import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import * as Sta from "../../src/index.ts";
import type { JsonValue, Raw } from "../../src/ir.ts";
import type {
  ClientOptions,
  Decoded,
  HttpCase,
} from "../../src/runtime/types.ts";
import { compileConsumer, consumerDiagnostics } from "../consumer.ts";
import { doc, fetchModes, generateForMode, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
import { runExample } from "./process.ts";

type Reply = HttpCase<string, number, Decoded<string, unknown>>;

async function downloadReply(
  content: JsonValue,
  response: Response,
  schemas: JsonValue = {}
) {
  const source = doc({
    openapi: "3.1.0",
    components: { schemas },
    paths: {
      "/reports": {
        get: {
          operationId: "download",
          responses: { "200": { description: "Report", content } },
        },
      },
    },
  });

  const directory = await temporaryClientDirectory();
  await Sta.write(await pets({ source }), { directory });

  const { createClient } = await vi.importActual<{
    createClient: (options: ClientOptions) => {
      reports: { download(): Promise<Reply> };
    };
  }>(pathToFileURL(join(directory, "index.ts")).href);

  const client = createClient({
    baseUrl: "https://reports.example",
    fetch: vi.fn<typeof globalThis.fetch>().mockResolvedValue(response),
  });

  return await client.reports.download();
}

async function download(...args: Parameters<typeof downloadReply>) {
  const reply = await downloadReply(...args);

  return reply.body;
}

const binary = { type: "string", format: "binary" };
const object = { type: "object" };

const inherited = {
  type: "object",
  properties: { toString: { type: "string" } },
};

async function rawExchange(schema: JsonValue) {
  const type = "application/octet-stream";
  const content = { [type]: { schema } };

  const source = doc({
    openapi: "3.1.0",
    paths: {
      "/reports": {
        post: {
          operationId: "exchange",
          requestBody: { content },
          responses: { "200": { description: "Echo", content } },
        },
      },
    },
  });

  const directory = await temporaryClientDirectory();
  await Sta.write(await pets({ source }), { directory });

  const { createClient } = await vi.importActual<{
    createClient: (options: ClientOptions) => {
      reports: { exchange: (input: { body?: Blob }) => Promise<Reply> };
    };
  }>(pathToFileURL(join(directory, "index.ts")).href);

  const fetch = vi.fn<typeof globalThis.fetch>(
    async (input, init) =>
      new Response(await new Request(input, init).arrayBuffer(), {
        headers: { "Content-Type": type },
      })
  );

  const { exchange } = createClient({
    baseUrl: "https://reports.example",
    fetch,
  }).reports;

  return { fetch, exchange };
}

const textField = (name: string) => ({
  schema: {
    type: "object",
    properties: { [name]: { type: "string" } },
    required: [name],
  },
});

const rangeReply = (content: Raw) => ({ description: "Report", content });

function rangeSource(openapi: string) {
  const body = { schema: { $ref: "#/components/schemas/Label" } };

  const responses = {
    200: rangeReply({ "image/*": body }),
    201: rangeReply({ "application/*": body }),
    202: rangeReply({ "*/*": body }),
    203: rangeReply({ "text/*": body }),
    206: rangeReply({
      "*/*": body,
      "application/*": { schema: { type: "integer", format: "int64" } },
      "application/json": { schema: { type: "boolean" } },
    }),
    207: rangeReply({ "*/*": { schema: binary } }),
  };

  return doc({
    openapi,
    components: {
      schemas: { Label: { type: "string", maxLength: 4, pattern: "^ok" } },
    },
    paths: { "/reports": { get: { operationId: "download", responses } } },
  });
}

describe.each(fetchModes)("response media ranges (%s)", (mode) => {
  it.each(["3.0.4", "3.1.2", "3.2.1"])(
    "selects the response type and validator by concrete media in %s",
    async (openapi) => {
      const result = await generateForMode(rangeSource(openapi), mode);

      const path = await compileConsumer(
        result,
        `
      type Data<K> = Extract<Extract<api.DownloadResult, { match: K }>["body"], { kind: "decoded" }>["data"];
      type Images = Assert<Equal<Data<"200">, string | Blob>>;
      type Documents = Assert<Equal<Data<"201">, string | Blob>>;
      type Any = Assert<Equal<Data<"202">, string | Blob | FormData>>;
      type Text = Assert<Equal<Data<"203">, string>>;
      type BinaryOnly = Assert<Equal<Data<"207">, Blob>>;
      export async function read(response: Response) {
        const {reports} = api.createClient({baseUrl: "https://example.test", fetch: async () => response});
        return (await reports.download()).body;
      }
    `
      );

      const { read } = await vi.importActual<{
        read: (response: Response) => Promise<Reply["body"]>;
      }>(pathToFileURL(path).href);

      const get = async (status: number, type: string, data: BodyInit) =>
        await read(
          new Response(data, { status, headers: { "content-type": type } })
        );

      const bytes = Uint8Array.of(255, 0, 8);

      for (const [status, range, type] of [
        [200, "image/*", "image/png"],
        [201, "application/*", "application/pdf"],
        [202, "*/*", "audio/mpeg"],
      ] as const) {
        const body = await get(status, type, bytes);
        expect(body).toMatchObject({ kind: "decoded", contentType: range });

        if (body.kind !== "decoded" || !(body.data instanceof Blob)) {
          throw new Error("Expected binary data");
        }

        await expect(body.data.arrayBuffer()).resolves.toStrictEqual(
          bytes.buffer
        );
      }

      const expected = mode === "zod" ? "invalid" : "decoded";

      for (const [status, type, text, expectedBody] of [
        [200, "image/svg+xml", "ok", { kind: "decoded", data: "ok" }],
        [201, "application/foo+json", '"ok"', { kind: "decoded", data: "ok" }],
        [203, "text/plain", "ok", { kind: "decoded", data: "ok" }],
        [
          206,
          "application/json",
          "true",
          { kind: "decoded", contentType: "application/json", data: true },
        ],
        [
          206,
          "application/foo+json",
          "9007199254740993",
          {
            kind: "decoded",
            contentType: "application/*",
            data: 9_007_199_254_740_993n,
          },
        ],
        [200, "image/png", "12345", { kind: expected }],
        [201, "application/json", '"bad"', { kind: expected }],
        [202, "text/plain", "bad", { kind: expected }],
      ] as const) {
        await expect(get(status, type, text)).resolves.toMatchObject(
          expectedBody
        );
      }

      const form = new FormData();
      form.append("name", "Ada");
      const reply = await read(new Response(form, { status: 202 }));
      expect(reply).toMatchObject({ kind: "decoded", contentType: "*/*" });
      const data = reply.kind === "decoded" && reply.data;
      expect(data instanceof FormData && data.get("name")).toBe("Ada");

      const file = await read(new Response(form, { status: 207 }));
      const blob = file.kind === "decoded" ? file.data : undefined;
      expect(blob).toBeInstanceOf(Blob);
    }
  );
});

describe("Response representations", () => {
  it("keeps standalone range contracts independent of Fetch representations", async () => {
    const result = await generateForMode(rangeSource("3.1.2"), "standalone");
    await expect(
      consumerDiagnostics(
        result,
        `
    type Body = Extract<api.DownloadResult,{match:"200"}>["body"];
    type Image = Assert<Equal<Extract<Body,{kind:"decoded"}>["data"],string>>;
  `
      )
    ).resolves.toStrictEqual([]);
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    "validates each Swagger representation (reference=%s, binary first=%s)",
    async (reference, binaryFirst) => {
      const text = { type: "string", minLength: 3 };
      const schema = reference ? { $ref: "#/definitions/Text" } : text;
      const textTypes = ["application/json", "text/plain"];
      const bytes = "application/octet-stream";

      const produces = binaryFirst
        ? [bytes, ...textTypes]
        : [...textTypes, bytes];

      const source = doc({
        swagger: "2.0",
        definitions: { Text: text },
        paths: {
          "/reports": {
            post: {
              operationId: "exchange",
              consumes: produces,
              produces,
              parameters: [
                { name: "value", in: "body", required: true, schema },
              ],
              responses: { "200": { description: "Report", schema } },
            },
          },
        },
      });

      const directory = await temporaryClientDirectory();
      await Sta.write(await pets({ source }), { directory });

      const { stdout } = await runExample(
        directory,
        `
          import assert from "node:assert/strict";
          import { createClient } from "./index.ts";
          const bytes = Uint8Array.of(0, 255);
          const replies = [
            Response.json("report"),
            new Response("report"),
            new Response(bytes, { headers: { "Content-Type": "application/octet-stream" } }),
            Response.json("x"),
          ];
          const { exchange } = createClient({
            baseUrl: "https://reports.example",
            fetch: async () => replies.shift(),
          }).reports;
          for (const contentType of ["application/json", "text/plain"]) {
            await assert.rejects(exchange({ contentType, body: "x" }), /Invalid request body/);
            const { body } = await exchange({ contentType, body: "value" });
            assert.deepEqual(body, { kind: "decoded", contentType, data: "report" });
          }
          const input = { contentType: "text/plain", body: "value" };
          const raw = { contentType: "application/octet-stream", body: new Blob([bytes]) };
          await assert.rejects(exchange({ ...raw, body: "value" }), /Invalid request body/);
          const { body } = await exchange(raw);
          assert.equal(body.kind, "decoded");
          assert.deepEqual(await body.data.arrayBuffer(), bytes.buffer);
          console.log((await exchange(input)).body.kind);
        `
      );

      expect(stdout.trim()).toBe("invalid");
    }
  );

  it("uses Blob for unformatted OpenAPI 3.0 uploads and raw array responses", async () => {
    const type = "application/octet-stream";

    const source = doc({
      openapi: "3.0.4",
      components: {
        schemas: { Values: { type: "array", items: { type: "integer" } } },
      },
      paths: {
        "/reports": {
          post: {
            operationId: "exchange",
            requestBody: {
              required: true,
              content: { [type]: { schema: { type: "string" } } },
            },
            responses: {
              "200": {
                description: "Report",
                content: {
                  [type]: {
                    schema: {
                      allOf: [{ $ref: "#/components/schemas/Values" }],
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    const result = await pets({ source });
    await expect(
      consumerDiagnostics(
        result,
        `
          type Input = Assert<Equal<api.ExchangeInput["body"], Blob>>;
          type Values = Assert<Equal<api.Values, number[]>>;
          function decode({ body }: api.ExchangeResult) {
            if (body.kind === "decoded") body.data satisfies Blob;
          }
        `
      )
    ).resolves.toStrictEqual([]);

    const directory = await temporaryClientDirectory();
    await Sta.write(result, { directory });
    await runExample(
      directory,
      `
        import assert from "node:assert/strict";
        import { createClient } from "./index.ts";
        const { exchange } = createClient({
          baseUrl: "https://reports.example",
          fetch: async request => new Response(await request.arrayBuffer(), { headers: request.headers }),
        }).reports;
        const bytes = Uint8Array.of(0, 255, 26);
        await assert.rejects(exchange({ body: "value" }), /Invalid request body/);
        const { body } = await exchange({ body: new Blob([bytes]) });
        assert.equal(body.kind, "decoded");
        assert.deepEqual(await body.data.arrayBuffer(), bytes.buffer);
      `
    );
  });

  it("preserves nullable scalar mappings and validates raw bytes as Blob", async () => {
    const count = { $ref: "#/components/schemas/Count" };

    const content = {
      "application/octet-stream": {
        schema: { type: "string", nullable: true },
      },
      "image/png": { schema: { allOf: [count] } },
      "application/json": { schema: count },
    };

    const source = doc({
      openapi: "3.0.4",
      components: {
        schemas: { Count: { type: "integer", minimum: 1, nullable: true } },
      },
      paths: {
        "/reports": {
          post: {
            operationId: "exchange",
            requestBody: { required: true, content },
            responses: { "200": { description: "Echo", content } },
          },
        },
      },
    });

    const result = await pets({
      source,
      plugins: [
        {
          name: "files",
          mapScalar({ type, direction, source: location }) {
            return type === "string" && location.pointer.includes("/paths/")
              ? {
                  from: "@app/files",
                  name: direction === "input" ? "Upload" : "Download",
                }
              : undefined;
          },
        },
      ],
    });

    await expect(
      consumerDiagnostics(
        result,
        `
          import type { Upload, Download } from "@app/files";
          type Input<T> = Extract<api.ExchangeInput, { contentType: T }>["body"];
          type Output<T> = Extract<api.ExchangeResult["body"], { kind: "decoded", contentType: T }>["data"];
          type Send = Assert<Equal<Input<"application/octet-stream">, Upload>>;
          type Receive = Assert<Equal<Output<"application/octet-stream">, Download | null>>;
          type Raw = Assert<Equal<Input<"image/png">, Blob>>;
          type Json = Assert<Equal<Output<"application/json">, number | null>>;
        `,
        `declare module "@app/files" {
          export interface Upload extends Blob { upload: true }
          export interface Download extends Blob { download: true }
        }`
      )
    ).resolves.toStrictEqual([]);

    const directory = await temporaryClientDirectory();
    await Sta.write(result, { directory });
    await runExample(
      directory,
      `
        import assert from "node:assert/strict";
        import { createClient } from "./index.ts";
        const { exchange } = createClient({
          baseUrl: "https://reports.example",
          fetch: async request => new Response(await request.arrayBuffer(), { headers: request.headers }),
        }).reports;
        for (const contentType of ["application/octet-stream", "image/png"]) {
          await assert.rejects(exchange({ contentType, body: 1 }), /Invalid request body/);
          await assert.rejects(exchange({ contentType, body: null }), /No request body representation/);
          const { body } = await exchange({ contentType, body: new Blob(["bytes"]) });
          assert.equal(await body.data.text(), "bytes");
        }
        const json = body => exchange({ contentType: "application/json", body });
        await assert.rejects(json(0), /Invalid request body/);
        assert.equal((await json(1)).body.data, 1);
        assert.equal((await json(null)).body.data, null);
      `
    );
  });

  it.each([
    [{ const: "x" }, "const"],
    [{ enum: ["x", "y"] }, "enum"],
    [{ pattern: "^x" }, "pattern"],
    [{ minLength: 1 }, "minLength"],
    [{ not: { const: "x" } }, "not/const"],
    [{ allOf: [{ pattern: "^x" }] }, "allOf/0/pattern"],
  ] satisfies [Raw, string][])(
    "reports incompatible text constraints on a binary upload %j",
    async (constraints, key) => {
      const schema = {
        type: "string",
        contentEncoding: "binary",
        ...constraints,
      };

      const content = {
        "application/octet-stream": {
          schema: { $ref: "#/components/schemas/Data" },
        },
      };

      const source = doc({
        openapi: "3.1.2",
        components: { schemas: { Data: schema } },
        paths: {
          "/upload": {
            post: {
              requestBody: { content },
              responses: { 204: { description: "Done" } },
            },
          },
        },
      });

      await expect(Sta.generate({ source })).resolves.toMatchObject({
        ok: false,
        diagnostics: [
          {
            code: "INPUT_SCHEMA",
            source: { pointer: `/components/schemas/Data/${key}` },
          },
        ],
      });
    }
  );

  it("uses a shared binary string as JSON text and as a raw file in OpenAPI 3.1", async () => {
    const value = { $ref: "#/components/schemas/BinaryText" };

    const content = {
      "application/json": { schema: value },
      "application/report+json": {
        schema: {
          type: "object",
          required: ["data"],
          properties: { data: value },
        },
      },
      "application/octet-stream": {
        schema: { $ref: "#/components/schemas/Attachment" },
      },
      "image/svg+xml": {
        schema: { allOf: [{ type: "string" }, { format: "binary" }] },
      },
      "image/png": { schema: { $ref: "#/components/schemas/Bytes" } },
      "application/pdf": { schema: true },
    };

    const source = doc({
      openapi: "3.1.0",
      components: {
        schemas: {
          BinaryText: { type: "string", format: "binary", minLength: 3 },
          Attachment: { anyOf: [{ allOf: [value] }, { type: "null" }] },
          Bytes: {},
        },
      },
      paths: {
        "/reports": {
          post: {
            operationId: "exchange",
            requestBody: { required: true, content },
            responses: { "200": { description: "Echo", content } },
          },
        },
      },
    });

    const result = await pets({ source });
    await expect(
      consumerDiagnostics(
        result,
        `
          type Text = Assert<Equal<api.BinaryText, string>>;
          type Attachment = Assert<Equal<api.Attachment, string | null>>;
          type Raw = Extract<api.ExchangeInput, { contentType: "application/octet-stream" }>;
          type Upload = Assert<Equal<Raw["body"], Blob>>;
          const root: api.ExchangeInput = { contentType: "application/json", body: "data" };
          const nested: api.ExchangeInput = { contentType: "application/report+json", body: { data: "data" } };
          const bytes: api.ExchangeInput = { contentType: "application/octet-stream", body: new Blob() };
          function decode({body}: api.ExchangeResult) {
            if (body.kind !== "decoded") return;
            if (body.contentType === "application/json") body.data satisfies string;
            if (body.contentType === "application/report+json") body.data.data satisfies string;
            if (body.contentType === "application/octet-stream") body.data satisfies Blob | null;
            if (body.contentType === "image/svg+xml") body.data satisfies Blob;
            if (body.contentType === "image/png") body.data satisfies Blob;
            if (body.contentType === "application/pdf") body.data satisfies Blob;
          }
        `
      )
    ).resolves.toStrictEqual([]);

    const directory = await temporaryClientDirectory();
    await Sta.write(result, { directory });
    await runExample(
      directory,
      `
        import assert from "node:assert/strict";
        import {createClient} from "./index.ts";
        let sent = 0;
        const {exchange} = createClient({
          baseUrl: "https://example.test",
          async fetch(request) {
            sent++;
            return new Response(await request.arrayBuffer(), {headers: request.headers});
          },
        }).reports;
        const json = body => exchange({contentType: "application/json", body});
        await assert.rejects(json("x"), TypeError);
        await assert.rejects(json(new Blob()), TypeError);
        assert.equal(sent, 0);
        assert.equal((await json("data")).body.data, "data");
        const body = {data: "data"};
        const nested = await exchange({contentType: "application/report+json", body});
        assert.deepEqual(nested.body.data, body);
        const file = new Blob([Uint8Array.of(0, 255)]);
        for (const contentType of ["application/octet-stream", "image/svg+xml"]) {
          await assert.rejects(exchange({contentType, body: "data"}), TypeError);
          const binary = await exchange({contentType, body: file});
          assert.deepEqual(await binary.body.data.arrayBuffer(), await file.arrayBuffer());
        }
      `
    );
  });

  it.each([
    { ...binary, not: {} },
    { ...binary, allOf: [false] },
    { allOf: [binary, object] },
    { allOf: [binary, inherited] },
    { not: {} },
    { allOf: [object, false] },
    { anyOf: [{ not: {} }] },
    { oneOf: [true, true] },
    false,
  ])("rejects raw requests and responses for %j", async (schema) => {
    const { exchange, fetch } = await rawExchange(schema);

    await expect(exchange({ body: new Blob() })).rejects.toThrow(
      "Invalid request body"
    );
    expect(fetch).not.toHaveBeenCalled();
    const { body } = await exchange({});
    expect(body.kind).toBe("invalid");
  });

  it.each([
    object,
    inherited,
    { type: "integer" },
    { type: "array", items: object },
    { allOf: [{ type: "integer" }] },
    { anyOf: [object] },
    { oneOf: [{ type: "integer" }] },
    { anyOf: [{ type: "array", items: object }, { type: "integer" }] },
  ])(
    "preserves raw responses without allowing Blob as an OpenAPI 3.1 %j input",
    async (schema) => {
      const { exchange, fetch } = await rawExchange(schema);
      await expect(exchange({ body: new Blob() })).rejects.toThrow(
        "Invalid request body"
      );
      expect(fetch).not.toHaveBeenCalled();

      const bytes = Uint8Array.of(0, 255, 26);
      fetch.mockResolvedValueOnce(
        new Response(bytes, {
          headers: { "Content-Type": "application/octet-stream" },
        })
      );
      const { body } = await exchange({});

      if (body.kind !== "decoded" || !(body.data instanceof Blob)) {
        throw new Error("Expected file bytes");
      }

      await expect(body.data.arrayBuffer()).resolves.toStrictEqual(
        bytes.buffer
      );
    }
  );

  it.each([
    { oneOf: [binary, object] },
    { oneOf: [binary, inherited] },
    { ...binary, not: object },
  ])("keeps a file distinct from an object for %j", async (schema) => {
    const { exchange } = await rawExchange(schema);
    const bytes = Uint8Array.of(0, 255, 26);
    const { body } = await exchange({ body: new Blob([bytes]) });

    if (body.kind !== "decoded" || !(body.data instanceof Blob)) {
      throw new Error("Expected file bytes");
    }

    await expect(body.data.arrayBuffer()).resolves.toStrictEqual(bytes.buffer);
  });

  it.each([
    ["image/*", "image/png"],
    ["*/*", "image/png"],
    ["application/*", "application/octet-stream"],
    ["model/gltf-binary", "model/gltf-binary"],
  ])("preserves binary bytes for %s serving %s", async (key, type) => {
    const bytes = Uint8Array.of(137, 80, 78, 71, 0, 255);

    const body = await download(
      { [key]: {} },
      new Response(bytes, { headers: { "Content-Type": type } })
    );

    expect(body).toMatchObject({ kind: "decoded", contentType: key });

    if (body.kind !== "decoded" || !(body.data instanceof Blob)) {
      throw new Error("Expected a Blob");
    }

    await expect(body.data.arrayBuffer()).resolves.toStrictEqual(bytes.buffer);
  });

  it.each(["binary", "file"])(
    "honours SVG format %s while retaining text for ordinary XML",
    async (format) => {
      const headers = { "Content-Type": "image/svg+xml" };
      const xml = '<svg xmlns="http://www.w3.org/2000/svg"/>';

      const body = await download(
        { "image/svg+xml": { schema: { type: "string", format } } },
        new Response(xml, { headers })
      );

      if (body.kind !== "decoded" || !(body.data instanceof Blob)) {
        throw new Error("Expected a binary SVG");
      }

      await expect(body.data.text()).resolves.toBe(xml);

      const text = await download(
        { "image/svg+xml": { schema: { type: "string" } } },
        new Response(xml, { headers })
      );

      expect(text).toMatchObject({ kind: "decoded", data: xml });
    }
  );

  it.each(["application/jwt", "application/ecmascript"])(
    "keeps %s as text",
    async (type) => {
      const body = await download(
        { [type]: { schema: { type: "string" } } },
        new Response("example", { headers: { "Content-Type": type } })
      );

      expect(body).toMatchObject({ kind: "decoded", data: "example" });
    }
  );

  it.each([
    [{ type: "integer" }, "42", 42],
    [{ type: "number" }, "-2.5e1", -25],
    [{ type: "boolean" }, "false", false],
    [{ type: "string" }, "false", "false"],
    [{ type: ["integer", "string"] }, "42", "42"],
    [
      { $ref: "#/components/schemas/Count" },
      "9223372036854775807",
      9_223_372_036_854_775_807n,
    ],
  ] satisfies [JsonValue, string, unknown][])(
    "decodes text for %j from %j",
    async (schema, text, data) => {
      const body = await download(
        { "text/plain": { schema } },
        new Response(text),
        { Count: { type: "integer", format: "int64" } }
      );

      expect(body).toStrictEqual({
        kind: "decoded",
        contentType: "text/plain",
        data,
      });
    }
  );

  it.each([
    [{ type: "integer", minimum: 1 }, "0"],
    [{ type: "integer" }, "3.14"],
    [{ type: "integer" }, ""],
    [{ type: "integer" }, "12x"],
    [{ type: "integer", format: "int64" }, "9223372036854775808"],
    [{ type: "boolean" }, "yes"],
    [{ type: "object" }, "{}"],
    [{ type: "array" }, "[1]"],
  ] satisfies [JsonValue, string][])(
    "rejects text for %j from %j",
    async (schema, text) => {
      const body = await download(
        { "text/plain": { schema } },
        new Response(text)
      );

      expect(body.kind).toBe("invalid");
    }
  );

  it("keeps numeric strings as strings when the media type is JSON", async () => {
    const body = await download(
      { "application/json": { schema: { type: "integer" } } },
      Response.json("42")
    );

    expect(body.kind).toBe("invalid");
  });

  it.each(["text/plain; charset=iso-8859-1", "text/plain", "text/*", "*/*"])(
    "decodes the response charset when %s matches",
    async (key) => {
      const headers = { "Content-Type": 'text/plain; Charset="ISO-8859-1"' };
      const bytes = Uint8Array.of(99, 97, 102, 233);
      const response = new Response(bytes, { headers });
      const content = { [key]: { schema: { type: "string" } } };
      await expect(download(content, response)).resolves.toStrictEqual({
        kind: "decoded",
        contentType: key,
        data: "café",
      });
    }
  );

  it.each([
    'charset="iso-8859-1',
    'charset="iso-8859-1"; charset=utf-8',
    'note="quoted; charset=utf-8"; charset=iso-8859-1',
  ])("recovers the response charset from %s", async (parameters) => {
    const headers = { "Content-Type": `text/plain; ${parameters}` };
    const response = new Response(Uint8Array.of(233), { headers });
    const key = "text/plain; charset=iso-8859-1";

    await expect(download({ [key]: {} }, response)).resolves.toStrictEqual({
      kind: "decoded",
      contentType: key,
      data: "é",
    });
  });

  it.each([
    ["text/plain", Uint8Array.of(195), TypeError],
    [
      'text/plain; note="open; charset=iso-8859-1',
      Uint8Array.of(233),
      TypeError,
    ],
    ["text/plain; charset=unknown-encoding", Uint8Array.of(65), RangeError],
    [
      "application/json; charset=iso-8859-1",
      Uint8Array.of(34, 233, 34),
      TypeError,
    ],
    ["application/problem+json", Uint8Array.of(34, 233, 34), TypeError],
  ] as const)(
    "keeps the HTTP response when decoding %s fails",
    async (type, bytes, error) => {
      const headers = { "Content-Type": type, "X-Trace": "report" };
      const response = new Response(bytes, { headers });
      const reply = await downloadReply({ "*/*": {} }, response);
      expect(reply).toMatchObject({
        status: 200,
        match: "200",
        ok: true,
        body: { kind: "invalid" },
      });
      expect(reply.body.kind === "invalid" && reply.body.cause).toBeInstanceOf(
        error
      );
      expect(reply.headers.get("X-Trace")).toBe("report");
    }
  );

  it("decodes JSON as UTF-8 even with a conflicting charset parameter", async () => {
    const headers = { "Content-Type": "application/json; charset=iso-8859-1" };
    const response = new Response('"café"', { headers });
    await expect(
      download({ "application/json": {} }, response)
    ).resolves.toMatchObject({
      kind: "decoded",
      data: "café",
    });
  });

  it.each(["text/plain", "application/json"])(
    "propagates failures while reading %s",
    async (type) => {
      const cause = new TypeError("Connection lost");

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(cause);
        },
      });

      await expect(
        download(
          { [type]: { schema: { type: "integer" } } },
          new Response(stream, { headers: { "Content-Type": type } })
        )
      ).rejects.toBe(cause);
    }
  );

  it.each(["multipart/*", "*/*"])(
    "keeps the native multipart reader for a response range of %s",
    async (range) => {
      const form = new FormData();
      form.append("item", "first");
      form.append("item", "second");
      const body = await download({ [range]: {} }, new Response(form));
      expect(body).toMatchObject({ kind: "decoded", contentType: range });
      const data = body.kind === "decoded" && body.data;
      expect(data instanceof FormData && data.getAll("item")).toStrictEqual([
        "first",
        "second",
      ]);
    }
  );

  it("validates multipart fields and preserves extra fields in the result", async () => {
    const form = new FormData();
    form.set("text", "A");
    form.set("file", new Blob(["report"]), "report.pdf");
    form.set("extra", "kept");
    form.append("tags", "first");
    form.append("tags", "second");

    const content = {
      "multipart/form-data": {
        schema: {
          type: "object",
          required: ["text", "file"],
          properties: {
            text: { type: "string" },
            file: {},
            tags: { type: "array", items: { type: "string" } },
          },
        },
      },
    };

    await expect(download(content, new Response(form))).resolves.toMatchObject({
      kind: "decoded",
      data: {
        text: "A",
        file: { name: "report.pdf" },
        tags: ["first", "second"],
        extra: "kept",
      },
    });
    form.delete("text");
    await expect(download(content, new Response(form))).resolves.toMatchObject({
      kind: "invalid",
    });
  });

  it("matches media parameters before a generic representation", async () => {
    const content = {
      "application/json": textField("fallback"),
      "application/json;v=1": textField("author"),
      "application/json;v=2": textField("text"),
    };

    const data = { text: "example" };

    const headers = {
      "Content-Type": 'Application/JSON; charset=utf-8; V="2"',
    };

    const body = await download(content, Response.json(data, { headers }));
    expect(body).toStrictEqual({
      kind: "decoded",
      contentType: "application/json;v=2",
      data,
    });
  });

  it("does not treat an unknown version as a declared one", async () => {
    const content = { "application/json;v=1": textField("author") };
    const headers = { "Content-Type": "application/json;v=2" };

    const body = await download(
      content,
      Response.json({ author: "A" }, { headers })
    );

    expect(body.kind).toBe("untyped");
  });
});
