import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import { writeFiles } from "../../src/index.ts";
import type { JsonValue, Raw } from "../../src/ir.ts";
import type { ClientOptions, HttpCase } from "../../src/runtime/fetch.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";

type Reply = HttpCase<"204", 204, { kind: "empty" }>;

async function generate(post: Raw) {
  const source = doc({
    openapi: "3.1.2",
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
