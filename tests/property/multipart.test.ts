import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { assert, describe, expect, it, vi } from "vitest";

import { writeFiles } from "../../src/index.ts";
import type { JsonValue } from "../../src/ir.ts";
import type {
  ClientOptions,
  Decoded,
  HttpCase,
} from "../../src/runtime/fetch.ts";
import { validationIssues } from "../conformance/issues.ts";
import { parts, transport } from "../conformance/transport.ts";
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
  it("checks text lengths before and after Fetch normalises line breaks", async () => {
    const item = { type: "string", minLength: 2, maxLength: 4 };
    const properties = { caption: item, tags: { type: "array", items: item } };

    const media = {
      "multipart/form-data": { schema: { type: "object", properties } },
    };

    const send = await transport("3.1.2", [
      { requestBody: { content: media } },
    ]);

    const fragment = gs.text({ alphabet: "\r\na水😀", minSize: 1, maxSize: 5 });

    const lengthIssues = (name: string, values: string[]) =>
      values.flatMap((value, index) => {
        const length = value.match(/./gsu)?.length ?? 0;

        if (length >= item.minLength && length <= item.maxLength) {
          return [];
        }

        const path = name === "tags" ? [name, index] : [name];
        const code = length < item.minLength ? "too_small" : "too_big";

        return [{ code, path } as const];
      });

    await new Hegel(async (tc) => {
      const values = tc.draw(gs.arrays(fragment, { minSize: 1, maxSize: 3 }));
      const single = values.length === 1;
      const name = single ? "caption" : "tags";
      const body = { [name]: single ? values[0] : values };

      const control = new FormData();

      for (const value of values) {
        control.append(name, value);
      }

      // Let Fetch supply the expected text without duplicating its normalisation.
      const encoded = await new Response(control).formData();

      const projected = encoded.getAll(name).map(String);
      const original = lengthIssues(name, values);

      const issues =
        original.length > 0 ? original : lengthIssues(name, projected);

      const valid = issues.length === 0;

      const result = await send(
        0,
        { body },
        "Invalid request body",
        validationIssues(...issues)
      );

      expect(result.hooks).toBe(valid ? "authorize,fetch" : "");

      const sent = result.request ? await parts(result.request) : [];
      expect(sent.map((part) => [part.name, part.text])).toStrictEqual(
        valid ? [...encoded] : []
      );
    })
      .settings({ testCases: 100 })
      .databaseKey("sta.multipart.line-breaks")
      .run();
  });

  it("checks logical property names before multipart header escaping", async () => {
    const dictionary = {
      type: "object",
      propertyNames: { maxLength: 3, pattern: "^[^\\uFFFD]*$" },
      additionalProperties: { type: "string" },
    };

    const nested = { type: "object", properties: { map: dictionary } };
    const styles = ["form", "deepObject", undefined] as const;

    const send = await transport(
      "3.1.2",
      styles.map((style) => {
        const media = style
          ? { schema: nested, encoding: { map: { style, explode: true } } }
          : { schema: dictionary };

        return { requestBody: { content: { "multipart/form-data": media } } };
      })
    );

    const edge = gs.sampledFrom(["a", "", "水", "😀"]);
    const token = gs.sampledFrom(["\n", "\r", "\r\n", '"', "%22", "\uD800"]);

    await new Hegel(async (tc) => {
      const key = tc.draw(edge) + tc.draw(token) + tc.draw(edge);
      const map = { [key]: "ok" };

      // Fetch normalises both strings, but escapes only the header name.
      const control = new FormData();
      control.set(key, key);

      const [part] = await parts(
        new Request("https://wire.test", { method: "POST", body: control })
      );

      assert.isDefined(part);
      const valid = /^[^\uFFFD]{0,3}$/u.test(part.text);

      for (const [index, style] of styles.entries()) {
        const body = style ? { map } : map;

        // Untyped propertyNames constraints report a custom issue at the key index.
        const path = style ? ["map", 0] : [0];

        const result = await send(
          index,
          { body },
          "Invalid request body",
          validationIssues({ code: "custom", path })
        );

        assert.strictEqual(
          result.hooks,
          valid ? "authorize,fetch" : "",
          style ?? "root"
        );

        const fields = result.request ? await parts(result.request) : [];
        const name = style === "deepObject" ? `map[${part.name}]` : part.name;
        expect(fields.map((field) => [field.name, field.text])).toStrictEqual(
          valid ? [[name, "ok"]] : []
        );
      }
    })
      .settings({ testCases: 64 })
      .databaseKey("sta.multipart.property-names")
      .run();
  });

  it("distinguishes repeated names from collisions after FormData escaping", async () => {
    const additionalProperties = { type: "array", items: { type: "string" } };
    const dictionary = { type: "object", additionalProperties };
    const media = { "multipart/form-data": { schema: dictionary } };

    const send = await transport("3.1.2", [
      { requestBody: { content: media } },
    ]);

    const fragment = gs.text({ alphabet: "ab%09+é水", maxSize: 10 });

    const aliases = gs.sampledFrom([
      ['"', "%22"],
      ["\n", "%0D%0A"],
      ["\r", "\n"],
      ["\r\n", "\r"],
      ["\uD800", "\uFFFD"],
    ] satisfies [string, string][]);

    await new Hegel(async (tc) => {
      const prefix = tc.draw(fragment);
      const suffix = tc.draw(fragment);
      const key = (middle: string) => prefix + middle + suffix;
      const [left, right] = tc.draw(aliases);
      const conflict = { [key(left)]: ["x"], [key(right)]: ["y"] };

      await expect(
        send(0, { body: conflict }, `Conflicting multipart field ${key(right)}`)
      ).resolves.toStrictEqual({ hooks: "" });

      const body = { [key(" ")]: ["x", "y"], [key("%20")]: ["z"] };
      const { request } = await send(0, { body });
      assert.isDefined(request);
      const fields = await parts(request);
      expect(fields.map((part) => [part.name, part.text])).toStrictEqual([
        [key(" "), "x"],
        [key(" "), "y"],
        [key("%20"), "z"],
      ]);
    })
      .settings({ testCases: 50 })
      .databaseKey("sta.multipart.names")
      .run();
  });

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
