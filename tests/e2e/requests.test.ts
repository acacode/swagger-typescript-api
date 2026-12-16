import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import * as Sta from "../../src/index.ts";
import type { JsonValue, Raw } from "../../src/ir.ts";
import type { ClientOptions, HttpCase } from "../../src/runtime/types.ts";
import { compileConsumer } from "../consumer.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";

type Reply = HttpCase<"204", 204, { kind: "empty" }>;

const form = "application/x-www-form-urlencoded";

async function generate(post: Raw, version = "3.1.2") {
  const source = doc({
    ...(version === "2.0" ? { swagger: version } : { openapi: version }),
    info: { title: "Requests", version: "1" },
    paths: {
      "/items": {
        post: {
          operationId: "submit",
          responses: { 204: { description: "Done" } },
          ...post,
        },
      },
    },
  });

  const directory = await temporaryClientDirectory();
  await Sta.write(await pets({ source }), { directory });

  const { createClient } = await vi.importActual<{
    createClient: (options: ClientOptions) => {
      items: { submit: (input: JsonValue) => Promise<Reply> };
    };
  }>(pathToFileURL(join(directory, "index.ts")).href);

  const sent: string[] = [];
  const urls: string[] = [];
  const applyCookies = vi.fn<NonNullable<ClientOptions["applyCookies"]>>();

  const { submit } = createClient({
    baseUrl: "https://example.test",
    applyCookies,
    async fetch(request) {
      const message = new Request(request);
      urls.push(message.url);
      sent.push(await message.text());

      return new Response(null, { status: 204 });
    },
  }).items;

  return { submit, sent, urls, applyCookies };
}

