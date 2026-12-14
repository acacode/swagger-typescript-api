import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { assert, describe, expect, it, vi } from "vitest";

import { writeFiles } from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import type {
  ClientOptions,
  Decoded,
  HttpCase,
} from "../../src/runtime/fetch.ts";
import { validationIssues } from "../conformance/issues.ts";
import { parts, transport } from "../conformance/transport.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";

const form = "application/x-www-form-urlencoded";
const multipart = "multipart/form-data";
const octets = "application/octet-stream";
const text = { type: "string", maxLength: 1 };
const fields = { properties: { x: text }, required: ["x"] };
const annotation = { format: "binary" };
const ref = { $ref: "#/components/schemas/Hint" };

function operation(operationId: string, annotate: (schema: Raw) => Raw) {
  const media = (schema: Raw) => ({ schema: annotate(schema) });

  const content = {
    [form]: media({ maxLength: 4 }),
    [multipart]: media({ type: "object", ...fields }),
    "text/plain": media(text),
    "application/xml": media(text),
    "application/json": media(text),
    "image/report+json": media(text),
    [octets]: media({ maxLength: 1 }),
  };

  return {
    post: {
      operationId,
      tags: ["files"],
      requestBody: { required: true, content },
      responses: { 200: { description: "Echo", content } },
    },
  };
}

const source = doc({
  openapi: "3.1.2",
  info: { title: "File annotations", version: "1" },
  paths: {
    "/plain": operation("plain", (schema) => schema),
    "/inline": operation("inline", (schema) => ({ ...schema, ...annotation })),
    "/named": operation("named", (schema) => ({ ...schema, ...ref })),
    "/combined": operation("combined", (schema) => ({ allOf: [schema, ref] })),
  },
  components: { schemas: { Hint: annotation } },
});

type Reply = HttpCase<"200", 200, Decoded<string, unknown>>;

type Send = (input: { contentType: string; body: unknown }) => Promise<Reply>;

type CreateClient = (options: ClientOptions) => {
  files: Record<string, Send>;
};

async function observe(request: Request, { status, body }: Reply) {
  assert(body.kind === "decoded");
  const { contentType, data } = body;

  if (contentType === multipart) {
    const partsSent = await parts(request);
    const wire = partsSent.map((part) => [part.name, part.text]);

    return { status, contentType, wire, data };
  }

  assert.strictEqual(request.headers.get("Content-Type"), contentType);

  const wire =
    contentType === octets ? await request.bytes() : await request.text();

  return {
    status,
    contentType,
    wire,
    data: data instanceof Blob ? await data.bytes() : data,
  };
}

// OAS 3.1.2, Considerations for File Uploads and §4.4.2. An annotation
// cannot replace the encoding selected by the media type.
describe("OpenAPI file annotations", () => {
  it("preserves the generated input and response types", async () => {
    await expect(
      consumerDiagnostics(
        await pets({ source }),
        `
      type Inline = Assert<Equal<api.PlainInput, api.InlineInput>>;
      type Named = Assert<Equal<api.PlainInput, api.NamedInput>>;
      type Combined = Assert<Equal<api.PlainInput, api.CombinedInput>>;
      type Replies = Assert<Equal<api.PlainResult, api.InlineResult>>;
      const form: api.InlineInput = { contentType: "application/x-www-form-urlencoded", body: { x: "ok" } };
    `
      )
    ).resolves.toStrictEqual([]);
  });

  it("preserves the request bytes and decoded values in OpenAPI 3.1", async () => {
    const directory = await temporaryClientDirectory();
    await writeFiles(await pets({ source }), { directory });

    const { createClient } = await vi.importActual<{
      createClient: CreateClient;
    }>(pathToFileURL(join(directory, "index.ts")).href);

    const requests: Request[] = [];

    const { files } = createClient({
      baseUrl: "https://files.test",
      async fetch(request) {
        assert.instanceOf(request, Request);
        requests.push(request);

        return new Response(await request.clone().bytes(), {
          headers: request.headers,
        });
      },
    });

    const bytes = Uint8Array.of(255);
    const file = new Blob([bytes]);
    const values = { x: "é" };

    for (const name of ["plain", "inline", "named", "combined"]) {
      const send = files[name];
      assert.isDefined(send);

      for (const [contentType, body, bad, wire, data] of [
        [form, { x: "ok" }, new Blob(["x=ok"]), "x=ok", "x=ok"],
        [multipart, values, { x: "ab" }, [["x", "é"]], values],
        ["text/plain", "é", "ab", "é", "é"],
        ["application/xml", "é", "ab", "é", "é"],
        ["application/json", "é", "ab", '"é"', "é"],
        ["image/report+json", "é", "ab", '"é"', "é"],
        [octets, file, new Blob(["é"]), bytes, bytes],
      ] as const) {
        await expect(send({ contentType, body: bad })).rejects.toThrow(
          TypeError
        );
        expect(requests).toHaveLength(0);

        const reply = await send({ contentType, body });
        const request = requests.shift();
        assert.isDefined(request);
        expect(request.url).toBe(`https://files.test/${name}`);
        await expect(observe(request, reply)).resolves.toStrictEqual({
          status: 200,
          contentType,
          wire,
          data,
        });
      }
    }
  });

  it("keeps untyped object assertions on URL-encoded fields", async () => {
    const rule = { ...fields, not: { required: ["y"] } };

    const send = await transport(
      "3.1.2",
      [rule, { ...rule, ...annotation }].map((schema) => ({
        requestBody: { required: true, content: { [form]: { schema } } },
      }))
    );

    for (const index of [0, 1]) {
      const { request } = await send(index, { body: { x: "a" } });
      assert.isDefined(request);
      await expect(request.text()).resolves.toBe("x=a");
      await expect(
        send(
          index,
          { body: { x: "a", y: "b" } },
          "Invalid request body",
          validationIssues({ code: "custom", path: [] })
        )
      ).resolves.toStrictEqual({ hooks: "" });
    }
  });

  it.each([
    ["3.0.4", "text/plain", "text/plain"],
    ["3.1.2", "application/*", octets],
  ] as const)(
    "retains the explicit file representation in %s for %s",
    async (version, range, contentType) => {
      const schema = { ...text, ...annotation };
      const content = { [range]: { schema } };

      const send = await transport(version, [
        { requestBody: { required: true, content } },
      ]);

      const { request } = await send(0, { contentType, body: new Blob(["x"]) });
      assert.isDefined(request);
      await expect(request.bytes()).resolves.toStrictEqual(Uint8Array.of(120));
      await expect(
        send(
          0,
          { contentType, body: "x" },
          "Invalid request body",
          validationIssues({ code: "custom", path: [] })
        )
      ).resolves.toStrictEqual({ hooks: "" });
    }
  );
});
