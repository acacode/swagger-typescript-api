import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import * as Sta from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import { compileExample, writeClient } from "../consumer.ts";
import { doc, success } from "../support.ts";
import { runExample } from "./process.ts";

const schema = { $ref: "#/components/schemas/Policy" };
const input = { "application/x-yaml": { schema } };
const output = { "application/yaml": { schema } };
const text = { "text/yaml": { schema: { type: "string" } } };

async function generate(request: Raw, response: Raw) {
  const source = doc({
    openapi: "3.1.0",
    info: { title: "Policies", version: "1" },
    paths: {
      "/policies": {
        post: {
          operationId: "validate",
          requestBody: { required: true, content: request },
          responses: { 200: { description: "OK", content: response } },
        },
      },
    },
    components: {
      schemas: {
        Policy: {
          type: "object",
          required: ["items"],
          properties: {
            items: {
              type: "array",
              items: { type: "integer", format: "int64" },
            },
          },
        },
      },
    },
  });

  return success(await Sta.generate({ source, validation: "zod" }));
}

describe("YAML payloads", () => {
  it("sends a structured value and reads a YAML document without rounding integers", async () => {
    const result = await generate(input, output);
    const directory = await writeClient(result);
    await compileExample(
      directory,
      `
      const client = api.createClient({ baseUrl: "https://example.test" });
      const { body } = await client.policies.validate({ body: { items: [42n] } });
      if (body.kind === "decoded") {
        const items: bigint[] = body.data.items;
      }
      type Input = Parameters<typeof client.policies.validate>[0]["body"];
      type Mapping = Assert<Equal<string extends Input ? true : false, false>>;
    `
    );
    expect(result.diagnostics.map(({ code }) => code)).not.toContain(
      "INPUT_TEXT"
    );
    await runExample(
      directory,
      `
      import assert from "node:assert/strict";
      import { createClient } from "./index.ts";
      let calls = 0;
      let reply = "items:\\n  - 9007199254740993\\n";
      const client = createClient({ baseUrl: "https://example.test", fetch: async request => {
        calls++;
        assert.equal(request.headers.get("content-type"), "application/x-yaml");
        assert.equal(await request.text(), '{"items":[9007199254740993]}');
        return new Response(reply, { headers: { "content-type": "application/yaml" } });
      } });
      const send = async () => (await client.policies.validate({ body: { items: [9007199254740993n] } })).body;
      await assert.rejects(client.policies.validate({ body: "items: []" }), {
        name: "TypeError",
        message: "Invalid request body",
      });
      assert.equal(calls, 0);
      assert.deepEqual(await send(), {
        kind: "decoded", contentType: "application/yaml", data: { items: [9007199254740993n] }
      });
      reply = "items: [9007199254740993.0, 90071992547409930e-1, 42.0]";
      assert.deepEqual((await send()).data.items, [9007199254740993n, 9007199254740993n, 42n]);
      reply = "items: [+0e-1, +9223372036854775807.0, +.1e1, -.0]";
      assert.deepEqual((await send()).data.items, [0n, 9223372036854775807n, 1n, 0n]);
      for (reply of [
        "items: [", "items: [hello]", "items: [9223372036854775808]",
        "items: [42.0000000000000001]", "items: [1e-999]",
        "items: []\\nitems: []", "items: []\\n---\\nitems: []",
        "items: []\\nextra: .nan", "items: []\\nextra: &x [*x]", "items: []\\nextra: !unknown value"
      ]) {
        assert.equal((await send()).kind, "invalid", reply);
      }
    `
    );
  });

  it("distinguishes strings from booleans when a YAML schema accepts both", async () => {
    const mixed = {
      "application/yaml": {
        schema: { oneOf: [{ type: "string" }, { type: "boolean" }] },
      },
    };

    const directory = await writeClient(await generate(mixed, mixed));

    const { stdout } = await runExample(
      directory,
      `
      import assert from "node:assert/strict";
      import { createClient } from "./index.ts";
      const client = createClient({ baseUrl: "https://example.test", fetch: async request => {
        process.stdout.write(await request.text());
        return new Response("true", { headers: { "content-type": "application/yaml" } });
      } });
      const { body } = await client.policies.validate({ body: "true" });
      assert.equal(body.kind, "decoded");
      assert.equal(body.data, true);
    `
    );

    expect(parse(stdout)).toBe("true");
  });

  it("keeps raw strings and omits the parser for request-only YAML", async () => {
    for (const request of [input, text]) {
      const result = await generate(request, text);
      expect(
        result.files.some(({ content }) => content.includes('import("yaml")'))
      ).toBeFalsy();
      const directory = await writeClient(result);
      await runExample(
        directory,
        `
        import assert from "node:assert/strict";
        import { createClient } from "./index.ts";
        const client = createClient({ baseUrl: "https://example.test", fetch: async request =>
          new Response(await request.text(), { headers: { "content-type": "text/yaml" } })
        });
        const { body } = await client.policies.validate({ body: ${request === text ? '"items: []"' : "{ items: [] }"} });
        assert.equal(body.data, ${request === text ? '"items: []"' : `'{"items":[]}'`});
      `
      );
    }
  });
});
