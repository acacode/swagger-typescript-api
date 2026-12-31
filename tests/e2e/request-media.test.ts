import { assert, describe, expect, it } from "vitest";

import * as Sta from "../../src/index.ts";
import type { JsonValue } from "../../src/ir.ts";
import { parts, transport } from "../conformance/transport.ts";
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

const generate = async (openapi: string, client = true) =>
  await pets({
    client,
    source: doc({
      openapi,
      components: {
        schemas: { Lowercase: { type: "string" } },
        securitySchemes: {
          key: { type: "apiKey", in: "header", name: "X-Key" },
        },
      },
      security: [{ key: [] }],
      paths: {
        "/odd": { post: upload("odd", { "x%|`/*": {} }) },
        "/image": { post: upload("image", { "image/*": {} }) },
        "/versioned": { post: upload("versioned", { "image/*;v=1": {} }) },
        "/anyVersion": { post: upload("anyVersion", { "*/*;v=1": {} }) },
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
  it.each([true, false])(
    "requires a concrete media type and the parameters of the range (client: %s)",
    async (client) => {
      const issues = await consumerDiagnostics(
        await generate("3.1.2", client),
        `
          type Model = Assert<Equal<api.Lowercase, string>>;
          type Unspecified = /*TS2314*/api.FileInput/*end*/;
          type UnspecifiedGroup = /*TS2314*/api.ImageInput/*end*/;
          type Widened = Assert<Equal<api.FileInput<string>, never>>;
          const parts: api.PartsInput = { body: {} };
          type Upload<M extends string> = { contentType: M; body: Blob };
          type Versioned<M extends string> = Upload<M> extends api.VersionedInput<M> ? true : false;
          type Image<M extends string> = Upload<M> extends api.ImageInput<M> ? true : false;
          type Valid = Assert<Versioned<"image/png;v=1">>;
          type Extra = Assert<Versioned<"image/png; v=1;note=x">>;
          type Missing = Assert<Equal<Versioned<"image/png">, false>>;
          type Wrong = Assert<Equal<Versioned<"image/png;v=2">, false>>;
          type Empty = Assert<Equal<Image<"image/">, false>>;
          type Wildcard = Assert<Equal<Image<"image/*">, false>>;
          type WildcardWithParams = Assert<Equal<Versioned<"image/*;v=1">, false>>;
          ${
            client
              ? `
            const { versioned } = api.createClient().files;
            const body = new Blob([], { type: "image/png;v=1" });
            versioned({ body });
            const explicit: api.VersionedInput<"image/png;v=1"> = { contentType: "image/png;v=1", body };
            versioned(explicit);
            declare const stored: api.VersionedInput<"image/png;v=1" | "image/jpeg;v=1">;
            versioned(stored);
            versioned({ contentType: 'Image/PNG; note=x; V="1"', body });
            const invalid = { contentType: "image/png", body } as const;
            versioned(/*TS2345*/invalid/*end*/);
          `
              : ""
          }
        `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it("checks both tokens of a concrete request media type", async () => {
    const issues = await consumerDiagnostics(
      await generate("3.1.2"),
      `
        const { anyVersion, file, image } = api.createClient().files;
        const body = new Blob();
        const /*TS2322*/empty/*end*/: api.FileInput<"/png"> = { contentType: "/png", body };
        const /*TS2322*/slash/*end*/: api.FileInput<"image/a/b"> = { contentType: "image/a/b", body };
        const space: api.ImageInput<"image/a b"> = { /*TS2322*/contentType/*end*/: "image/a b", body };
        const group: api.AnyVersionInput<"im age/png;v=1"> = { /*TS2322*/contentType/*end*/: "im age/png;v=1", body };
        const badType = { contentType: "im age/png", body } as const;
        const badSubtype = { contentType: "image/a b", body } as const;
        file(/*TS2345*/badType/*end*/);
        image(/*TS2345*/badSubtype/*end*/);
        type Invalid =
          | "/png" | "image/" | "image/a/b" | "image/*" | "image/p*ng"
          | "im@ge/png" | "image/p:ng" | "image/a b;v=1" | "image/pñg" | "image/K"
          | " image/png" | "image/png " | "image /png" | "image/ png";
        type Rejected = Assert<Equal<api.FileInput<Invalid>, never>>;
        const stored: api.FileInput<"video/mp4"> = { contentType: "video/mp4", body };
        file(stored);
        image(/*TS2345*/stored/*end*/);
        anyVersion(/*TS2345*/stored/*end*/);
        const qualified: api.AnyVersionInput<"video/mp4;v=1"> = { contentType: "video/mp4;v=1", body };
        anyVersion(qualified);
        file(qualified);
        declare const anyFile: api.FileInput<"video/mp4" | "application/json">;
        file(anyFile);
        file({ contentType: 'X-Example/vnd.example+raw ; note="a/b; c"', body });
        image({ contentType: "Image/PNG", body });
        file({ contentType: "application/vnd.example.${"long.".repeat(40)}report+json", body: "ok" });
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks parameter tokens without splitting quoted values", async () => {
    const issues = await consumerDiagnostics(
      await generate("3.1.2"),
      String.raw`
        type Invalid =
          | "image/png;" | "image/png;bad" | "image/png;=1" | "image/png;v="
          | "image/png;v =1" | "image/png;v= 1" | "image/png;v=1 "
          | "image/png;v=1;bad" | "image/png;v=1;V=2" | "image/png;v=a/b"
          | 'image/png;v="unclosed' | 'image/png;v="a"b' | 'image/png;v="a\nb"'
          | 'image/png;v="\u0100"';
        type Rejected = Assert<Equal<api.FileInput<Invalid>, never>>;
        const body = new Blob();
        const { file, versioned } = api.createClient().files;
        const bad = { contentType: "image/png;bad", body } as const;
        file(/*TS2345*/bad/*end*/);
        file({ contentType: 'image/png; title*=a*b; note="caf\u00e9"', body });
        versioned({ contentType: 'image/png;note="a/b; \\"c\\""; V="1"', body });
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("accepts finite media choices and rejects open token patterns", async () => {
    const issues = await consumerDiagnostics(
      await generate("3.1.2"),
      `
        const { file } = api.createClient().files;
        type Vendor = \`application/vnd.\${"example" | "other"}+json\`;
        declare const contentType: Vendor;
        file({ contentType, body: "ok" });
        const vendor: api.FileInput<Vendor> = {
          contentType: "application/vnd.example+json",
          body: "ok",
        };
        file(vendor);
        type Version<T extends number | bigint> = \`application/vnd.v\${T}+json\`;
        declare const numbered: Version<1 | 2>;
        file({ contentType: numbered, body: "ok" });
        type Named = \`application/vnd.\${Lowercase<"V1" | "V2">}+json\`;
        type Accepted<M extends string> =
          { contentType: "application/vnd.v1+json"; body: string } extends api.FileInput<M> ? true : false;
        type Numeric = Assert<Accepted<Version<1 | 2>>>;
        type Integer = Assert<Accepted<Version<1n | 2n>>>;
        type Lower = Assert<Accepted<Named>>;

        type StartsWithP = api.FileInput<\`image/p\${"ng" | "jpeg"}\`>;
        type Accepts<M extends string> = { contentType: M; body: Blob } extends StartsWithP ? true : false;
        type Png = Assert<Accepts<"image/png">>;
        type Jpeg = Assert<Equal<Accepts<"image/jpeg">, false>>;
        type OtherGroup = Assert<Equal<Accepts<"video/xyz">, false>>;
        type Empty = Assert<Equal<Accepts<"image/">, false>>;
        type Other = Exclude<api.ImageInput<"image/png" | "image/jpeg">, { contentType: \`image/p\${string}\` }>;
        type Removed = Assert<Equal<{ contentType: "image/png"; body: Blob } extends Other ? true : false, false>>;

        type Invalid = \`image/*\${string}\` | \`im age/p\${string}\` | \`image//\${string}\`;
        type Rejected = Assert<Equal<api.FileInput<Invalid>, never>>;
        type Open =
          | \`\${string}/png\` | \`image/\${string}\` | \`image/p\${string}\`
          | \`application/vnd.\${Lowercase<string>}+json\` | Version<number> | Version<bigint>;
        type Unchecked = Assert<Equal<api.FileInput<Open>, never>>;
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("keeps the body associated with its media parameters when forwarding stored inputs", async () => {
    const result = await pets({
      source: doc({
        openapi: "3.1.2",
        paths: {
          "/versions": {
            post: upload("versions", {
              "*/*;v=1": { schema: { type: "string" } },
              "*/*;v=2": { schema: { type: "boolean" } },
            }),
          },
        },
      }),
    });

    const issues = await consumerDiagnostics(
      result,
      `
        const { versions } = api.createClient().files;
        type Versions = api.VersionsInput<"text/plain;v=1" | "text/plain;v=2">;
        declare const input: Versions;
        versions(input);
        const v1: Versions = { contentType: "text/plain;v=1", body: "ok" };
        versions(v1);
        type First = Extract<Versions, { contentType: \`\${string};v=1\` }>;
        const selected: First = { contentType: "text/plain;v=1", body: "ok" };
        versions(selected);
        const wrong = { ...v1, body: true };
        versions(/*TS2345*/wrong/*end*/);
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("accepts a concrete type or an inferred Blob for a single range", async () => {
    await expect(
      consumerDiagnostics(
        await generate("3.1.2"),
        `
          const odd: api.OddInput<"x%|\u0060/png"> = { contentType: "x%|\u0060/png", body: new Blob() };
          const implicit: api.ImageInput<"image/png"> = { body: new Blob() };
          const explicit: api.ImageInput<"image/png"> = { contentType: "image/png", body: new Blob() };
          const selected: api.FileInput<"video/mp4"> = { contentType: "video/mp4", body: new Blob() };
          type WrongGroup = Assert<Equal<{ contentType: "text/plain", body: Blob } extends api.ImageInput<"text/plain"> ? true : false, false>>;
          type MissingType = Assert<Equal<{ body: Blob } extends api.FileInput<"video/mp4"> ? true : false, false>>;
        `
      )
    ).resolves.toStrictEqual([]);
  });

  it.each(["3.0.4", "3.1.2"])(
    "sends concrete headers and validates the most specific %s representation",
    async (version) => {
      const directory = await temporaryClientDirectory();
      await Sta.write(await generate(version), { directory });

      const { stdout } = await runExample(
        directory,
        `
          import assert from "node:assert/strict";
          import { createClient } from "./index.ts";
          const sent = [];
          let authorised = 0;
          const { image, file, versioned: sendVersioned } = createClient({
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
          await sendVersioned({ body, contentType: "image/png;v=1" });
          await image({ body: new Blob(["JPEG"]), contentType: "image/jpeg" });
          await file({ body, contentType: "image/png" });
          await file({ body: "raw", contentType: "text/plain" });
          await file({ body: "text", contentType: "application/report+json" });
          await file({ body: 3, contentType: "application/json" });
          const versioned = 'Application/JSON; charset=utf-8; note="a,b\\\\";v=1"; V="2"';
          await file({ body: false, contentType: versioned });
          assert.deepEqual(sent, [
            ["image/png", "PNG"],
            ["image/png;v=1", "PNG"],
            ["image/jpeg", "JPEG"],
            ["image/png", "PNG"],
            ["text/plain", "raw"],
            ["application/report+json", '"text"'],
            ["application/json", "3"],
            [versioned, "false"],
          ]);

          for (const contentType of ["image/png", "image/png;v=2", "image/*;v=1", "image/;v=1"]) {
            await assert.rejects(sendVersioned({ body, contentType }), TypeError);
          }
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
          assert.equal(authorised, 8);
          console.log(sent.length);
        `
      );

      expect(stdout.trim()).toBe("8");
    }
  );

  it.each(["3.0.4", "3.1.2"])(
    "requires concrete file types before authorisation in %s",
    async (version) => {
      const directory = await temporaryClientDirectory();
      await Sta.write(await generate(version), { directory });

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

describe.each(["3.0.4", "3.1.2"] as const)(
  "Request media syntax in %s",
  (openapi) => {
    const content = (
      contentType: string,
      file: JsonValue = binary(openapi)
    ) => ({
      "multipart/form-data": {
        schema: { type: "object", properties: { file } },
        encoding: { file: { contentType } },
      },
    });

    it("checks each ASCII token character, qdtext and quoted-pair before authorisation", async () => {
      const punctuation = "!#$%&'+-.^_\u0060|~";
      const fixed = `application/x${punctuation}`;

      const send = await transport(openapi, [
        { requestBody: { content: { "*/*": {} } } },
        { requestBody: { content: { [fixed]: {} } } },
      ]);

      const body = new Blob(["data"]);
      const declared = await send(1, { body });
      expect(declared.request?.headers.get("Content-Type")).toBe(fixed);

      const check = async (contentType: string, valid: boolean) => {
        const { hooks, request } = await send(
          0,
          { body, contentType },
          valid ? undefined : "Expected a concrete request content type"
        );

        assert.strictEqual(hooks, valid ? "authorize,fetch" : "", contentType);
        expect(request?.headers.get("Content-Type")).toBe(
          valid ? contentType : undefined
        );
        const text = await request?.text();
        expect(text).toBe(valid ? "data" : undefined);
      };

      for (let code = 0; code <= 256; code += 1) {
        const char = String.fromCodePoint(code);
        const token = punctuation.includes(char) || /[A-Za-z0-9]/u.test(char);

        const quoted =
          code === 9 || (code >= 32 && code !== 127 && code <= 255);

        await check(`${char}x/plain`, token);
        await check(`image/a${char}z`, token);
        await check(
          `image/png;v="${char}"`,
          quoted && char !== '"' && char !== "\\"
        );
        await check(`image/png;v="\\${char}"`, quoted);
      }
    });

    it("keeps quoted commas and escaped quotes inside one encoding choice", async () => {
      const type = 'image/png;note="a\\",b\\\\;c";v=""';

      const send = await transport(openapi, [
        { requestBody: { content: content(type) } },
        { requestBody: { content: content(`${type}, image/gif`) } },
      ]);

      for (const [index, mime] of [
        [0, ""],
        [1, type],
        [1, "image/gif"],
      ] as const) {
        const file = new Blob(["bytes"], { type: mime });
        const { request } = await send(index, { body: { file } });
        assert.isDefined(request);
        const fields = await parts(request);
        expect(
          fields.map((part) => [part.headers["content-type"], part.text])
        ).toStrictEqual([[mime || type, "bytes"]]);
      }
    });

    it("accepts case-insensitive charset and representable file alternatives", async () => {
      const text = content("Text/Plain; CHARSET=UTF-8", { type: "string" });
      const choices = "image/png;note=Hi, image/gif";
      const types = content(choices);

      const send = await transport(openapi, [
        { requestBody: { content: text } },
        { requestBody: { content: types } },
      ]);

      for (const [index, value, expected] of [
        [0, "data", "text/plain;charset=utf-8"],
        [1, new Blob(["data"], { type: "image/gif" }), "image/gif"],
      ] as const) {
        const { request } = await send(index, { body: { file: value } });
        assert.isDefined(request);
        const fields = await parts(request);
        expect(
          fields.map((part) => part.headers["content-type"])
        ).toStrictEqual([expected]);
      }

      for (const type of ["", "image/png;note=hi"]) {
        const file = new Blob(["data"], { type });
        await expect(
          send(
            1,
            { body: { file } },
            `Expected a file of type ${choices} for file`
          )
        ).resolves.toStrictEqual({ hooks: "" });
      }
    });

    it.each([
      ["image/png;bad"],
      ["image/png;v=1;V=2"],
      ['image/png;v="a"b'],
      ["image/*x"],
      ["*/png"],
      ["image/png,"],
      ['image/png;note="Hi!"'],
      ["image/*;v=A, image/png;note=Hi"],
      ["text/csv;version=V1", { type: "string" }],
      [
        'application/vnd.a+json;profile="https://example.org/Profiles/Pet"',
        { type: "object" },
      ],
    ] satisfies [string, JsonValue?][])(
      "diagnoses invalid or unsupported encoding %s at its declaration",
      async (...[value, file]) => {
        const source = doc({
          openapi,
          paths: {
            "/upload": { post: upload("upload", content(value, file)) },
          },
        });

        await expect(Sta.generate({ source })).resolves.toMatchObject({
          ok: false,
          diagnostics: [
            {
              code: "INPUT_MULTIPART",
              source: {
                pointer:
                  "/paths/~1upload/post/requestBody/content/multipart~1form-data/encoding/file/contentType",
              },
            },
          ],
        });
      }
    );
  }
);
