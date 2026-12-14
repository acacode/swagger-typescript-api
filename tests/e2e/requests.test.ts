import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import { writeFiles } from "../../src/index.ts";
import type { JsonValue, Raw } from "../../src/ir.ts";
import type { ClientOptions, HttpCase } from "../../src/runtime/fetch.ts";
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
  await writeFiles(await pets({ source }), { directory });

  const { createClient } = await vi.importActual<{
    createClient: (options: ClientOptions) => {
      items: { submit: (input: JsonValue) => Promise<Reply> };
    };
  }>(pathToFileURL(join(directory, "index.ts")).href);

  const sent: string[] = [];

  const { submit } = createClient({
    baseUrl: "https://example.test",
    async fetch(request) {
      sent.push(await new Request(request).text());

      return new Response(null, { status: 204 });
    },
  }).items;

  return { submit, sent };
}

describe("Request representations", () => {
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
        ids: { explode: false, contentType: "application/json" },
        pipes: { style: "pipeDelimited" },
        repeated: { style: "form", explode: true },
        filter: { style: "deepObject", explode: true },
        link: { allowReserved: true },
        json: { contentType: "application/problem+json" },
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
          metadata: { tag: "nested" },
          link: "https://a.test/%20%/?q=x+y&b=2",
          json: "name",
        },
      });
      expect(sent[0]?.split("&")).toStrictEqual([
        "ids=x%2By%2Ca%20%26%20b",
        "pipes=x%2By%7Ca%20%26%20b",
        "repeated=x%2By",
        "repeated=a%20%26%20b",
        "filter%5Btag%5D=level%2B1",
        "metadata=%7B%22tag%22%3A%22nested%22%7D",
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
});
