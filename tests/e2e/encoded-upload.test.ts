import { describe, expect, it } from "vitest";

import { writeFiles } from "../../src/index.ts";
import type { JsonValue } from "../../src/ir.ts";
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
