import { describe, expect, it } from "vitest";

import { writeFiles } from "../../src/index.ts";
import type { JsonValue } from "../../src/ir.ts";
import { transport } from "../conformance/transport.ts";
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

describe("Encoded uploads", () => {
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

      const body = new Underreported(["é"]);
      await expect(send(0, { body })).resolves.toStrictEqual({ hooks: "" });
      await expect(send(1, { body: { file: body } })).resolves.toStrictEqual({
        hooks: "",
      });
      await expect(send(2, { body: "YQ==" })).resolves.toStrictEqual({
        hooks: "",
      });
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
        "/text": upload("text", {
          "image/png": { schema: { ...value, type: "string" } },
        }),
        "/data": upload("data", { "application/json": { schema: value } }),
      },
      components: { schemas: { Value: { maxLength: 2 } } },
    });

    await expect(
      consumerDiagnostics(
        await pets({ source }),
        `
          type Raw = Assert<Equal<api.ImageInput["body"], Blob>>;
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
      await writeFiles(await pets({ source }), { directory });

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
