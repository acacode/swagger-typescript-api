import { describe, expect, it } from "vitest";

import { writeFiles } from "../../src/index.ts";
import type { JsonValue } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
import { runExample } from "./process.ts";

const upload = (operationId: string, content: JsonValue) => ({
  operationId,
  tags: ["files"],
  requestBody: { required: true, content },
  responses: { "204": { description: "Uploaded" } },
});

const binary = (openapi: string) =>
  openapi === "3.0.4" ? { type: "string", format: "binary" } : {};

const generate = async (openapi: string) =>
  await pets({
    source: doc({
      openapi,
      components: {
        securitySchemes: {
          key: { type: "apiKey", in: "header", name: "X-Key" },
        },
      },
      security: [{ key: [] }],
      paths: {
        "/image": { post: upload("image", { "image/*": {} }) },
        "/parts": {
          post: upload("parts", {
            "multipart/form-data": {
              schema: {
                type: "object",
                properties: {
                  bare: binary(openapi),
                  image: binary(openapi),
                  png: binary(openapi),
                },
              },
              encoding: {
                image: { contentType: "image/*" },
                png: { contentType: "image/png" },
              },
            },
          }),
        },
        "/file": {
          post: upload("file", {
            "*/*": {},
            "image/*": { schema: { type: "string", format: "binary" } },
            "application/*": { schema: { type: "string" } },
            "application/json": { schema: { type: "integer" } },
            "application/json;v=2": { schema: { type: "boolean" } },
          }),
        },
      },
    }),
  });

describe("Request media ranges", () => {
  it("accepts a concrete type or an inferred Blob for a single range", async () => {
    await expect(
      consumerDiagnostics(
        await generate("3.1.2"),
        `
          const implicit: api.ImageInput = { body: new Blob() };
          const explicit: api.ImageInput = { contentType: "image/png", body: new Blob() };
          const selected: api.FileInput = { contentType: "video/mp4", body: new Blob() };
          type WrongGroup = Assert<Equal<{ contentType: "text/plain", body: Blob } extends api.ImageInput ? true : false, false>>;
          type MissingType = Assert<Equal<{ body: Blob } extends api.FileInput ? true : false, false>>;
        `
      )
    ).resolves.toStrictEqual([]);
  });

  it.each(["3.0.4", "3.1.2"])(
    "sends concrete headers and validates the most specific %s representation",
    async (version) => {
      const directory = await temporaryClientDirectory();
      await writeFiles(await generate(version), { directory });

      const { stdout } = await runExample(
        directory,
        `
          import assert from "node:assert/strict";
          import { createClient } from "./index.ts";
          const sent = [];
          let authorised = 0;
          const { image, file } = createClient({
            baseUrl: "https://files.example",
            authorize() {
              authorised++;
              return { key: { headers: { "X-Key": "secret" } } };
            },
            async fetch(request) {
              sent.push([request.headers.get("Content-Type"), await request.text()]);
              return new Response(null, { status: 204 });
            },
          }).files;
          const body = new Blob(["PNG"], { type: "image/png" });
          await image({ body });
          assert.deepEqual(sent[0], ["image/png", "PNG"]);
          await image({ body: new Blob(["JPEG"]), contentType: "image/jpeg" });
          await file({ body, contentType: "image/png" });
          await file({ body: "raw", contentType: "text/plain" });
          await file({ body: "text", contentType: "application/report+json" });
          await file({ body: 3, contentType: "application/json" });
          const versioned = 'Application/JSON; charset=utf-8; note="a,b\\\\";v=1"; V="2"';
          await file({ body: false, contentType: versioned });
          assert.deepEqual(sent, [
            ["image/png", "PNG"],
            ["image/jpeg", "JPEG"],
            ["image/png", "PNG"],
            ["text/plain", "raw"],
            ["application/report+json", '"text"'],
            ["application/json", "3"],
            [versioned, "false"],
          ]);

          for (const contentType of [
            "text/plain", "image/*", "*/*", "image/", "image/a/b", "image/p ng",
            "image/png;bad", "image/png, text/plain", 'image/png;v="unclosed', null,
          ]) {
            await assert.rejects(image({ body, contentType }), TypeError);
          }
          await assert.rejects(image({ body: new Blob() }), TypeError);
          await assert.rejects(image({ body: new Blob([], { type: "text/plain" }) }), TypeError);
          await assert.rejects(file({ body }), TypeError);
          await assert.rejects(file({ body: "text", contentType: "image/png" }), TypeError);
          await assert.rejects(file({ body: "text", contentType: "application/json" }), TypeError);
          await assert.rejects(file({ body: 3, contentType: versioned }), TypeError);
          for (const contentType of ["application/json;V=1;v=2", "application/json;v=2;v=2"]) {
            await assert.rejects(file({ body: true, contentType }), TypeError);
          }
          await assert.rejects(file({ body: {}, contentType: "text/plain" }), TypeError);
          assert.equal(authorised, 7);
          console.log(sent.length);
        `
      );

      expect(stdout.trim()).toBe("7");
    }
  );

  it.each(["3.0.4", "3.1.2"])(
    "requires concrete file types before authorisation in %s",
    async (version) => {
      const directory = await temporaryClientDirectory();
      await writeFiles(await generate(version), { directory });

      const { stdout } = await runExample(
        directory,
        `
          import assert from "node:assert/strict";
          import { createClient } from "./index.ts";
          const events = [];
          const { parts } = createClient({
            baseUrl: "https://files.example",
            authorize() {
              events.push("auth");
              return { key: { headers: { "X-Key": "secret" } } };
            },
            async fetch(request) {
              const data = await request.formData();
              events.push(data.get("image")?.type, data.get("png")?.type, data.get("bare")?.type);
              return new Response(null, { status: 204 });
            },
          }).files;
          const blob = type => new Blob(["bytes"], { type });
          await parts({ body: { image: blob("image/jpeg"), png: blob(""), bare: blob("") } });
          console.log(events.join(","));
          events.length = 0;
          for (const name of ["bare", "image", "png"]) {
            for (const type of ["image/*", "image/", "image/png;bad", "image/png;v=1;V=2"]) {
              await assert.rejects(parts({ body: { [name]: blob(type) } }), TypeError);
            }
          }
          assert.deepEqual(events, []);
        `
      );

      expect(stdout.trim()).toBe(
        "auth,image/jpeg,image/png,application/octet-stream"
      );
    }
  );
});
