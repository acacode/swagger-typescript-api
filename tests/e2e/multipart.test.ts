import { describe, expect, it } from "vitest";

import { generateApi, writeFiles } from "../../src/index.ts";
import type { JsonValue, Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
import { runExample } from "./process.ts";

const mediaType = "multipart/form-data";
const text = { type: "string" };
const numbers = { type: "array", items: { type: "integer" } };

const metadata = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "integer", format: "int64" } },
};

function field(value: Raw, encoding?: JsonValue): Raw {
  return {
    schema: { type: "object", properties: { v: value } },
    ...(encoding !== undefined && { encoding: { v: encoding } }),
  };
}

function operation(content: Raw, response?: Raw, openapi = "3.1.0") {
  return doc({
    openapi,
    paths: {
      "/files": {
        post: {
          operationId: "submit",
          requestBody: { required: true, content: { [mediaType]: content } },
          responses: {
            200: {
              description: "OK",
              ...(response && { content: { [mediaType]: response } }),
            },
          },
        },
      },
    },
  });
}

describe("OpenAPI multipart representations", () => {
  it("preserves typed fields, repeated names and binary content without a filename in both directions", async () => {
    const schema = {
      type: "object",
      required: ["count", "enabled", "ids", "meta", "file"],
      properties: {
        count: { type: "integer" },
        enabled: { type: "boolean" },
        ids: numbers,
        meta: metadata,
        file: {},
      },
    };

    const source = operation(
      {
        schema,
        encoding: {
          file: { contentType: "image/png" },
          meta: { contentType: "application/vnd.example+json" },
        },
      },
      { schema }
    );

    const result = await pets({ source });
    await expect(
      consumerDiagnostics(
        result,
        `
      const value:api.SubmitInput["body"]={count:0,enabled:false,ids:[1],meta:{id:1n},file:new Blob()};
      // @ts-expect-error An untyped part in a 3.1 multipart form carries raw bytes.
      const invalid:api.SubmitInput["body"]={...value,file:"text"};
      const client=api.createClient();
      const reply=await client.files.submit({body:value});
      if(reply.match==="200" && reply.body.kind==="decoded"){
        const raw:Blob=reply.body.data.file;
        const integer:bigint=reply.body.data.meta.id;
      }
    `
      )
    ).resolves.toStrictEqual([]);
    const directory = await temporaryClientDirectory();
    await writeFiles(result, { directory });

    const { stdout } = await runExample(
      directory,
      String.raw`
      import assert from "node:assert/strict";
      import {createClient} from "./index.ts";
      const bytes = new Uint8Array([0, 255, 13, 10, 128]);
      const client=createClient({baseUrl:"https://example.test",fetch:async request=>{
        const fields = await request.formData();
        assert.deepEqual(fields.getAll("ids"),["2","3"]);
        assert.equal(fields.get("count"),"0");
        assert.equal(fields.get("enabled"),"false");
        const meta=fields.get("meta");
        assert.equal(typeof meta==="string"?meta:await meta.text(),'{"id":9223372036854775807}');
        assert.equal(fields.get("file").type,"image/png");
        const part=(name,contentType="text/plain")=>'--test\r\nContent-Disposition: form-data; name="'+name+'"\r\nContent-Type: '+contentType+'\r\n\r\n';
        const content=new Blob([
          part("count"),"42\r\n",part("enabled"),"false\r\n",part("ids"),"5\r\n",
          part("meta","application/json"),'{"id":9223372036854775807}\r\n',
          part("file","application/octet-stream"),bytes,"\r\n--test--\r\n"
        ]);
        return new Response(content,{headers:{"Content-Type":'multipart/form-data; boundary="test"'}});
      }});
      const reply=await client.files.submit({body:{count:0,enabled:false,ids:[2,3],meta:{id:9223372036854775807n},file:new Blob([bytes])}});
      assert.equal(reply.body.kind,"decoded");
      const {file, ...rest}=reply.body.data;
      assert.deepEqual(rest,{count:42,enabled:false,ids:[5],meta:{id:9223372036854775807n}});
      assert.deepEqual(new Uint8Array(await file.arrayBuffer()),bytes);
      console.log("ok");
    `
    );

    expect(stdout.trim()).toBe("ok");
  });

  it.each(["3.0.4", "3.1.2"])(
    "uses the multipart rules for %s",
    async (openapi) => {
      const schema = {
        type: "object",
        properties: {
          tags: { type: "array", items: text },
          p: { type: "object", properties: { q: text } },
          value: text,
        },
      };

      const encoding = {
        tags: { explode: false },
        p: { style: "deepObject", explode: true },
        value: { contentType: "application/json" },
      };

      const source = operation({ schema, encoding }, undefined, openapi);
      const result = await pets({ source });
      const directory = await temporaryClientDirectory();
      await writeFiles(result, { directory });

      const { stdout } = await runExample(
        directory,
        `
      import {createClient} from "./index.ts";
      const client=createClient({baseUrl:"https://example.test",fetch:async request=>{
        const raw=await request.clone().text();
        const fields=await request.formData();
        const data=await Promise.all([...fields].map(async ([name,v])=>[name,typeof v==="string"?v:await v.text()]));
        console.log(JSON.stringify([raw.includes("Content-Type: application/json"),data]));
        return new Response();
      }});
      await client.files.submit({body:{tags:["a+b","c d"],p:{q:"a&b"},value:"text"}});
    `
      );

      expect(JSON.parse(stdout)).toStrictEqual([
        true,
        openapi === "3.0.4"
          ? [
              ["tags", "a+b"],
              ["tags", "c d"],
              ["p", '{"q":"a&b"}'],
              ["value", '"text"'],
            ]
          : [
              ["tags", "a+b,c d"],
              ["p[q]", "a&b"],
              ["value", '"text"'],
            ],
      ]);
    }
  );

  it.each([
    ["missing schema", {}],
    ["non-object form", { schema: text }],
    ["ambiguous nested arrays", field({ type: "array", items: numbers })],
    ["null without JSON", field({ type: "null" })],
    ["non-standard file type", field({ type: "file" })],
    [
      "transfer encoding on a JSON part",
      field(
        { ...text, contentEncoding: "base64" },
        { contentType: "application/json" }
      ),
    ],
    ["incompatible cardinalities", field({ oneOf: [text, numbers] })],
    ["array with tuple items", field({ type: "array", prefixItems: [text] })],
    ["transfer encoding", field({ ...text, contentEncoding: "base64" })],
    [
      "custom part header",
      field(text, { headers: { "X-Field": { schema: text } } }),
    ],
    ["ambiguous style", field(metadata, { style: "deepObject" })],
    ["malformed encoding", field(text, [])],
    ["malformed style", field(text, { explode: "true" })],
    [
      "unsupported media type",
      field(metadata, { contentType: "application/xml" }),
    ],
    [
      "unsafe media type",
      field({}, { contentType: "text/plain\r\nInjected: yes" }),
    ],
    [
      "unsupported charset",
      field(text, { contentType: "text/plain; charset=iso-8859-1" }),
    ],
  ] satisfies [string, Raw][])(
    "diagnoses %s before generation",
    async (_, content) => {
      const result = await generateApi({ source: operation(content) });
      expect(result).toMatchObject({
        ok: false,
        diagnostics: [{ code: "INPUT_MULTIPART" }],
      });
      expect(result.diagnostics[0]?.source?.pointer).toContain(
        "/requestBody/content/multipart~1form-data"
      );
    }
  );

  it("uses explicit JSON for a null-only part", async () => {
    const source = operation({
      schema: { type: "object", properties: { nothing: { type: "null" } } },
      encoding: { nothing: { contentType: "application/json" } },
    });

    const result = await pets({ source });

    const issues = await consumerDiagnostics(
      result,
      "const input:api.SubmitInput={body:{nothing:null}};"
    );

    expect(issues).toStrictEqual([]);
  });

  it("decodes a typed dictionary and ignores request-only encoding on responses", async () => {
    const schema = { type: "object", additionalProperties: numbers };

    const source = operation(
      { schema },
      { schema, encoding: { unknown: { contentType: "application/xml" } } }
    );

    const result = await pets({ source });
    const directory = await temporaryClientDirectory();
    await writeFiles(result, { directory });

    const { stdout } = await runExample(
      directory,
      `
      import {createClient} from "./index.ts";
      const client=createClient({baseUrl:"https://example.test",fetch:async request=>new Response(request.body,{headers:request.headers})});
      const body={first:[1],second:[2,3],["__proto__"]:[4],"literal[0]":[5]};
      const {body:reply}=await client.files.submit({body});
      console.log(JSON.stringify(reply.data));
    `
    );

    expect(JSON.parse(stdout)).toStrictEqual({
      first: [1],
      second: [2, 3],
      ["__proto__"]: [4],
      "literal[0]": [5],
    });
  });

  it("rejects encoding keys that do not refer to a declared property", async () => {
    const result = await generateApi({
      source: operation({
        schema: { type: "object", properties: { title: text } },
        encoding: { unknown: { contentType: "application/json" } },
      }),
    });

    expect(result).toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: "INPUT_MULTIPART",
          source: {
            pointer:
              "/paths/~1files/post/requestBody/content/multipart~1form-data/encoding/unknown",
          },
        },
      ],
    });
  });
});
