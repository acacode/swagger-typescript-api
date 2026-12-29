import { assert, describe, expect, it } from "vitest";

import * as Sta from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import { validationIssues, invalidType } from "../conformance/issues.ts";
import { parts, transport } from "../conformance/transport.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, fetchModes, generateForMode, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
import { runExample } from "./process.ts";

const mediaType = "multipart/form-data";
const text = { type: "string" };
const encodedFile = { ...text, contentEncoding: "binary" };
const numbers = { type: "array", items: { type: "integer" } };

const branch = (key: "then" | "else", value: Raw | boolean) => ({
  [key]: value,
});

const metadata = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "integer", format: "int64" } },
};

function field(value: Raw) {
  return { schema: { type: "object", properties: { v: value } } };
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

const requestBody = (entry: Raw, type = mediaType) => ({
  requestBody: { content: { [type]: entry } },
});

const tooLong = (maximum: number, ...path: (string | number)[]) => ({
  code: "too_big" as const,
  origin: "string",
  maximum,
  inclusive: true,
  path,
});

const tooShort = (minimum: number, ...path: (string | number)[]) => ({
  code: "too_small" as const,
  origin: "string",
  minimum,
  inclusive: true,
  path,
});

describe("Form request validation", () => {
  it.each(fetchModes)(
    "accepts iterable files when a multipart field has array bounds (%s)",
    async (mode) => {
      const properties = {
        file: { $anchor: "Limit", maxLength: 2, maxItems: 2 },
        copy: { $ref: "#Limit" },
      };

      const schema = {
        type: "object",
        required: ["file", "copy"],
        allOf: [{ properties }],
      };

      const source = operation({ schema }, undefined, "3.1.2");

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        class IterableFile extends File {
          *[Symbol.iterator]() { yield 1; }
        }
        const client = api.createClient();
        const file = new IterableFile(["a"], "a.txt");
        client.files.submit({ body: { file, copy: file } });
        client.files.submit({ body: { /*TS2740*/file/*end*/: [1, 2], copy: new Blob() } });
        client.files.submit({ body: { file: new Blob(), /*TS2740*/copy/*end*/: [1, 2] } });
        `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it("checks repeated messages without narrowing a single form under the same name", async () => {
    const title = {
      type: "object",
      properties: { title: text },
      required: ["title"],
    };

    const forms = { type: "array", items: title };
    const batch = { type: "array", items: forms };

    const form = {
      schema: {
        type: "object",
        oneOf: [
          { properties: { data: batch }, required: ["data"] },
          { properties: { data: title }, required: ["data"] },
          { properties: { rows: forms }, required: ["rows"] },
        ],
      },
      encoding: {
        data: { contentType: mediaType },
        rows: { contentType: mediaType },
      },
    };

    const result = await pets({ source: operation(form, undefined, "3.2.1") });

    await expect(
      consumerDiagnostics(
        result,
        `
        const batch: api.SubmitInput = { body: { data: [[{ title: "a" }]] } };
        const single: api.SubmitInput = { body: { data: { title: "a" } } };
        const rows: api.SubmitInput = { body: { rows: [{ title: "a" }] } };
        const noRows: api.SubmitInput = { /*TS2322*/body/*end*/: { rows: [] } };
        const empty: api.SubmitInput = { /*TS2322*/body/*end*/: { data: [[]] } };
        const none: api.SubmitInput = { /*TS2322*/body/*end*/: { data: [] } };
        `
      )
    ).resolves.toStrictEqual([]);
  });

  it("checks multipart text after line break conversion before authorisation", async () => {
    const short = { ...text, maxLength: 3 };
    const list = { type: "array", items: short };
    const record = { type: "object", properties: { key: short } };
    const encoding = { v: { style: "form", explode: false } };

    const media = [
      field(short),
      field(list),
      { ...field(list), encoding },
      { ...field(record), encoding },
    ];

    const send = await transport(
      "3.1.2",
      media.map((entry) => requestBody(entry))
    );

    for (const value of ["a\nb", "a\rb"]) {
      const fields = [
        [value, tooLong(3, "v")],
        [["ok", value], tooLong(3, "v", 1)],
        [[value, "ok"], tooLong(3, "v", 0)],
        [{ key: value }, tooLong(3, "v", "key")],
      ] as const;

      for (const [index, [v, issue]] of fields.entries()) {
        await expect(
          send(
            index,
            { body: { v } },
            "Invalid request body",
            validationIssues(issue)
          )
        ).resolves.toStrictEqual({ hooks: "" });
      }
    }
  });

  it("validates each captured multipart member before and after conversion", async () => {
    const item = { ...text, minLength: 2 };
    const list = { type: "array", items: item };
    const record = { type: "object", properties: { key: item } };

    const styles = [
      { style: "form", explode: true },
      { style: "form", explode: false },
      { style: "deepObject", explode: true },
    ];

    const send = await transport("3.1.2", [
      requestBody(field(list)),
      ...styles.map((v) => requestBody({ ...field(record), encoding: { v } })),
    ]);

    for (const index of [0, 1, 2, 3]) {
      let reads = 0;

      const key = index === 0 ? 0 : "key";

      const v = Object.defineProperty(index === 0 ? [] : {}, key, {
        enumerable: true,
        get() {
          reads += 1;

          return reads === 1 ? "aa" : "\n";
        },
      });

      await expect(
        send(
          index,
          { body: { v } },
          "Invalid request body",
          validationIssues(tooShort(2, "v", key))
        )
      ).resolves.toStrictEqual({ hooks: "" });
      expect(reads).toBe(2);
    }
  });

  it("rejects a transient change in repetition before CRLF conversion", async () => {
    const list = { type: "array", items: text };

    const schema = {
      type: "object",
      properties: { meta: { type: "object" }, v: list },
      if: { properties: { v: { const: ["\n"] } } },
      else: { properties: { x: list } },
    };

    const send = await transport("3.1.2", [requestBody({ schema })]);
    const v = ["\r\n"];
    let conversions = 0;

    const meta = {
      toJSON() {
        conversions += 1;
        v[0] = "\n";

        return {};
      },
    };

    const body = { meta, v, x: ["ok"] };

    await expect(
      send(0, { body }, "Multipart representation changed for x")
    ).resolves.toStrictEqual({ hooks: "" });
    expect(conversions).toBe(1);
  });

  it("projects emitted multipart names and preserves hidden parents and JSON keys", async () => {
    const name = "a\nb";
    const map = { type: "object", additionalProperties: text };

    const entry = {
      type: "object",
      required: [name],
      properties: { [name]: map },
    };

    const style = (kind: string) => ({
      [name]: { style: kind, explode: true },
    });

    const member = { ...map, required: [name] };

    const send = await transport("3.1.2", [
      requestBody({
        schema: {
          ...map,
          patternProperties: { "^a\\r\\nb$": { ...text, minLength: 2 } },
        },
      }),
      requestBody({ schema: entry, encoding: style("deepObject") }),
      requestBody({ schema: entry, encoding: style("form") }),
      requestBody(field(member)),
      ...["form", "deepObject"].map((kind) =>
        requestBody({
          ...field(member),
          encoding: { v: { style: kind, explode: true } },
        })
      ),
    ]);

    const v = { [name]: "ok" };

    const missing = invalidType("string", "v", name);

    const invalid = [
      [0, { [name]: "x" }, tooShort(2, "a\r\nb")],
      [1, { [name]: { x: "ok" } }, invalidType("object", name)],
      [4, { v }, missing],
      [5, { v }, missing],
    ] as const;

    for (const [index, body, issue] of invalid) {
      await expect(
        send(index, { body }, "Invalid request body", validationIssues(issue))
      ).resolves.toStrictEqual({ hooks: "" });
    }

    const { request } = await send(2, { body: { [name]: { x: "ok" } } });
    assert.isDefined(request);
    const keys = await parts(request);
    expect(keys.map((part) => part.name)).toStrictEqual(["x"]);

    const json = await send(3, { body: { v } });
    assert.isDefined(json.request);
    const values = await parts(json.request);
    expect(values.map((part) => part.text)).toStrictEqual([JSON.stringify(v)]);
  });

  it("rejects a normalised field that would overwrite an exploded parent", async () => {
    const hidden = "a\r\nb";
    const name = "a\nb";

    const properties = {
      [hidden]: { type: "object", additionalProperties: text },
      [name]: text,
    };

    const encoding = { [hidden]: { style: "form", explode: true } };
    const schema = { type: "object", properties };
    const send = await transport("3.1.2", [requestBody({ schema, encoding })]);
    const body = { [hidden]: { x: "one" }, [name]: "two" };

    await expect(
      send(0, { body }, `Conflicting multipart field ${name}`)
    ).resolves.toStrictEqual({ hooks: "" });
  });

  it("checks the encoding selected by a normalised name, including undeclared input", async () => {
    const name = "a\nb";
    const target = "a\r\nb";

    const schema = {
      type: "object",
      properties: { [name]: text, [target]: text },
    };

    const renamed = { [target]: { contentType: "application/json" } };

    const encoding = {
      ...renamed,
      [name]: { contentType: "application/vnd.parts+json" },
    };

    const send = await transport("3.1.2", [
      requestBody({ schema, encoding }),
      requestBody({
        schema: { type: "object", properties: { [target]: text } },
        encoding: renamed,
      }),
      requestBody({
        schema: { type: "object", properties: { [name]: text } },
        encoding: { [name]: renamed[target] },
      }),
    ]);

    const body = { [name]: "ok" };

    for (const index of [0, 1]) {
      await expect(
        send(index, { body }, `Multipart representation changed for ${name}`)
      ).resolves.toStrictEqual({ hooks: "" });
    }

    const { request } = await send(2, { body });
    assert.isDefined(request);
    const fields = await parts(request);
    expect(fields.map((part) => part.text)).toStrictEqual(['"ok"']);
  });

  it("accepts equivalent repetitions and rejects a change to a joined field", async () => {
    const source = "a\nb";
    const target = "a\r\nb";
    const array = { type: "array", items: text };

    const schema = {
      type: "object",
      properties: { [source]: array, [target]: array },
    };

    const send = await transport(
      "3.1.2",
      [true, false].map((explode) =>
        requestBody({
          schema,
          encoding: { [target]: { style: "form", explode } },
        })
      )
    );

    const body = { [source]: ["one", "two"] };

    await expect(
      send(1, { body }, `Multipart representation changed for ${source}`)
    ).resolves.toStrictEqual({ hooks: "" });
    const { request } = await send(0, { body });
    assert.isDefined(request);
    const fields = await parts(request);
    expect(fields.map((part) => part.text)).toStrictEqual(["one", "two"]);
  });

  it("matches the file already written against the target name's media", async () => {
    const name = "a\nb";
    const target = "a\r\nb";
    const schema = { type: "object", properties: { [target]: {} } };

    const send = await transport(
      "3.1.2",
      ["image/*", "text/plain", "application/octet-stream"].map((contentType) =>
        requestBody({ schema, encoding: { [target]: { contentType } } })
      )
    );

    let reads = 0;

    const image = Object.defineProperty(new Blob(["png"]), "type", {
      get() {
        reads += 1;

        return "image/png";
      },
    });

    const body = { [name]: image };
    const { request } = await send(0, { body });
    assert.isDefined(request);
    expect(reads).toBe(1);

    await expect(
      send(1, { body }, `Multipart representation changed for ${name}`)
    ).resolves.toStrictEqual({ hooks: "" });
    expect(reads).toBe(2);

    const raw = await send(2, { body: { [name]: new Blob(["data"]) } });
    assert.isDefined(raw.request);

    const malformed = Object.defineProperty(new Blob(["x"]), "type", {
      value: "image/png\n",
    });

    await expect(
      send(
        2,
        { body: { [name]: malformed } },
        "Expected a concrete request content type"
      )
    ).resolves.toStrictEqual({ hooks: "" });
  });

  it("checks the captured bytes against a limit on the normalised name", async () => {
    const name = "a\nb";
    const target = "a\r\nb";

    const schema = {
      type: "object",
      properties: { [target]: { maxLength: 1 } },
    };

    const send = await transport("3.1.2", [requestBody({ schema })]);

    const input = (value: string) => ({
      body: {
        [name]: Object.defineProperty(new Blob([value]), "size", { value: 1 }),
      },
    });

    await expect(
      send(
        0,
        input("é"),
        "Invalid request body",
        validationIssues({ code: "custom", path: [target] })
      )
    ).resolves.toStrictEqual({ hooks: "" });

    const { request } = await send(0, input("x"));
    assert.isDefined(request);
    const fields = await parts(request);
    expect(fields.map((part) => [part.name, [...part.bytes]])).toStrictEqual([
      ["a%0D%0Ab", [120]],
    ]);
  });

  it("checks packed object keys before joining them into a multipart value", async () => {
    const requiredKey = "a\uD800b";
    const record = { type: "object", additionalProperties: text };
    const encoding = { v: { style: "form", explode: false } };

    const send = await transport(
      "3.1.2",
      [
        record,
        { ...record, propertyNames: { maxLength: 3 } },
        { ...record, required: [requiredKey] },
      ].map((schema) => requestBody({ ...field(schema), encoding }))
    );

    const body = { v: { "a\nb": "one", "a\rb": "two" } };

    await expect(
      send(0, { body }, "Conflicting multipart field v")
    ).resolves.toStrictEqual({ hooks: "" });

    for (const [index, key, inspect] of [
      [1, "a\nb", validationIssues({ code: "custom", path: ["v", 0] })],
      [
        2,
        requiredKey,
        validationIssues(invalidType("string", "v", requiredKey)),
      ],
    ] as const) {
      const v = { [key]: "ok" };
      await expect(
        send(index, { body: { v } }, "Invalid request body", inspect)
      ).resolves.toStrictEqual({ hooks: "" });
    }

    const { request } = await send(0, { body: { v: { "a\nb": "ok" } } });
    assert.isDefined(request);
    const fields = await parts(request);
    expect(fields.map((part) => part.text)).toStrictEqual(["a\r\nb,ok"]);
  });

  it("checks Swagger collection items before joining a multipart field", async () => {
    const items = {
      type: "array",
      collectionFormat: "pipes",
      items: { ...text, maxLength: 3 },
    };

    const parameter = {
      name: "v",
      in: "formData",
      type: "array",
      collectionFormat: "multi",
      items,
    };

    const send = await transport("2.0", [
      { parameters: [parameter], consumes: [mediaType] },
    ]);

    const body = { v: [["ok", "a\nb"]] };

    await expect(
      send(
        0,
        { body },
        "Invalid request body",
        validationIssues(tooLong(3, "v", 0, 1))
      )
    ).resolves.toStrictEqual({ hooks: "" });
  });

  it("rechecks the enclosing multipart alternatives after line break conversion", async () => {
    const schema = {
      type: "object",
      properties: { v: text },
      if: { properties: { v: { const: "a\r\nb" } } },
      else: { properties: { x: { type: "array", items: text } } },
    };

    const send = await transport("3.1.2", [requestBody({ schema })]);
    const body = { v: "a\nb", x: ["x", "y"] };

    await expect(
      send(0, { body }, "Multipart representation changed for x")
    ).resolves.toStrictEqual({ hooks: "" });
  });

  it("preserves valid text and converts only FormData strings to CRLF", async () => {
    const short = { ...text, maxLength: 3 };

    const properties = {
      v: { ...text, maxLength: 4 },
      csv: short,
      json: short,
      file: {},
    };

    const encoding = {
      csv: { contentType: "text/csv" },
      json: { contentType: "application/json" },
    };

    const schema = { type: "object", properties };
    const send = await transport("3.1.2", [requestBody({ schema, encoding })]);

    for (const value of ["a\nb", "a\rb", "a\r\nb"]) {
      let reads = 0;

      const body = {
        get v() {
          reads += 1;

          return value;
        },
        csv: "a\nb",
        json: "a\nb",
        file: new Blob(["a\nb"]),
      };

      const { request } = await send(0, { body });
      assert.isDefined(request);
      const fields = await parts(request);
      expect(fields.map((part) => part.text)).toStrictEqual([
        "a\r\nb",
        "a\nb",
        '"a\\nb"',
        "a\nb",
      ]);
      expect(reads).toBe(1);
    }
  });

  it("validates the Unicode scalar values sent by Fetch and Blob", async () => {
    const scalar = { ...text, not: { const: "\uFFFD" } };
    const encoding = { v: { contentType: "text/csv" } };

    const send = await transport("3.1.2", [
      requestBody({ schema: scalar }, "text/plain"),
      requestBody(field(scalar)),
      requestBody({ ...field(scalar), encoding }),
    ]);

    for (const v of ["\uD800", "\uDC00"]) {
      for (const index of [0, 1, 2]) {
        const body = index === 0 ? v : { v };

        await expect(
          send(
            index,
            { body },
            "Invalid request body",
            validationIssues({ code: "custom", path: index === 0 ? [] : ["v"] })
          )
        ).resolves.toStrictEqual({ hooks: "" });
      }
    }
  });

  it("checks only emitted names for conflicts with exploded multipart fields", async () => {
    const record = { type: "object", additionalProperties: text };
    const properties = { v: record, a: text };
    const schema = { type: "object", properties, required: ["v"] };
    const encoding = { v: { style: "form", explode: true } };
    const content = { [mediaType]: { schema, encoding } };
    const send = await transport("3.1.2", [{ requestBody: { content } }]);

    const v = { a: "one" };

    const withOptional = (a?: string) => ({ v, a });

    for (const body of [{ v }, withOptional()]) {
      const { request } = await send(0, { body });
      assert.isDefined(request);
      const fields = await parts(request);
      expect(fields.map((part) => [part.name, part.text])).toStrictEqual([
        ["a", "one"],
      ]);
    }

    const conflicts = [
      [withOptional("two"), "a"],
      [{ a: "two", v }, "a"],
      [{ v: { 'a"b': "one", "a%22b": "two" } }, "a%22b"],
    ] as const;

    for (const [body, name] of conflicts) {
      await expect(
        send(0, { body }, `Conflicting multipart field ${name}`)
      ).resolves.toStrictEqual({ hooks: "" });
    }
  });

  it.each<"3.0.4" | "3.1.2">(["3.0.4", "3.1.2"])(
    "sends the validated media type and bytes of each %s file",
    async (version) => {
      const binary =
        version === "3.0.4" ? { type: "string", format: "binary" } : {};

      const encoding = { v: { contentType: "image/png" } };
      const media = { ...field({ type: "array", items: binary }), encoding };
      const content = { [mediaType]: media };
      const send = await transport(version, [{ requestBody: { content } }]);

      class Picture extends Blob {
        reads = 0;

        override get type() {
          this.reads += 1;

          return this.reads <= 3 ? "image/png" : "image/jpeg";
        }
      }

      const picture = new Picture([new Uint8Array([0, 255])]);

      const v = [
        picture,
        new File(["x"], "", { type: "image/png" }),
        new File(["y"], "y.png"),
      ];

      const { request } = await send(0, { body: { v } });
      assert.isDefined(request);
      const fields = await parts(request);
      expect(
        fields.map((part) => [
          part.headers["content-type"],
          part.filename,
          [...part.bytes],
        ])
      ).toStrictEqual([
        ["image/png", "blob", [0, 255]],
        ["image/png", undefined, [120]],
        ["image/png", "y.png", [121]],
      ]);
      expect(picture.reads).toBe(1);
    }
  );

  it.each([mediaType, "application/x-www-form-urlencoded"])(
    "validates the fields sent as %s before authorisation",
    async (type) => {
      const schema = {
        type: "object",
        required: ["meta", "tags", "filter"],
        properties: {
          meta: metadata,
          items: { type: "array", items: metadata },
          tags: numbers,
          filter: { type: "object", properties: { tag: text } },
          note: { type: ["string", "null"] },
        },
        additionalProperties: metadata,
      };

      const json = { contentType: "application/json" };

      const encoding = {
        meta: json,
        note: json,
        filter: { style: "form", explode: true },
      };

      const content = { [type]: { schema, encoding } };

      const source = doc({
        openapi: "3.1.2",
        paths: {
          "/files": {
            post: {
              operationId: "submit",
              security: [{ key: [] }],
              requestBody: { required: true, content },
              responses: { 204: { description: "Done" } },
            },
          },
        },
        components: {
          securitySchemes: {
            key: { type: "apiKey", in: "cookie", name: "key" },
          },
        },
      });

      const directory = await temporaryClientDirectory();
      await Sta.write(await pets({ source }), { directory });

      const { stdout } = await runExample(
        directory,
        `
      import assert from "node:assert/strict";
      import {createClient} from "./index.ts";
      const calls=[];
      let fields;
      const client=createClient({
        baseUrl:"https://example.test",
        authorize(){calls.push("authorize");return {key:{cookies:{key:"test"}}}},
        applyCookies(){calls.push("cookies")},
        async fetch(request){
          calls.push("fetch");
          fields=await request.formData();
          return new Response(null,{status:204});
        }
      });
      const send=patch=>client.files.submit({body:{meta:{id:1n},tags:[0],filter:{tag:""},...patch}});
      const bad={id:1n,toJSON:()=>({})};
      for(const patch of [
        {meta:bad}, {meta:{id:1n,toJSON:()=>undefined}}, {meta:{toJSON:()=>({id:1n})}},
        {items:[{id:1n},bad]}, {["__proto__"]:bad}, {tags:[]}, {filter:{}}
      ]) await assert.rejects(send(patch),TypeError);
      assert.deepEqual(calls,[]);
      let serialised=0;
      const meta={id:1n,toJSON(){serialised++;return {id:9223372036854775807n}}};
      await send({meta,note:null,items:[{id:1n},{id:2n}]});
      assert.equal(serialised,1);
      const read=async v=>typeof v==="string"?v:await v.text();
      assert.equal(await read(fields.get("meta")),'{"id":9223372036854775807}');
      assert.equal(await read(fields.get("note")),"null");
      assert.deepEqual(await Promise.all(fields.getAll("items").map(read)),['{"id":1}','{"id":2}']);
      console.log(calls.join(","));
      `
      );

      expect(stdout.trim()).toBe("authorize,cookies,fetch");
    }
  );
});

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
      // An untyped part in a 3.1 multipart form carries raw bytes.
      const invalid:api.SubmitInput["body"]={...value,/*TS2322*/file/*end*/:"text"};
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
    await Sta.write(result, { directory });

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
      await Sta.write(result, { directory });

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
    ["non-standard file type", field({ type: "file" })],
    ["incompatible cardinalities", field({ oneOf: [text, numbers] })],
    ["array with tuple items", field({ type: "array", prefixItems: [text] })],
  ] satisfies [string, Raw][])(
    "diagnoses %s before generation",
    async (_, content) => {
      const result = await Sta.generate({ source: operation(content) });
      expect(result).toMatchObject({
        ok: false,
        diagnostics: [{ code: "INPUT_MULTIPART" }],
      });
      expect(result.diagnostics[0]?.source?.pointer).toContain(
        "/requestBody/content/multipart~1form-data"
      );
    }
  );

  it.each(["3.1.2", "3.2.1"] as const)(
    "uses text or JSON for the selected named request value in %s",
    async (version) => {
      const config = {
        type: "object",
        required: ["mode"],
        properties: { mode: { type: "string", const: "voice" } },
      };

      const schema = {
        type: "object",
        required: ["strategy", "id"],
        properties: {
          strategy: {
            anyOf: [
              { anyOf: [{ type: "string", const: "auto" }, config] },
              { type: "null" },
            ],
          },
          id: { oneOf: [{ type: "integer" }, text] },
        },
      };

      const send = await transport(version, [requestBody({ schema })]);

      const observe = async (
        strategy: string | { mode: string },
        id: string | number
      ) => {
        const { request } = await send(0, { body: { strategy, id } });
        assert.isDefined(request);

        const fields = await parts(request);

        return fields.map((part) => [
          part.name,
          part.headers["content-type"],
          part.text,
        ]);
      };

      await expect(observe("auto", 42)).resolves.toStrictEqual([
        ["strategy", undefined, "auto"],
        ["id", undefined, "42"],
      ]);
      const voice = { mode: "voice" };
      await expect(observe(voice, "0042")).resolves.toStrictEqual([
        ["strategy", "application/json", '{"mode":"voice"}'],
        ["id", undefined, "0042"],
      ]);
      await expect(observe({ mode: "other" }, 42)).rejects.toThrow(
        "Invalid request body"
      );
      const changed = { ...voice, toJSON: () => "auto" };
      await expect(
        send(
          0,
          { body: { strategy: changed, id: 42 } },
          "Multipart representation changed for strategy"
        )
      ).resolves.toStrictEqual({ hooks: "" });
    }
  );

  it.each(["3.1.2", "3.2.1"] as const)(
    "sends an array accepted by an unrestricted alternative as one JSON part in %s",
    async (version) => {
      const choice = { anyOf: [text, { type: "object" }, {}] };
      const send = await transport(version, [requestBody(field(choice))]);
      const { request } = await send(0, { body: { v: ["a", "b"] } });
      assert.isDefined(request);

      const fields = await parts(request);
      expect(
        fields.map((part) => [
          part.name,
          part.headers["content-type"],
          part.bytes,
        ])
      ).toStrictEqual([
        ["v", "application/json", new TextEncoder().encode('["a","b"]')],
      ]);
    }
  );

  it.each(["3.1.2", "3.2.1"] as const)(
    "repeats only the array alternative of a named request field in %s",
    async (version) => {
      const ids = { type: "array", items: text, maxItems: 2 };

      const choices = { oneOf: [text, ids, { type: "null" }] };

      const fields = [
        field(choices),
        field({ anyOf: [ids, text] }),
        {
          schema: {
            type: "object",
            properties: { v: choices },
            anyOf: [{ properties: { v: text } }, { properties: { v: ids } }],
          },
        },
      ];

      const send = await transport(
        version,
        fields.map((entry) => requestBody(entry))
      );

      for (const index of fields.keys()) {
        for (const v of ["x", ["x"], ["x", "y"]]) {
          const { request } = await send(index, { body: { v } });
          assert.isDefined(request);
          const form = await request.formData();
          expect(form.getAll("v")).toStrictEqual([v].flat());
        }

        await expect(
          send(
            index,
            { body: { v: [] } },
            "Expected at least one multipart value for v"
          )
        ).resolves.toStrictEqual({ hooks: "" });
        await expect(
          send(index, { body: { v: ["a", "b", "c"] } })
        ).rejects.toThrow("Invalid request body");
      }

      const result = await pets({
        source: operation(field(choices), undefined, version),
      });

      await expect(
        consumerDiagnostics(
          result,
          `
        const single: api.SubmitInput = {body: {v: "x"}};
        const repeated: api.SubmitInput = {body: {v: ["x", "y"]}};
        const empty: api.SubmitInput = {body: {/*TS2322*/v/*end*/: []}};
        const invalid: api.SubmitInput = {body: {/*TS2322*/v/*end*/: null}};
      `
        )
      ).resolves.toStrictEqual([]);
    }
  );

  it("preserves UTF-8 SDP as a standalone body and a named text part", async () => {
    const contentType = "application/sdp";

    const content = {
      [contentType]: { schema: text },
      [mediaType]: { ...field(text), encoding: { v: { contentType } } },
    };

    const send = await transport("3.1.2", [{ requestBody: { content } }]);
    const sdp = "v=0\r\ns=会議\r\n";
    const plain = await send(0, { contentType, body: sdp });
    expect(plain.request?.headers.get("content-type")).toBe(contentType);
    await expect(plain.request?.text()).resolves.toBe(sdp);

    const { request } = await send(0, {
      contentType: mediaType,
      body: { v: sdp },
    });

    assert.isDefined(request);
    const [part] = await parts(request);
    expect(part?.headers["content-type"]).toBe(contentType);
    expect(part?.text).toBe(sdp);
  });

  it.each([
    { type: "string", contentEncoding: "quoted-printable" },
    { type: "string", contentEncoding: "unknown" },
    { ...encodedFile, pattern: "^text" },
    { ...encodedFile, enum: ["text"] },
    { ...encodedFile, minLength: 1 },
    { ...encodedFile, not: { const: "x" } },
    { ...encodedFile, if: { const: "x" }, ...branch("then", false) },
    {
      ...encodedFile,
      $defs: { forbidden: { $anchor: "Forbidden", pattern: "^x$" } },
      not: { $ref: "#Forbidden" },
    },
    { type: "array", items: encodedFile, not: { items: { const: "x" } } },
    {
      type: "array",
      items: encodedFile,
      not: { prefixItems: [{ const: "x" }] },
    },
    { anyOf: [text, encodedFile] },
    {
      oneOf: [
        { type: "array", items: encodedFile, maxItems: 1 },
        { type: "array", items: text, minItems: 2 },
      ],
    },
    {
      type: "array",
      items: text,
      $defs: { files: { $anchor: "Files", items: encodedFile } },
      if: { maxItems: 1 },
      ...branch("then", { $ref: "#Files" }),
    },
  ] satisfies Raw[])(
    "rejects an unsupported binary declaration %j",
    async (v) => {
      await expect(
        Sta.generate({ source: operation(field(v)) })
      ).resolves.toMatchObject({
        ok: false,
        diagnostics: [{ code: "INPUT_MULTIPART" }],
      });
    }
  );

  const namedFile = { properties: { v: encodedFile } };
  const literal = { properties: { v: { const: "x" } } };

  it.each([
    [namedFile, literal],
    [namedFile, { patternProperties: { "^v$": { const: "x" } } }],
    [namedFile, { additionalProperties: { const: "x" } }],
    [{ patternProperties: { "^v$": encodedFile } }, literal],
    [{ additionalProperties: encodedFile }, literal],
    [{ unevaluatedProperties: encodedFile }, literal],
    [
      {
        properties: { note: text },
        additionalProperties: { contentEncoding: "binary", maxLength: 4 },
      },
      literal,
    ],
    [namedFile, { additionalProperties: { ...text, maxLength: 2 } }],
    [namedFile, { properties: { v: { items: text } } }],
  ] satisfies [Raw, Raw][])(
    "rejects a text predicate on a binary part in %j guarded by %j",
    async (fields, guard) => {
      const schema = {
        type: "object",
        ...fields,
        if: guard,
        ...branch("then", false),
      };

      await expect(
        Sta.generate({ source: operation({ schema }) })
      ).resolves.toMatchObject({
        ok: false,
        diagnostics: [{ code: "INPUT_MULTIPART" }],
      });
    }
  );

  it.each(["3.1.2", "3.2.1"] as const)(
    "checks byte lengths in predicates on binary parts in %s",
    async (version) => {
      const limit = { ...text, maxLength: 2 };

      const guard = {
        if: { properties: { v: limit } },
        ...branch("then", false),
      };

      const files = { type: "array", items: encodedFile };

      const forms = [
        { ...namedFile, ...guard },
        {
          patternProperties: { "^v$": encodedFile },
          additionalProperties: text,
          ...guard,
        },
        { additionalProperties: encodedFile, ...guard },
        { ...namedFile, not: { properties: { v: { maxLength: 2 } } } },
      ];

      const send = await transport(version, [
        ...forms.map((fields) =>
          requestBody({ schema: { type: "object", ...fields } })
        ),
        requestBody(
          field({ ...files, if: { items: limit }, ...branch("then", false) })
        ),
      ]);

      const short = new Blob(["é"]);
      const long = new Blob(["éx"]);

      for (let i = 0; i <= forms.length; i += 1) {
        const body = (value: Blob) => ({
          v: i === forms.length ? [value] : value,
        });

        await expect(send(i, { body: body(short) })).rejects.toThrow(
          "Invalid request body"
        );
        const { request } = await send(i, { body: body(long) });
        const form = await request?.formData();
        const part = form?.get("v");
        assert.instanceOf(part, Blob);
        await expect(part.text()).resolves.toBe("éx");
      }
    }
  );

  it("rejects untagged replies with incompatible binary projections", async () => {
    const schema = {
      type: "object",
      oneOf: [field(encodedFile).schema, field(text).schema],
    };

    const source = operation(field(text), { schema }, "3.2.1");

    await expect(Sta.generate({ source })).resolves.toMatchObject({
      ok: false,
      diagnostics: [{ code: "INPUT_MULTIPART" }],
    });
  });

  it("rejects ordered form positions that alternate between text and files", async () => {
    const schema = {
      oneOf: [
        { type: "array", items: field(encodedFile).schema, maxItems: 1 },
        { type: "array", items: field(text).schema, minItems: 2 },
      ],
    };

    const source = operation({ schema }, undefined, "3.2.1");

    await expect(Sta.generate({ source })).resolves.toMatchObject({
      ok: false,
      diagnostics: [{ code: "INPUT_MULTIPART" }],
    });
  });

  it("keeps the text predicate on a separate form branch", async () => {
    const schema = {
      type: "object",
      properties: { flag: { type: "boolean" } },
      if: { required: ["flag"] },
      ...branch("then", { properties: { v: encodedFile } }),
      else: { properties: { v: { ...text, const: "ok" } } },
    };

    const send = await transport("3.1.2", [requestBody({ schema })]);
    const file = new Blob(["é"]);
    const textResult = await send(0, { body: { v: "ok" } });
    const fileResult = await send(0, { body: { flag: true, v: file } });
    const textForm = await textResult.request?.formData();
    const fileForm = await fileResult.request?.formData();
    expect(textForm?.get("v")).toBe("ok");
    expect(fileForm?.get("v")).toBeInstanceOf(Blob);
  });

  it("keeps byte limits when every array alternative uses files", async () => {
    const files = { type: "array", items: { ...encodedFile, maxLength: 2 } };

    const v = {
      oneOf: [
        { ...files, maxItems: 1 },
        { ...files, minItems: 2 },
      ],
    };

    const send = await transport("3.1.2", [requestBody(field(v))]);
    const file = new Blob(["é"]);

    for (const values of [[file], [file, file]]) {
      const { request } = await send(0, { body: { v: values } });
      assert.isDefined(request);
      const form = await request.formData();
      expect(form.getAll("v")).toHaveLength(values.length);

      for (const value of form.getAll("v")) {
        assert.instanceOf(value, Blob);
        await expect(value.text()).resolves.toBe("é");
      }
    }

    await expect(
      send(0, { body: { v: [file, new Blob(["éx"])] } })
    ).rejects.toThrow("Invalid request body");
  });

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

  it("keeps file, text and nested JSON types distinct across recursive form references", async () => {
    const ref = { $ref: "#Bounded" };

    const schema = {
      $anchor: "Bounded",
      type: "object",
      required: ["v"],
      properties: { v: { maxLength: 2 }, child: ref },
    };

    const reply = {
      type: "object",
      properties: { v: text },
      allOf: [ref],
    };

    const result = await pets({
      source: operation({ schema }, { schema: reply }, "3.1.2"),
    });

    const issues = await consumerDiagnostics(
      result,
      `
      const body: api.SubmitInput["body"] = {v: new Blob(), child: {v: "ok", child: {v: 2}}};
      const file: Blob = body.v;
      const reply = await api.createClient().files.submit({body});
      if (reply.match === "200" && reply.body.kind === "decoded") {
        const value: string = reply.body.data.v;
      }
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("projects raw dictionaries and decodes dynamic fields by their schema", async () => {
    const files = { type: "array", items: {} };

    const schema = {
      type: "object",
      patternProperties: { "^b": files, "^i": numbers },
      required: ["bin", "ids", "extra"],
      unevaluatedProperties: files,
    };

    const result = await pets({
      source: operation({ schema }, { schema }, "3.1.2"),
    });

    await expect(
      consumerDiagnostics(
        result,
        `
      const body:api.SubmitInput["body"]={bin:[new Blob()],ids:[42],extra:[new Blob()]};
      // A matching raw pattern requires Blob elements.
      const badPattern:api.SubmitInput["body"]={...body,bin:[/*TS2322*/"x"/*end*/]};
      // The remaining fields also carry raw bytes.
      const badRest:api.SubmitInput["body"]={...body,extra:[/*TS2322*/1/*end*/]};
      const reply=await api.createClient().files.submit({body});
      if(reply.match==="200" && reply.body.kind==="decoded"){
        const files:Blob[]=reply.body.data.bin;
        const rest:Blob[]=reply.body.data.extra;
      }
    `
      )
    ).resolves.toStrictEqual([]);
    const directory = await temporaryClientDirectory();
    await Sta.write(result, { directory });

    const { stdout } = await runExample(
      directory,
      `
      import assert from "node:assert/strict";
      import {createClient} from "./index.ts";
      const bytes = data => new File([Uint8Array.from(data)], "file.bin");
      const client = createClient({baseUrl:"https://example.test",fetch:async () => {
        const form = new FormData();
        form.append("bin", bytes([0,255]));
        form.append("ids","2");
        form.append("extra",bytes([128]));
        form.append("bin", bytes([13,10]));
        return new Response(form);
      }});
      const {body} = await client.files.submit({body:{bin:[bytes([9])],ids:[3],extra:[bytes([8])]}});
      assert.equal(body.kind,"decoded");
      assert.deepEqual(body.data.ids,[2]);
      const values = async files => Promise.all(files.map(async file=>[...await file.bytes()]));
      assert.deepEqual(await values(body.data.bin),[[0,255],[13,10]]);
      assert.deepEqual(await values(body.data.extra),[[128]]);
      console.log("ok");
    `
    );

    expect(stdout.trim()).toBe("ok");
  });

  it("decodes a typed dictionary and ignores request-only encoding on responses", async () => {
    const schema = { type: "object", additionalProperties: numbers };

    const source = operation(
      { schema },
      { schema, encoding: { unknown: { contentType: "application/xml" } } }
    );

    const result = await pets({ source });
    const directory = await temporaryClientDirectory();
    await Sta.write(result, { directory });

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
});
