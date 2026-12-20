import { assert, describe, expect, it } from "vitest";

import * as Sta from "../../src/index.ts";
import type { JsonValue, Raw } from "../../src/ir.ts";
import {
  validationIssues,
  invalidType,
  objectUnion,
} from "../conformance/issues.ts";
import { parts, transport } from "../conformance/transport.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
import { runExample } from "./process.ts";

const upload = (operationId: string, content: JsonValue) => ({
  post: {
    operationId,
    tags: ["files"],
    requestBody: { required: true, content },
    responses: { "204": { description: "Uploaded" } },
  },
});

const branch = (key: "then" | "else", layer: Raw) => ({ [key]: layer });

function conditionalUpload(x: Raw, fallback: Raw, contentType: string) {
  const schema = {
    type: "object",
    properties: { flag: { type: "boolean" } },
    required: ["x"],
    if: { required: ["flag"] },
    ...branch("then", { properties: { x } }),
    ...fallback,
  };

  const encoding = { x: { contentType } };
  const content = { "multipart/form-data": { schema, encoding } };

  return { requestBody: { required: true, content } };
}

type UploadItem = File | string;

const dependent = (x: Raw) => ({
  dependentSchemas: { off: { properties: { x } } },
});

describe("Encoded uploads", () => {
  it.each(["3.1.2", "3.2.1"] as const)(
    "sends binary identity parts without a transfer header in %s",
    async (version) => {
      const file = { type: "string", contentEncoding: "binary", maxLength: 2 };

      const schema = {
        type: "object",
        required: ["file", "files"],
        properties: {
          file,
          files: { type: "array", items: { allOf: [file] } },
        },
      };

      const encoding = { files: { contentType: "image/*" } };
      const content = { "multipart/form-data": { schema, encoding } };

      const send = await transport(version, [
        { requestBody: { required: true, content } },
      ]);

      const bytes = Uint8Array.of(0xff, 0);
      const item = new File([bytes], "sample.png", { type: "image/png" });
      const body = { file: new Blob([bytes]), files: [item, item] };
      const { request } = await send(0, { body });
      assert.isDefined(request);
      const fields = await parts(request);
      expect(
        fields.map((part) => [
          part.name,
          part.filename,
          part.headers["content-type"],
          part.headers["content-transfer-encoding"],
          part.bytes,
        ])
      ).toStrictEqual([
        ["file", "blob", "application/octet-stream", undefined, bytes],
        ["files", "sample.png", "image/png", undefined, bytes],
        ["files", "sample.png", "image/png", undefined, bytes],
      ]);

      const lengthIssue = { code: "custom" as const, path: ["file"] };

      const invalid = [
        ["text", validationIssues(invalidType("Blob", "file"), lengthIssue)],
        [new Blob(["abc"]), validationIssues(lengthIssue)],
      ] as const;

      for (const [value, inspect] of invalid) {
        await expect(
          send(
            0,
            { body: { ...body, file: value } },
            "Invalid request body",
            inspect
          )
        ).resolves.toStrictEqual({ hooks: "" });
      }

      await expect(
        send(
          0,
          { body: { ...body, files: [new Blob([], { type: "text/plain" })] } },
          "Expected a file of type image/* for files"
        )
      ).resolves.toStrictEqual({ hooks: "" });
    }
  );

  it("keeps a binary transfer local to multipart uses of a shared string", async () => {
    const schema = {
      type: "object",
      required: ["data"],
      properties: { data: { $ref: "#/components/schemas/Data" } },
    };

    const source = doc({
      openapi: "3.1.0",
      components: {
        schemas: { Data: { type: "string", contentEncoding: "binary" } },
      },
      paths: {
        "/files": upload("submit", {
          "application/json": { schema },
          "multipart/form-data": { schema },
        }),
      },
    });

    await expect(
      consumerDiagnostics(
        await pets({ source }),
        `
          const json: api.SubmitInput = {contentType: "application/json", body: {data: "text"}};
          const file: api.SubmitInput = {contentType: "multipart/form-data", body: {data: new Blob()}};
          const /*TS2322*/bad/*end*/: api.SubmitInput = {contentType: "multipart/form-data", body: {data: "text"}};
        `
      )
    ).resolves.toStrictEqual([]);
  });

  it.each(["text/plain", "application/vnd.parts+json"])(
    "encodes unrestricted %s fields independently of inactive declarations",
    async (type) => {
      const text = { type: "string" };
      const file = {};

      const send = await transport("3.1.2", [
        conditionalUpload(text, {}, type),
        conditionalUpload(file, {}, type),
        conditionalUpload(text, dependent(file), type),
        conditionalUpload(file, dependent(text), type),
        conditionalUpload(
          { type: "array", items: file },
          { additionalProperties: true },
          type
        ),
      ]);

      const observe = async (index: number, x: UploadItem | UploadItem[]) => {
        const { request } = await send(index, { body: { x } });
        assert.isDefined(request);
        const fields = await parts(request);

        return fields.map((part) => [
          part.name,
          part.filename,
          part.headers["content-type"],
          part.text,
        ]);
      };

      const plain = type === "text/plain";
      const raw = new File(["[ 17 ]"], "raw.txt");
      const bytes = ["x", "raw.txt", type, "[ 17 ]"];

      const scalar = [
        "x",
        undefined,
        plain ? undefined : type,
        plain ? "hi" : '"hi"',
      ];

      for (const index of [0, 1, 2, 3, 4]) {
        await expect(observe(index, "hi")).resolves.toStrictEqual([scalar]);
        await expect(observe(index, raw)).resolves.toStrictEqual([bytes]);

        let reads = 0;
        const items = [raw, "hi"];

        Object.defineProperty(items, "1", {
          get() {
            reads += 1;

            return "hi";
          },
        });

        await expect(observe(index, items)).resolves.toStrictEqual([
          bytes,
          scalar,
        ]);
        expect(reads).toBe(1);
      }
    }
  );

  it("requires a matching file for an unrestricted field with a non-text encoding", async () => {
    const types = [
      "image/*",
      "text/plain; charset=latin1",
      "application/json, text/plain",
      "application/json; charset=latin1",
    ];

    const send = await transport(
      "3.1.2",
      types.map((type) =>
        conditionalUpload({}, { unevaluatedProperties: true }, type)
      )
    );

    for (const index of types.keys()) {
      await expect(
        send(index, { body: { x: "hi" } }, "Expected a file for x")
      ).resolves.toStrictEqual({ hooks: "" });
    }
  });

  it("applies the named encoding to repeated fields selected by a fallback", async () => {
    const strings = { type: "array", items: { type: "string" } };
    const type = "application/vnd.parts+json";

    const rules = [
      { else: { properties: { x: strings } } },
      { else: { additionalProperties: strings } },
      { else: { unevaluatedProperties: strings } },
      { unevaluatedProperties: strings },
    ];

    const send = await transport(
      "3.1.2",
      rules.map((rule) => conditionalUpload({}, rule, type))
    );

    for (const index of rules.keys()) {
      const { request } = await send(index, { body: { x: ["a", "b"] } });
      assert.isDefined(request, JSON.stringify(rules[index]));
      const fields = await parts(request);
      expect(
        fields.map((part) => [
          part.name,
          part.filename,
          part.headers["content-type"],
          part.text,
        ])
      ).toStrictEqual([
        ["x", undefined, type, '"a"'],
        ["x", undefined, type, '"b"'],
      ]);

      const file = new File(['"a"'], "value.json", { type });
      const selected = await send(index, { body: { flag: true, x: file } });
      assert.isDefined(selected.request);
      const active = await parts(selected.request);
      expect(
        active.map((part) => [part.name, part.filename, part.text])
      ).toStrictEqual([
        ["flag", undefined, "true"],
        ["x", "value.json", '"a"'],
      ]);

      const body = { flag: true, x: ["a", "b"] };
      await expect(
        send(
          index,
          { body },
          "Invalid request body",
          validationIssues(objectUnion(invalidType("Blob", "x")))
        )
      ).resolves.toStrictEqual({ hooks: "" });
    }
  });

  it("checks the media type only for the selected file or text field", async () => {
    const type = "image/png";
    const rule = { else: { patternProperties: { "^x$": { type: "string" } } } };
    const send = await transport("3.1.2", [conditionalUpload({}, rule, type)]);
    const x = new File([new Uint8Array([0, 255])], "x.png", { type });
    const { request } = await send(0, { body: { flag: true, x } });
    assert.isDefined(request);
    const fields = await parts(request);
    expect(fields.at(-1)?.filename).toBe("x.png");

    await expect(
      send(0, { body: { x: "hi" } }, "Unsupported multipart encoding for x")
    ).resolves.toStrictEqual({ hooks: "" });

    const body = { flag: true, x: new Blob([], { type: "text/plain" }) };

    await expect(
      send(0, { body }, `Expected a file of type ${type} for x`)
    ).resolves.toStrictEqual({ hooks: "" });
  });

  it.each(["3.0.4", "3.1.2"] as const)(
    "measures the underlying Blob and keeps encoded %s strings as text",
    async (version) => {
      const raw =
        version === "3.0.4" ? { type: "string", format: "binary" } : {};

      const encoded =
        version === "3.0.4"
          ? { format: "byte" }
          : { contentEncoding: "base64" };

      const file = { ...raw, maxLength: 1 };
      const form = { type: "object", properties: { file } };
      const text = { type: "string", maxLength: 1 };

      const send = await transport(version, [
        { requestBody: { content: { "image/png": { schema: file } } } },
        {
          requestBody: { content: { "multipart/form-data": { schema: form } } },
        },
        {
          requestBody: {
            content: {
              "application/json": { schema: { ...text, ...encoded } },
            },
          },
        },
        { requestBody: { content: { "text/plain": { schema: text } } } },
      ]);

      class Underreported extends Blob {
        override get size() {
          return super.size - 1;
        }
      }

      const fileValue = new Underreported(["é"]);

      const encodedLength = {
        code: "too_big" as const,
        origin: "string",
        maximum: 1,
        inclusive: true,
        path: [],
      };

      const invalid = [
        [fileValue, validationIssues({ code: "custom", path: [] })],
        [
          { file: fileValue },
          validationIssues({ code: "custom", path: ["file"] }),
        ],
        ["YQ==", validationIssues(encodedLength)],
      ] as const;

      for (const [index, [body, inspect]] of invalid.entries()) {
        await expect(
          send(index, { body }, "Invalid request body", inspect)
        ).resolves.toStrictEqual({ hooks: "" });
      }

      const { request } = await send(3, { body: "é" });
      await expect(request?.text()).resolves.toBe("é");
    }
  );

  it("keeps untyped binary and typed string projections distinct in OpenAPI 3.1", async () => {
    const value = { $ref: "#/components/schemas/Value" };

    const source = doc({
      openapi: "3.1.2",
      paths: {
        "/image": upload("image", { "image/png": { schema: value } }),
        "/empty": upload("empty", { "image/png": { schema: {} } }),
        "/raw": upload("raw", { "application/octet-stream": {} }),
        "/any": upload("anyFile", { "application/pdf": { schema: true } }),
        "/named": upload("named", {
          "image/png": { schema: { $ref: "#/components/schemas/File" } },
        }),
        "/text": upload("text", {
          "image/png": { schema: { ...value, type: "string" } },
        }),
        "/data": upload("data", { "application/json": { schema: value } }),
      },
      components: {
        schemas: { Value: { maxLength: 2 }, File: { description: "Image" } },
      },
    });

    await expect(
      consumerDiagnostics(
        await pets({ source }),
        `
          type Raw = Assert<Equal<api.ImageInput["body"], Blob>>;
          type Empty = Assert<Equal<api.EmptyInput["body"], Blob>>;
          type Omitted = Assert<Equal<api.RawInput["body"], Blob>>;
          type AnyFile = Assert<Equal<api.AnyFileInput["body"], Blob>>;
          type Named = Assert<Equal<api.NamedInput["body"], Blob>>;
          const file: api.EmptyInput = { body: new Blob() };
          // Raw bytes require a Blob even without a size limit.
          const invalid: api.EmptyInput = { /*TS2322*/body/*end*/: "text" };
          type Text = Assert<Equal<api.TextInput["body"], string>>;
          const data: api.DataInput = { body: 123 };
        `
      )
    ).resolves.toStrictEqual([]);
  });

  it.each(["3.0.4", "3.1.2"])(
    "preserves raw bytes and multipart parameters in OpenAPI %s",
    async (openapi) => {
      const form = {
        schema: { type: "object", properties: { id: { type: "string" } } },
      };

      const source = doc({
        openapi,
        components: {
          securitySchemes: {
            key: { type: "apiKey", in: "header", name: "X-Key" },
          },
        },
        security: [{ key: [] }],
        paths: {
          "/raw": upload("raw", { "*/*": {} }),
          "/json": upload("jsonBody", { "application/json": {} }),
          "/mixed": upload("mixed", { "*/*": {}, "application/json": {} }),
          "/versioned": upload("versioned", {
            "multipart/form-data;v=2": form,
          }),
          "/typed": upload("typed", {
            "*/*": {},
            "application/json": form,
            "application/x-www-form-urlencoded": form,
            "multipart/form-data": form,
          }),
        },
      });

      const directory = await temporaryClientDirectory();
      await Sta.write(await pets({ source }), { directory });

      const { stdout } = await runExample(
        directory,
        `
          import assert from "node:assert/strict";
          import { MIMEType } from "node:util";
          import { createClient } from "./index.ts";
          const sent = [];
          let authorised = 0;
          const { raw, typed, versioned, jsonBody, mixed } = createClient({
            baseUrl: "https://files.example",
            authorize() {
              authorised++;
              return { key: { headers: { "X-Key": "secret" } } };
            },
            async fetch(request) {
              sent.push(request);
              return new Response(null, { status: 204 });
            },
          }).files;
          const url = "application/x-www-form-urlencoded";
          const multi = "multipart/form-data";
          const json = "application/json";
          for (const [type, data] of [
            [url, "a=b&a=c"],
            [json, '{ "id": 1 }'],
            [multi + "; boundary=raw", "--raw--"],
          ]) {
            await raw({ body: new Blob([data], { type }) });
            const request = sent.pop();
            assert.equal(request.headers.get("Content-Type"), type);
            assert.equal(await request.text(), data);
          }
          await raw({ body: new URLSearchParams("a=b&a=c"), contentType: url });
          assert.equal(await sent.pop().text(), "a=b&a=c");

          const body = { id: "hello" };
          await versioned({ body });
          await typed({ body, contentType: multi + "; v=2" });
          for (const request of sent) {
            const { params } = new MIMEType(request.headers.get("Content-Type"));
            assert.equal(params.get("v"), "2");
            assert.equal((await request.formData()).get("id"), "hello");
          }
          for (const body of [new Blob(), new URLSearchParams(), new FormData()]) {
            for (const contentType of [url, multi, json]) {
              await assert.rejects(typed({ body, contentType }), TypeError);
            }
          }
          await assert.rejects(raw({ body: { file: new Blob() }, contentType: json }), TypeError);
          const encoded = new Blob(["invalid"], { type: json });
          await assert.rejects(jsonBody({ body: encoded }), TypeError);
          await assert.rejects(mixed({ body: encoded, contentType: json }), TypeError);
          await assert.rejects(raw({ body: new FormData(), contentType: url }), TypeError);
          await assert.rejects(typed({ body, contentType: multi + "; Boundary=wrong" }), TypeError);
          console.log(authorised);
          assert.equal(sent.length, 2);
        `
      );

      expect(stdout.trim()).toBe("6");
    }
  );
});
