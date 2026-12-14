import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { describe, expect, it, vi } from "vitest";

import { writeFiles } from "../../src/index.ts";
import type { JsonValue } from "../../src/ir.ts";
import type {
  ClientOptions,
  Decoded,
  HttpCase,
} from "../../src/runtime/fetch.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";

const schema = {
  type: "object",
  required: ["tags", "score", "enabled", "metadata", "file"],
  properties: {
    file: {},
    tags: { type: "array", items: { type: "string" }, minItems: 1 },
    score: { type: "number" },
    enabled: { type: "boolean" },
    metadata: {
      type: "object",
      required: ["label"],
      properties: { label: { type: "string" } },
    },
  },
};

const content = { "multipart/form-data": { schema } };

const post = {
  operationId: "submit",
  requestBody: { required: true, content },
  responses: { 200: { description: "Echo", content } },
};

const text = gs.oneOf(
  gs.sampledFrom(["", "0", "true", "null", "[]", "{}"]),
  gs.text({ alphabet: 'abc09, "\\é水', maxSize: 24 })
);

type Submit = (input: {
  body: { file: File } & Record<string, JsonValue | File>;
}) => Promise<HttpCase<string, number, Decoded<string, { file: Blob }>>>;

describe("Generated multipart operations", () => {
  it("round-trips repeated text, numbers, booleans, JSON and arbitrary bytes", async () => {
    const source = doc({ openapi: "3.1.0", paths: { "/items": { post } } });
    const directory = await temporaryClientDirectory();
    await writeFiles(await pets({ source }), { directory });

    const { createClient } = await vi.importActual<{
      createClient: (options: ClientOptions) => { items: { submit: Submit } };
    }>(pathToFileURL(join(directory, "index.ts")).href);

    await new Hegel(async (tc) => {
      const bytes = new Uint8Array(tc.draw(gs.binary({ maxSize: 256 })));

      const file = new File([bytes], "upload.bin", {
        type: "application/octet-stream",
      });

      const body = {
        tags: tc.draw(gs.arrays(text, { minSize: 1, maxSize: 6 })),
        score: tc.draw(gs.integers({ minValue: -10, maxValue: 10 })) / 2,
        enabled: tc.draw(gs.booleans()),
        metadata: { label: tc.draw(text) },
      };

      const client = createClient({
        baseUrl: "https://api.example",
        async fetch(input) {
          const message = new Request(input);
          const form = await message.clone().formData();
          expect(form.getAll("tags")).toStrictEqual(body.tags);
          expect(form.getAll("score")).toStrictEqual([String(body.score)]);
          expect(form.getAll("enabled")).toStrictEqual([String(body.enabled)]);
          expect(form.getAll("metadata")).toHaveLength(1);
          await expect(
            new Response(form.get("metadata")).json()
          ).resolves.toStrictEqual(body.metadata);

          return new Response(message.body, { headers: message.headers });
        },
      });

      const result = await client.items.submit({ body: { ...body, file } });

      if (result.body.kind !== "decoded") {
        throw new Error("Expected a decoded multipart response");
      }

      const { file: attachment, ...rest } = result.body.data;
      expect(rest).toStrictEqual(body);
      expect(new Uint8Array(await attachment.arrayBuffer())).toStrictEqual(
        bytes
      );
    })
      .settings({ testCases: 50 })
      .databaseKey("sta.multipart")
      .run();
  });
});