describe("Request representations", () => {
  it("omits optional nulls and preserves explicit JSON nulls and empty values", async () => {
    const nullable = { type: ["string", "null"] };
    const list = { type: "array", items: nullable };
    const json = { "application/json": { schema: nullable } };

    const parameters = ["query", "cookie"].flatMap((location) => [
      { in: location, name: "omit", schema: nullable },
      { in: location, name: "keep", content: json },
    ]);

    const properties = {
      omit: nullable,
      keep: nullable,
      empty: nullable,
      values: list,
      data: list,
    };

    const schema = { type: "object", properties };

    const encoding = {
      keep: { contentType: "application/json" },
      data: { contentType: "application/json" },
    };

    const content = { [form]: { schema, encoding } };

    const { submit, sent, urls, applyCookies } = await generate({
      parameters,
      requestBody: { content },
    });

    const params = { omit: null, keep: null };
    await submit({
      query: params,
      cookies: params,
      body: { ...params, empty: "", values: [], data: [] },
    });
    await submit({ cookies: { omit: null }, body: { data: [null] } });
    expect(urls).toStrictEqual([
      "https://example.test/items?keep=null",
      "https://example.test/items",
    ]);
    expect(applyCookies).toHaveBeenCalledOnce();
    expect(applyCookies.mock.calls[0]?.[1]).toStrictEqual({ keep: "null" });
    expect(sent).toStrictEqual([
      "keep=null&empty=&data=%5B%5D",
      "data=%5Bnull%5D",
    ]);
  });

  it("rejects nulls in required fields and style-encoded collections before Fetch", async () => {
    const nullable = { type: ["string", "null"] };
    const list = { type: "array", items: nullable };
    const filter = { type: "object", properties: { term: nullable } };

    const schema = {
      type: "object",
      properties: { id: nullable, list, filter },
      allOf: [{ required: ["id"] }],
    };

    const encoding = { filter: { style: "deepObject", explode: true } };
    const content = { [form]: { schema, encoding } };

    const { submit, sent } = await generate({
      parameters: [
        { in: "query", name: "q", schema: nullable, required: true },
        { in: "cookie", name: "c", schema: nullable, required: true },
        { in: "query", name: "values", schema: list },
      ],
      requestBody: { content },
    });

    const params = { query: { q: "" }, cookies: { c: "" } };

    for (const change of [
      { query: { q: null } },
      { cookies: { c: null } },
      { query: { q: "", values: [null] } },
      { body: { id: null } },
      { body: { id: "", list: ["a", null] } },
      { body: { id: "", filter: { term: null } } },
    ]) {
      await expect(submit({ ...params, ...change })).rejects.toThrow(TypeError);
    }

    await submit({ ...params, body: { id: "" } });
    expect(sent).toStrictEqual(["id="]);
  });

  it("requires a name-value pair for each required query and cookie parameter", async () => {
    const integer = { type: "integer" };
    const list = { type: "array", items: integer };
    const filter = { type: "object", properties: { id: integer } };
    const content = { "application/json": { schema: list } };

    const parameters = ["query", "cookie"].flatMap((location) => [
      { in: location, name: "ids", schema: list, required: true },
      { in: location, name: "filter", schema: filter, required: true },
      {
        in: location,
        name: "compact",
        schema: filter,
        required: true,
        explode: false,
      },
      { in: location, name: "data", content, required: true },
      { in: location, name: "optional", schema: list },
      { in: location, name: "unused", schema: filter, explode: false },
    ]);

    const { submit, urls, applyCookies } = await generate({ parameters });

    const values = {
      ids: [0],
      filter: { id: 1 },
      compact: { id: 2 },
      data: [],
      optional: [],
      unused: {},
    };

    const input = { query: values, cookies: values };

    for (const key of ["query", "cookies"]) {
      for (const change of [{ ids: [] }, { filter: {} }, { compact: {} }]) {
        await expect(
          submit({ ...input, [key]: { ...values, ...change } })
        ).rejects.toThrow(TypeError);
      }
    }

    expect(urls).toHaveLength(0);
    expect(applyCookies).not.toHaveBeenCalled();

    await submit(input);
    expect(urls).toStrictEqual([
      "https://example.test/items?ids=0&id=1&compact=id,2&data=%5B%5D",
    ]);
    expect(applyCookies.mock.calls[0]?.[1]).toStrictEqual({
      ids: "0",
      id: "1",
      compact: "id,2",
      data: "[]",
    });
  });

  it.each([form, "multipart/form-data"])(
    "rejects a required object with no fields in %s",
    async (type) => {
      const filter = { type: "object", properties: { id: { type: "string" } } };

      const schema = {
        type: "object",
        properties: { filter },
        required: ["filter"],
      };

      const encoding = { filter: { style: "form", explode: false } };

      const { submit, sent } = await generate({
        requestBody: { content: { [type]: { schema, encoding } } },
      });

      await expect(submit({ body: { filter: {} } })).rejects.toThrow(TypeError);
      expect(sent).toHaveLength(0);
      await submit({ body: { filter: { id: "" } } });
      expect(sent).toHaveLength(1);
    }
  );

  it("preserves valid percent triplets only during reserved expansion", async () => {
    const text = { type: "string" };
    const schema = { type: "object", properties: { link: text, plain: text } };
    const encoding = { link: { allowReserved: true } };

    const parameters = [
      { in: "query", name: "link", schema: text, allowReserved: true },
      { in: "query", name: "plain", schema: text },
    ];

    const { submit, sent, urls } = await generate({
      parameters,
      requestBody: { content: { [form]: { schema, encoding } } },
    });

    const value = "%2F%25%zz%";
    const fields = { link: value, plain: value };
    await submit({ query: fields, body: fields });

    const encoded = "link=%2F%25%25zz%25&plain=%252F%2525%25zz%25";
    expect(urls).toStrictEqual([`https://example.test/items?${encoded}`]);
    expect(sent).toStrictEqual([encoded]);
  });

  it("sends one comma-separated form field by default in Swagger", async () => {
    const { submit, sent } = await generate(
      {
        consumes: [form],
        parameters: [
          {
            in: "formData",
            name: "ids",
            type: "array",
            items: { type: "integer" },
          },
        ],
      },
      "2.0"
    );

    await submit({ body: { ids: [1, 2] } });
    expect(sent).toStrictEqual(["ids=1%2C2"]);
  });

  it.each(["3.0.4", "3.1.2"])(
    "uses the URL-encoded field settings in OpenAPI %s",
    async (version) => {
      const text = { type: "string" };
      const list = { type: "array", items: text };
      const object = { type: "object", properties: { tag: text } };

      const properties = {
        ids: list,
        pipes: list,
        repeated: list,
        filter: object,
        metadata: object,
        link: text,
        json: text,
      };

      const encoding = {
        ids: { explode: false, contentType: "text/plain, application/json" },
        pipes: { style: "pipeDelimited" },
        repeated: { style: "form", explode: true },
        filter: { style: "deepObject", explode: true },
        link: { allowReserved: true },
        json: { contentType: 'application/problem+json; mode="a,b"' },
      };

      const schema = { type: "object", properties };
      const content = { [form]: { schema, encoding } };

      const { submit, sent } = await generate(
        { requestBody: { content } },
        version
      );

      const pair = ["x+y", "a & b"];
      await submit({
        body: {
          ids: pair,
          pipes: pair,
          repeated: pair,
          filter: { tag: "level+1" },
          metadata: { tag: "123 Example Dr. + 1234" },
          link: "https://a.test/%20%/?q=x+y&b=2",
          json: "name",
        },
      });
      expect(sent[0]?.split("&")).toStrictEqual([
        "ids=x%2By,a%20%26%20b",
        "pipes=x%2By%7Ca%20%26%20b",
        "repeated=x%2By",
        "repeated=a%20%26%20b",
        "filter%5Btag%5D=level%2B1",
        "metadata=%7B%22tag%22%3A%22123+Example+Dr.+%2B+1234%22%7D",
        "link=https://a.test/%20%25/?q%3Dx%2By%26b%3D2",
        "json=%22name%22",
      ]);
    }
  );

  it("rejects structured fields with an explicit non-JSON media type", async () => {
    const schema = {
      type: "object",
      properties: { note: { type: ["object", "string"] } },
    };

    const encoding = { note: { contentType: "application/xml" } };
    const content = { [form]: { schema, encoding } };
    const { submit, sent } = await generate({ requestBody: { content } });

    await expect(submit({ body: { note: { id: 1 } } })).rejects.toThrow(
      TypeError
    );
    await submit({ body: { note: "<id/>" } });
    expect(sent).toStrictEqual(["note=%3Cid%2F%3E"]);
  });

  it("rejects structured XML before Fetch and sends raw text and scalars", async () => {
    const xml = "application/xml";
    const text = "text/plain";

    const { submit, sent } = await generate({
      requestBody: {
        content: {
          [xml]: { schema: { type: ["string", "object", "array"] } },
          [text]: { schema: { type: ["integer", "boolean"] } },
        },
      },
    });

    for (const body of [{ id: 1 }, [1, 2]]) {
      await expect(submit({ contentType: xml, body })).rejects.toThrow(
        TypeError
      );
    }

    expect(sent).toHaveLength(0);
    await submit({ contentType: xml, body: "<item/>" });
    await submit({ contentType: text, body: 0 });
    await submit({ contentType: text, body: false });
    expect(sent).toStrictEqual(["<item/>", "0", "false"]);
  });

  it("restricts XML at the media use without narrowing shared JSON models", async () => {
    const schema = { $ref: "#/components/schemas/Pet" };

    const content = {
      "application/xml": { schema },
      "application/json": { schema },
      "text/xml; charset=utf-8": {
        schema: { anyOf: [schema, { type: "string" }] },
      },
      "application/pets+xml": { schema: { type: "array", items: schema } },
    };

    const source = doc({
      openapi: "3.1.2",
      components: {
        schemas: {
          Pet: {
            type: "object",
            properties: { name: { type: "string" } },
            required: ["name"],
          },
        },
      },
      paths: {
        "/items": {
          post: {
            operationId: "submit",
            requestBody: { required: true, content },
            responses: { 200: { description: "Result", content } },
          },
        },
      },
    });

    const result = await pets({ source });
    const warnings = result.diagnostics.filter((d) => d.code === "INPUT_XML");
    expect(warnings).toHaveLength(6);

    const warning = warnings.find(
      (d) =>
        d.source?.pointer ===
        "/paths/~1items/post/requestBody/content/application~1xml/schema"
    );

    expect(warning?.severity).toBe("warning");
    expect(warning?.message).toContain("application/xml");
    await compileConsumer(
      result,
      `
      const pet: api.Pet = { name: "Tama" };
      const json: api.SubmitInput = { contentType: "application/json", body: pet };
      const xml: api.SubmitInput = { contentType: "text/xml; charset=utf-8", body: "<pet/>" };
      // @ts-expect-error No XML object serialiser.
      const invalid: api.SubmitInput = { contentType: "application/xml", body: pet };
      // @ts-expect-error A mixed schema still requires an encodable XML value.
      const mixed: api.SubmitInput = { contentType: "text/xml; charset=utf-8", body: pet };
      // @ts-expect-error XML suffixes use the same codec.
      const array: api.SubmitInput = { contentType: "application/pets+xml", body: [pet] };
      type Decoded = Extract<api.SubmitResult["body"], { kind: "decoded" }>;
      type Reply<M> = Extract<Decoded, {contentType: M}>["data"];
      type Json = Assert<Equal<Reply<"application/json">, api.Pet>>;
      type Text = Assert<Equal<Reply<"text/xml; charset=utf-8">, string>>;
      type Unsupported = Assert<Equal<Reply<"application/xml">, never>>;
    `
    );
    const standalone = await pets({ source, client: false });
    expect(standalone.diagnostics).toStrictEqual([]);
    await compileConsumer(
      standalone,
      `
      const xml: api.SubmitInput = { contentType: "application/xml", body: {name:"Tama"} };
    `
    );
  });
});
