import { pathToFileURL } from "node:url";

import { assert, describe, expect, it, vi } from "vitest";

import type { JsonValue, Raw } from "../../src/ir.ts";
import { compileConsumer, consumerDiagnostics } from "../consumer.ts";
import { doc, pets } from "../support.ts";

const text = { type: "string" };
const number = { type: "integer" };
const nullable = { type: ["string", "null"] };
const list = { type: "array", items: number };

const record = {
  type: "object",
  required: ["name"],
  properties: { name: text },
};

const closedObject = (properties: Raw) => ({
  type: "object",
  properties,
  additionalProperties: false,
});

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const done = { 204: { description: "Done" } };
const json = "application/json";
const plain = "text/plain";
const form = "application/x-www-form-urlencoded";

function read(operationId: string, parameter: Raw) {
  return {
    get: {
      operationId,
      tags: ["items"],
      parameters: [{ in: "query", name: "q", required: true, ...parameter }],
      responses: done,
    },
  };
}

function send(operationId: string, content: JsonValue, required = true) {
  return {
    post: {
      operationId,
      tags: ["items"],
      requestBody: { required, content },
      responses: done,
    },
  };
}

const document = (paths: Raw) =>
  doc({
    openapi: "3.2.1",
    info: { title: "Representations", version: "1" },
    components: { schemas: { RecordItem: record, Ids: list, Name: nullable } },
    paths,
  });

const client = `
  const sent: Request[] = [];
  const {items} = api.createClient({
    baseUrl: "https://example.test",
    fetch: async request => {
      sent.push(new Request(request));
      return new Response(null, {status:204});
    }
  });
`;

async function exercise(source: ReturnType<typeof doc>, cases: string) {
  const result = await pets({ source });

  const path = await compileConsumer(
    result,
    `${client + cases}\nexport { sent };`
  );

  const { sent } = await vi.importActual<{ sent: Request[] }>(
    pathToFileURL(path).href
  );

  return sent;
}

describe("Fetch representation types", () => {
  it("ignores annotations on excluded alternatives in text and query inputs", async () => {
    const schema = {
      type: ["string", "object", "null"],
      not: {
        anyOf: [
          { type: "object", description: "No records" },
          { type: "null", title: "No nulls" },
        ],
      },
    };

    const source = document({
      "/text": send("text", { [plain]: { schema } }),
      "/xml": send("xml", { "application/xml": { schema } }),
      "/find": read("find", { schema }),
    });

    const result = await pets({ source });
    const codes = result.diagnostics.map((d) => d.code);

    expect(codes).not.toContain("INPUT_TEXT");
    expect(codes).not.toContain("INPUT_XML");
    await compileConsumer(
      result,
      `
      const text: api.TextInput = {body: "ok"};
      const xml: api.XmlInput = {body: "<ok/>"};
      const find: api.FindInput = {query: {q: "ok"}};
      // No object-valued alternative needs a supplied-key type parameter.
      type Unnecessary = /*TS2315*/api.FindInput<string>/*end*/;
    `
    );
  });

  it("preserves null items in JSON and excludes them from text fields", async () => {
    const repeated = { type: "array", items: nullable };
    const properties = { plain: repeated, quoted: repeated, extra: nullable };

    const schema = {
      type: "object",
      properties,
      required: ["plain", "quoted"],
    };

    const encoding = { quoted: { contentType: json } };
    const media = { schema, encoding };

    const source = document({
      "/submit": send("submit", { [form]: media }),
      "/upload": send("upload", { "multipart/form-data": media }),
    });

    const sent = await exercise(
      source,
      `
      await items.submit({body: {plain: ["ok"], quoted: [null], extra: null}});
      await items.upload({body: {plain: ["ok"], quoted: [null]}});
      function invalid() {
        // A text item cannot encode null.
        items.submit({body: {plain: [/*TS2322*/null/*end*/], quoted: ["ok"]}});
        // Each repeated text part needs a value.
        items.upload({body: {/*TS2322*/plain/*end*/: ["ok", null], quoted: ["ok"]}});
        // Omit the optional text part instead.
        items.upload({body: {plain: ["ok"], quoted: ["ok"], /*TS2322*/extra/*end*/: null}});
      }
    `
    );

    const [submit, upload] = sent;
    await expect(submit?.text()).resolves.toBe("plain=ok&quoted=null");
    const parts = await upload?.text();
    expect(parts).toContain('name="plain"\r\n\r\nok\r\n');
    expect(parts).toContain(
      'name="quoted"\r\nContent-Type: application/json\r\n\r\nnull\r\n'
    );
  });

  it.each(["3.1.2", "3.2.1"])(
    "keeps empty lists only where the form codec can send them in %s",
    { timeout: 30_000 },
    async (openapi) => {
      const schema = ref("Batch");
      const encoding = { ids: { contentType: json } };
      const multipart = "multipart/form-data";

      const source = doc({
        openapi,
        components: {
          schemas: {
            Ids: list,
            Batch: {
              type: "object",
              properties: { ids: ref("Ids"), optional: ref("Ids") },
              required: ["ids"],
            },
          },
        },
        paths: {
          "/submit": send("submit", { [form]: { schema, encoding } }),
          "/upload": send("upload", { [multipart]: { schema } }),
          "/save": send("save", { [json]: { schema } }),
        },
      });

      await compileConsumer(
        await pets({ source, client: false }),
        `
        const standalone: api.UploadInput = {body: {ids: [], optional: []}};
      `
      );

      const emptyIds =
        openapi === "3.1.2"
          ? "await items.submit({body: {ids: []}});"
          : `function invalidItems() {
          // An empty list sends no item.
          items.submit({body: {/*TS2322*/ids/*end*/: []}});
        }`;

      const sent = await exercise(
        source,
        `
        const empty: api.Batch = {ids: [], optional: []};
        await items.save({body: empty});
        await items.upload({body: {ids: [1]}});
        await items.submit({body: {ids: [1], optional: []}});
        function invalid() {
          // A required part must occur at least once.
          items.upload({body: {/*TS2322*/ids/*end*/: []}});
          // A supplied optional repeated part needs a value.
          items.upload({body: {ids: [1], /*TS2322*/optional/*end*/: []}});
        }
        ${emptyIds}
      `
      );

      const [save, upload, ...submissions] = sent;
      assert.isDefined(save);
      assert.isDefined(upload);
      await expect(save.json()).resolves.toStrictEqual({
        ids: [],
        optional: [],
      });
      const data = await upload.formData();
      expect(data.getAll("ids")).toStrictEqual(["1"]);

      const bodies = await Promise.all(
        submissions.map(async (request) => await request.text())
      );

      expect(bodies).toStrictEqual(
        openapi === "3.1.2" ? ["ids=%5B1%5D", "ids=%5B%5D"] : ["ids=1"]
      );
    }
  );

  it("keeps standalone contracts independent of Fetch and omits optional null text inputs", async () => {
    const source = document({
      "/ids": read("ids", { schema: ref("Ids") }),
      "/filter": read("filter", { schema: ref("Name") }),
      "/note": read("note", {
        required: false,
        content: { [plain]: { schema: nullable } },
      }),
    });

    const standalone = await pets({ source, client: false });

    await compileConsumer(
      standalone,
      `
        const empty: api.IdsInput = {query:{q:[]}};
        const nil: api.FilterInput = {query:{q:null}};
      `
    );

    const result = await pets({ source });
    expect(result.diagnostics).toStrictEqual([]);
    const sent = await exercise(source, "await items.note({query:{q:null}});");
    expect(sent.map((request) => request.url)).toStrictEqual([
      "https://example.test/note",
    ]);
  });

  it("keeps the original models and specialises named parameters by encoding", async () => {
    const source = document({
      "/query": read("query", { schema: ref("Name") }),
      "/optional": read("optional", { schema: ref("Name"), required: false }),
      "/ids": read("ids", { schema: ref("Ids") }),
      "/header": read("header", { in: "header", schema: ref("Ids") }),
      "/json": read("json", { content: { [json]: { schema: ref("Name") } } }),
      "/array": read("array", { content: { [json]: { schema: ref("Ids") } } }),
      "/tuple": read("tuple", {
        schema: { type: "array", prefixItems: [text, number], items: false },
      }),
    });

    const sent = await exercise(
      source,
      `
      const empty: api.Ids = [];
      const nil: api.Name = null;
      type Required = Assert<Equal<api.QueryInput["query"]["q"],string>>;
      type ArrayInput = Assert<Equal<api.IdsInput["query"]["q"],[number,...number[]]>>;
      if(false) {
        // Required fields must produce a value.
        items.query({query:{/*TS2322*/q/*end*/:nil}});
        // A plain array might be empty.
        items.ids({query:{/*TS2322*/q/*end*/:empty}});
        // Empty headers are omitted for empty arrays.
        items.header({headers:{/*TS2322*/q/*end*/:[]}});
        // The first tuple element is required by the encoding.
        items.tuple({query:{/*TS2322*/q/*end*/:[]}});
        // Keep the tuple's positional types.
        items.tuple({query:{q:[/*TS2322*/1/*end*/,/*TS2322*/"x"/*end*/]}});
      }
      await items.ids({query:{q:[1,2]}});
      await items.optional({query:{q:null}});
      await items.json({query:{q:nil}});
      await items.array({query:{q:empty}});
      await items.tuple({query:{q:["x",2]}});
    `
    );

    expect(sent.map((r) => new URL(r.url).search)).toStrictEqual([
      "?q=1&q=2",
      "",
      "?q=null",
      "?q=%5B%5D",
      "?q=x&q=2",
    ]);
  });

  it("preserves open optional fields across form and query projections", async () => {
    const schema = { type: "object", properties: { name: text } };
    const query = { schema, style: "deepObject", explode: true };

    const closed = closedObject({ length: number });

    const source = document({
      "/form": send("form", { [form]: { schema } }),
      "/upload": send("upload", { "multipart/form-data": { schema } }),
      "/required": read("required", query),
      "/optional": read("optional", { ...query, required: false }),
      "/closed": read("closed", { ...query, schema: closed }),
      "/named": read("named", {
        ...query,
        schema: closedObject(schema.properties),
      }),
      "/sized": send("sized", { [form]: { schema: closed } }),
    });

    const sent = await exercise(
      source,
      `
      interface Other { id: string }
      const other: Other = { id: "one" };
      await items.form({body: other});
      await items.upload({body: other});
      await items.required({query: {q: other}});
      await items.optional({query: {q: other}});
      declare const possible: { id?: string };
      declare const either: { id: string } | { code: number };
      const absent = {id: undefined};
      const wrongName = {name: 1, id: "one"};
      const nested = {name: "Ada", id: {nested: true}};
      const extraName = {name: "Ada", id: "one"};
      const extraLength = {length: 1, id: "one"};
      declare const mixed: {name: string} | {name: string, id: string};
      if (false) {
        items.closed({query: {q: {length: 1}}});
        items.named({query: {q: {name: "Ada"}}});
        items.sized({body: {}});
        items.closed({query: {/*TS2322*/q/*end*/: other}});
        items.named({query: {/*TS2322*/q/*end*/: other}});
        items.closed({query: {/*TS2322*/q/*end*/: extraLength}});
        items.named({query: {/*TS2322*/q/*end*/: extraName}});
        items.named({query: {/*TS2322*/q/*end*/: mixed}});
        items.sized({/*TS2559*/body/*end*/: other});
        items.required({query: {q: either}});
        items.required({query: {q: extraName}});
        items.required({query: {q: mixed}});
        items.required({query: {q: {name: "Ada", id: "one"}}});
        // A required expansion needs a defined field.
        items.required({query: {/*TS2322*/q/*end*/: {}}});
        items.required({query: {/*TS2322*/q/*end*/: absent}});
        items.required({query: {/*TS2375*/q/*end*/: possible}});
        // An extra field must still be encodable by deepObject.
        items.required({query: {q: {/*TS2322*/id/*end*/: {nested: true}}}});
        items.required({query: {/*TS2322*/q/*end*/: nested}});
        // A supplied field cannot change the declared type of name.
        items.required({query: {/*TS2322*/q/*end*/: wrongName}});
      }
    `
    );

    const uploaded = await sent[1]?.formData();
    await expect(sent[0]?.text()).resolves.toBe("id=one");
    expect(uploaded?.get("id")).toBe("one");
    expect(
      sent.slice(2).map((request) => new URL(request.url).search)
    ).toStrictEqual(["?q%5Bid%5D=one", "?q%5Bid%5D=one"]);
  });

  it("checks the supplied keys against each closed query alternative", async () => {
    const left = closedObject({ x: number });
    const right = closedObject({ y: number });
    const open = { type: "object", properties: { x: number, y: number } };
    const required = { ...left, required: ["x"] };

    const source = document({
      "/index": read("index", { schema: closedObject({ "0": number }) }),
      "/choice": read("choice", { schema: { anyOf: [left, right] } }),
      "/both": read("both", { schema: { allOf: [open, left] } }),
      "/required": read("required", { schema: required }),
      "/overlap": read("overlap", {
        schema: {
          allOf: [
            closedObject({ x: number, y: number }),
            closedObject({ y: number, z: number }),
          ],
        },
      }),
      "/alternatives": read("alternatives", {
        schema: { anyOf: [required, { ...right, required: ["y"] }] },
      }),
    });

    const sent = await exercise(
      source,
      `
      interface X { x: number }
      interface Y { y: number }
      const choices: (X | Y)[] = [{ x: 1 }, { y: 2 }];
      const both: X & Y = { x: 1, y: 2 };
      const x: X = { x: 6 };
      await items.index({query: {q: {0: 1}}});
      for (const q of choices) await items.choice({query: {q}});
      await items.both({query: {q: {x: 3}}});
      await items.required({query: {q: {x: 4}}});
      await items.overlap({query: {q: {y: 5}}});
      await items.alternatives({query: {q: x}});

      for (const attempt of [
        () => items.choice({query: {/*TS2322*/q/*end*/: both}}),
        () => items.both({query: {/*TS2322*/q/*end*/: both}}),
        () => items.required({query: {/*TS2322*/q/*end*/: both}}),
        () => items.overlap({query: {/*TS2322*/q/*end*/: x}}),
        () => items.alternatives({query: {/*TS2322*/q/*end*/: both}}),
      ]) {
        try {
          await attempt();
          throw new Error("Unexpected key reached Fetch");
        } catch (error) {
          if (!(error instanceof TypeError && error.message === "Invalid query parameter q")) throw error;
        }
      }
    `
    );

    expect(sent.map((request) => new URL(request.url).search)).toStrictEqual([
      "?0=1",
      "?x=1",
      "?y=2",
      "?x=3",
      "?x=4",
      "?y=5",
      "?x=6",
    ]);
  });

  it("checks the fields supplied for each required dictionary independently", async () => {
    const schema = { type: "object", additionalProperties: number };

    const source = document({
      "/filter": read("filter", { schema }),
      "/open": read("open", { schema: { type: "object" } }),
      "/optional": read("optional", { schema, required: false }),
      "/json": read("json", { content: { [json]: { schema } } }),
      "/both": {
        post: {
          ...send("both", {
            [json]: { schema: number },
            "*/*": { schema: text },
          }).post,
          parameters: [
            { in: "query", name: "x-filter", required: true, schema },
            { in: "header", name: "x-filter", required: true, schema },
          ],
        },
      },
    });

    const sent = await exercise(
      source,
      `
      const empty = {};
      const populated = { x: 1 };
      const fields = { "x-filter": populated };
      const missing = { "x-filter": empty };
      function forward<T extends Record<string, number>>(q: T) {
        return items.filter({query:{q}});
      }
      function withValue<T extends number>(x: T) {
        return items.filter({query:{q:{x}}});
      }
      declare const either: { x: number } | { y: number };
      if (false) {
        items.filter({query:{q:either}});
        // The supplied value has no keys.
        items.filter({query:{/*TS2322*/q/*end*/:empty}});
        // Undefined fields contribute nothing to the expansion.
        items.open({query:{/*TS2322*/q/*end*/:{x:undefined}}});
        // Inference must not override the declared value type.
        items.filter({query:{/*TS2322*/q/*end*/:{x:"bad"}}});
        // A populated header cannot supply the query.
        items.both({/*TS2322*/query/*end*/:missing,headers:fields,contentType:"application/json",body:1});
        // A populated query cannot supply the header.
        items.both({query:fields,/*TS2322*/headers/*end*/:missing,contentType:"application/json",body:1});
        // Media selection still applies to a generic request.
        items.both({query:fields,headers:fields,contentType:"application/json",/*TS2322*/body/*end*/:"bad"});
      }
      await items.filter({query:{q:populated}});
      await items.open({query:{q:{x:0,skip:undefined}}});
      await items.optional({query:{q:empty}});
      await items.json({query:{q:empty}});
      await items.both({query:fields,headers:fields,contentType:"application/json",body:1});
      const dynamic: Record<string, number> = {};
      try {
        await items.filter({query:{q:dynamic}});
        throw new Error("An empty dynamic dictionary reached Fetch");
      } catch (error) {
        if (!(error instanceof TypeError && error.message === "Missing query parameter q")) throw error;
      }
      dynamic.x = 2;
      await forward(dynamic);
      await withValue(3);
    `
    );

    expect(sent.map((r) => new URL(r.url).search)).toStrictEqual([
      "?x=1",
      "?x=0",
      "",
      "?q=%7B%7D",
      "?x=1",
      "?x=2",
      "?x=3",
    ]);
  });

  it("checks text and form content and flat objects at their own use sites", async () => {
    const typed = { schema: ref("RecordItem") };

    const whole = (name: string, type: string, schema: Raw) =>
      read(name, { in: "querystring", content: { [type]: { schema } } });

    const source = document({
      "/text": send("text", { [plain]: typed }),
      "/param": read("xml", { content: { "application/xml": typed } }),
      "/header": read("header", { in: "header", content: { [plain]: typed } }),
      "/whole": whole("whole", plain, { anyOf: [text, ref("RecordItem")] }),
      "/form": whole("form", form, { anyOf: [text, ref("RecordItem")] }),
      "/deep": read("deep", {
        style: "deepObject",
        explode: true,
        schema: {
          type: "object",
          properties: {
            key: nullable,
            child: ref("RecordItem"),
            count: number,
          },
        },
      }),
      "/reply": {
        get: {
          operationId: "reply",
          responses: {
            200: {
              description: "Result",
              content: { [plain]: typed, [json]: typed },
            },
          },
        },
      },
    });

    const result = await pets({ source });
    expect(result.diagnostics.map((d) => d.code)).toContain("INPUT_TEXT");

    const sent = await exercise(
      source,
      `
      const value: api.RecordItem = {name:"A"};
      type Decoded = Extract<api.ReplyResult["body"],{kind:"decoded"}>;
      type BadText = Assert<Equal<Extract<Decoded,{contentType:"text/plain"}>["data"],never>>;
      type GoodJson = Assert<Equal<Extract<Decoded,{contentType:"application/json"}>["data"],api.RecordItem>>;
      if(false) {
        // No object encoder for text/plain.
        items.text({/*TS2322*/body/*end*/:value});
        // Non-JSON parameters take scalar values.
        items.xml({query:{/*TS2322*/q/*end*/:value}});
        // Text header content does not encode objects.
        items.header({headers:{/*TS2322*/q/*end*/:value}});
        // A text query cannot represent an object.
        items.whole({/*TS2322*/query/*end*/:value});
        // A form query needs an object.
        items.form({/*TS2322*/query/*end*/:"x"});
        // deepObject values must be flat.
        items.deep({query:{q:{/*TS2322*/child/*end*/:value}}});
        // Individual members cannot be null.
        items.deep({query:{q:{/*TS2322*/key/*end*/:null}}});
      }
      await items.whole({query:"raw"});
      await items.form({query:value});
      await items.deep({query:{q:{key:"x",count:1}}});
    `
    );

    expect(sent.map((r) => new URL(r.url).search)).toStrictEqual([
      "?raw",
      "?name=A",
      "?q%5Bkey%5D=x&q%5Bcount%5D=1",
    ]);
  });

  it("excludes structured values and null only from binary uploads", async () => {
    const octets = "application/octet-stream";
    const schema = ref("RecordItem");
    const mixed = { anyOf: [schema, number, nullable, list] };

    const source = document({
      "/record": send("record", { [octets]: { schema } }),
      "/list": send("list", { [octets]: { schema: list } }),
      "/nil": send("nil", { [octets]: { schema: { type: "null" } } }),
      "/mixed": send("mixed", { "image/png": { schema: mixed } }),
      "/json": send("json", { [json]: { schema } }),
      "/toml": send("toml", { "application/toml": { schema: text } }),
      "/raw": send("raw", { [octets]: { schema: { items: number } } }),
    });

    const standalone = await pets({ source, client: false });
    expect(standalone.diagnostics).toStrictEqual([]);
    await compileConsumer(
      standalone,
      `
      type RecordBody = Assert<Equal<api.RecordInput["body"], api.RecordItem>>;
      type ListBody = Assert<Equal<api.ListInput["body"], number[]>>;
      type NullBody = Assert<Equal<api.NilInput["body"], null>>;
    `
    );

    const sent = await exercise(
      source,
      `
      type RecordBody = Assert<Equal<api.RecordInput["body"], never>>;
      type ListBody = Assert<Equal<api.ListInput["body"], never>>;
      type NullBody = Assert<Equal<api.NilInput["body"], never>>;
      type MixedBody = Assert<Equal<api.MixedInput["body"], string | number>>;
      type RawBody = Assert<Equal<api.RawInput["body"], Blob>>;
      const value: api.RecordItem = {name:"Tama"};
      await items.json({body:value});
      await items.mixed({body:42});
      await items.toml({body:'name = "Tama"'});
    `
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual(['{"name":"Tama"}', "42", 'name = "Tama"']);
    const result = await pets({ source });

    const warnings = result.diagnostics.filter(
      (d) => d.code === "INPUT_BINARY"
    );

    expect(warnings.map((d) => d.source?.pointer)).toStrictEqual([
      "/paths/~1list/post/requestBody/content/application~1octet-stream/schema",
      "/paths/~1mixed/post/requestBody/content/image~1png/schema",
      "/paths/~1nil/post/requestBody/content/application~1octet-stream/schema",
      "/paths/~1record/post/requestBody/content/application~1octet-stream/schema",
    ]);
  });

  it("sends binary strings as bounded bytes while keeping shared JSON strings", async () => {
    const file = { type: "string", contentEncoding: "binary", maxLength: 2 };
    const schema = ref("Data");

    const source = doc({
      openapi: "3.1.2",
      components: { schemas: { Data: file } },
      paths: {
        "/inline": send("inline", { "image/png": { schema: file } }),
        "/upload": send("upload", { "application/octet-stream": { schema } }),
        "/choice": send("choice", {
          "application/octet-stream": { schema: { anyOf: [schema, text] } },
        }),
        "/json": send("json", { [json]: { schema } }),
      },
    });

    const sent = await exercise(
      source,
      `
      type Model = Assert<Equal<api.Data, string>>;
      type Inline = Assert<Equal<api.InlineInput["body"], Blob>>;
      type File = Assert<Equal<api.UploadInput["body"], Blob>>;
      type Choice = Assert<Equal<api.ChoiceInput["body"], string | Blob>>;
      type Json = Assert<Equal<api.JsonInput["body"], string>>;
      const body = new Blob([Uint8Array.of(0, 255)]);
      await items.inline({body});
      await items.upload({body});
      await items.choice({body:"plain"});
      await items.json({body:"é"});
      for (const invalid of [new Blob(["abc"]), "é"]) {
        try {
          await items.upload({/*TS2322*/body/*end*/:invalid});
          throw new Error("Invalid upload reached Fetch");
        } catch (error) {
          if (!(error instanceof TypeError)) throw error;
        }
      }
    `
    );

    expect(
      sent.map((request) => request.headers.get("content-type"))
    ).toStrictEqual([
      "image/png",
      "application/octet-stream",
      "application/octet-stream",
      json,
    ]);

    for (const request of sent.slice(0, 2)) {
      await expect(request.bytes()).resolves.toStrictEqual(
        Uint8Array.of(0, 255)
      );
    }

    await expect(sent[2]?.text()).resolves.toBe("plain");
    await expect(sent[3]?.text()).resolves.toBe('"é"');
  });

  it("accepts bytes or a literal under a shared string declaration", async () => {
    const octets = "application/octet-stream";
    const bytes = { contentEncoding: "binary" };
    const literal = { const: "x" };
    const choice = { anyOf: [bytes, literal] };
    const combined = { allOf: [ref("Text"), ref("Choice")] };
    const mixed = { anyOf: [{ ...bytes, maxLength: 1 }, literal, record] };

    const source = doc({
      openapi: "3.2.1",
      components: {
        schemas: { Text: { ...text, maxLength: 1 }, Choice: choice },
      },
      paths: {
        "/inline": send("inline", {
          [octets]: { schema: { ...text, ...choice } },
        }),
        "/combined": send("combined", { [octets]: { schema: combined } }),
        "/mixed": send("mixed", { [octets]: { schema: mixed } }),
      },
    });

    const sent = await exercise(
      source,
      `
      type Inline = Assert<Equal<api.InlineInput["body"], Blob | "x">>;
      type Combined = Assert<Equal<api.CombinedInput["body"], Blob | "x">>;
      type Mixed = Assert<Equal<api.MixedInput["body"], Blob | "x">>;
      for (const send of [items.inline, items.combined, items.mixed]) {
        await send({body:new Blob([Uint8Array.of(255)])});
        await send({body:"x"});
      }
      try {
        await items.combined({body:new Blob(["ab"])});
        throw new Error("Oversized upload reached Fetch");
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
      }
    `
    );

    const payloads = await Promise.all(
      sent.map(async (request) => [...(await request.bytes())])
    );

    expect(payloads).toStrictEqual([[255], [120], [255], [120], [255], [120]]);
    const result = await pets({ source });
    expect(
      result.diagnostics.filter((d) => d.code === "INPUT_BINARY")
    ).toMatchObject([
      {
        source: {
          pointer:
            "/paths/~1mixed/post/requestBody/content/application~1octet-stream/schema",
        },
      },
    ]);
  });

  it("applies string guards and byte limits to encoded alternatives", async () => {
    const bytes = { contentEncoding: "binary", maxLength: 1 };
    const binary = { ...text, ...bytes };
    const octets = "application/octet-stream";
    const branch = (key: "then", value: Raw = binary) => ({ [key]: value });
    const small = ref("Small");

    const split = {
      type: ["string", "integer"],
      if: text,
      ...branch("then"),
      else: { ...number, minimum: 2 },
    };

    const guarded = {
      ...text,
      if: { anyOf: [text, number] },
      ...branch("then"),
      else: false,
    };

    const bounded = { anyOf: [binary, { not: text }] };
    const textOnly = { if: text, ...branch("then", text), else: small };

    const only = (constraint: Raw) => ({
      ...text,
      anyOf: [{ ...bytes, ...constraint }, { const: "ok" }],
    });

    const upload = (name: string, schema: Raw) =>
      send(name, { [octets]: { schema } });

    const paths = {
      "/split": upload("split", split),
      "/guarded": upload("guarded", guarded),
      "/bounded": upload("bounded", { ...text, ...bounded }),
      "/choice": upload("choice", bounded),
      "/plain": upload("plain", textOnly),
      "/typed": upload("typed", { ...text, ...textOnly }),
      "/singleton": upload("singleton", {
        if: text,
        ...branch("then", { type: ["string"] }),
        else: small,
      }),
      "/mixed": upload("mixed", {
        type: ["string", "integer"],
        ...textOnly,
        else: { anyOf: [small, number] },
      }),
      "/either": upload("either", { anyOf: [textOnly, binary] }),
      "/minimum": upload("minimum", only({ minimum: 1 })),
      "/properties": upload("properties", only({ properties: { x: text } })),
      "/size": upload("size", {
        if: small,
        ...branch("then", text),
        else: { ...text, contentEncoding: "binary" },
      }),
      "/nested": upload("nested", { anyOf: [small, { not: { not: small } }] }),
    };

    const source = doc({
      openapi: "3.2.1",
      components: { schemas: { Small: binary } },
      paths,
    });

    const sent = await exercise(
      source,
      `
      type Split = Assert<Equal<api.SplitInput["body"], Blob | number>>;
      type Guarded = Assert<Equal<api.GuardedInput["body"], Blob>>;
      type Bounded = Assert<Equal<api.BoundedInput["body"], Blob>>;
      type Plain = Assert<Equal<api.PlainInput["body"], string>>;
      type Typed = Assert<Equal<api.TypedInput["body"], string>>;
      type Singleton = Assert<Equal<api.SingletonInput["body"], string>>;
      type Mixed = Assert<Equal<api.MixedInput["body"], string | number>>;
      type Either = Assert<Equal<api.EitherInput["body"], string | Blob>>;
      type Minimum = Assert<Equal<api.MinimumInput["body"], Blob | "ok">>;
      type Properties = Assert<Equal<api.PropertiesInput["body"], Blob | "ok">>;
      async function reject(call: Promise<unknown>) {
        try {
          await call;
          throw new Error("Invalid body reached Fetch");
        } catch (error) {
          if (!(error instanceof TypeError)) throw error;
        }
      }
      for (const send of [items.split, items.guarded, items.bounded, items.minimum, items.properties]) {
        await send({body:new Blob([Uint8Array.of(255)])});
        await reject(send({body:new Blob(["ab"])}));
        await reject(send({/*TS2322*/body/*end*/:"x"}));
      }
      await items.split({body:2});
      await reject(items.split({body:1}));
      await items.choice({body:new Blob([Uint8Array.of(255)])});
      await items.choice({body:5});
      await items.choice({body:true});
      await reject(items.choice({body:new Blob(["ab"])}));
      await reject(items.choice({/*TS2322*/body/*end*/:"x"}));
      await items.minimum({body:"ok"});
      await items.properties({body:"ok"});
      await items.size({body:"a"});
      await items.size({body:new Blob(["xy"])});
      await reject(items.size({body:"xy"}));
      await items.nested({body:"a"});
      await items.plain({body:"ok"});
      await reject(items.typed({/*TS2322*/body/*end*/:new Blob(["a"])}));
      await reject(items.singleton({/*TS2322*/body/*end*/:new Blob(["a"])}));
      await items.mixed({body:"a"});
      await items.mixed({body:2});
      await reject(items.mixed({/*TS2322*/body/*end*/:new Blob(["a"])}));
      await items.either({body:new Blob(["a"])});
      await reject(items.either({body:new Blob(["ab"])}));
    `
    );

    const payloads = await Promise.all(
      sent.map(async (request) => [...(await request.bytes())])
    );

    expect(payloads).toStrictEqual([
      [255],
      [255],
      [255],
      [255],
      [255],
      [50],
      [255],
      [53],
      [116, 114, 117, 101],
      [111, 107],
      [111, 107],
      [97],
      [120, 121],
      [97],
      [111, 107],
      [97],
      [50],
      [97],
    ]);
  });

  it("rejects structured XML even beside an unconstrained alternative", async () => {
    const schema = { anyOf: [{}, ref("RecordItem")] };
    const content = { "application/xml": { schema }, [json]: { schema } };

    const source = document({
      "/mixed": {
        post: {
          ...send("mixed", content).post,
          responses: { 200: { description: "Result", content } },
        },
      },
    });

    const result = await pets({ source });
    expect(
      result.diagnostics.filter((d) => d.code === "INPUT_XML")
    ).toHaveLength(2);
    await compileConsumer(
      result,
      `
      const record = {name:"Tama"};
      const text: api.MixedInput = {contentType:"application/xml",body:"<pet/>"};
      const json: api.MixedInput = {contentType:"application/json",body:record};
      // The unconstrained branch has no XML object encoder.
      const /*TS2322*/bad/*end*/: api.MixedInput = {contentType:"application/xml",body:record};
      type Data = Extract<api.MixedResult["body"],{kind:"decoded",contentType:"application/xml"}>["data"];
      // The XML decoder never constructs a record.
      const /*TS2322*/structured/*end*/: Data = record;
      const decoded: Data = "<pet/>";
    `
    );
  });

  it.each(["3.0.4", "3.1.2"])(
    "identifies null as the unsupported XML alternative in %s",
    async (openapi) => {
      const schema =
        openapi === "3.0.4" ? { type: "string", nullable: true } : nullable;

      const source = doc({
        openapi,
        info: { title: "XML", version: "1" },
        paths: { "/text": send("text", { "application/xml": { schema } }) },
      });

      const result = await pets({ source });
      const warnings = result.diagnostics.filter((d) => d.code === "INPUT_XML");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.message).toContain("null");
      await compileConsumer(
        result,
        `
      type Body = Assert<Equal<api.TextInput["body"], string>>;
      // Raw XML cannot represent null.
      const bad: api.TextInput = {/*TS2322*/body/*end*/:null};
    `
      );
    }
  );

  it("preserves imported branded scalars and bounds unknown text", async () => {
    const source = document({
      "/brand": send("brand", {
        "application/xml": { schema: { ...nullable, format: "xml" } },
      }),
      "/raw": send("raw", { [plain]: { schema: {} } }),
    });

    const result = await pets({
      source,
      plugins: [
        {
          name: "branded",
          mapScalar: ({ format }) =>
            format === "xml" ? { name: "XmlText", from: "domain" } : undefined,
        },
      ],
    });

    const issues = await consumerDiagnostics(
      result,
      `
      import type {XmlText} from "domain";
      type Brand = Assert<Equal<api.BrandInput["body"],XmlText>>;
      const raw:api.RawInput = {body:"ok"};
      // Text content cannot serialise a JSON object.
      const wrong:api.RawInput = {body:{/*TS2353*/name/*end*/:"A"}};
    `,
      'declare module "domain" {export type XmlText = string & {readonly tag: "xml"}}'
    );

    expect(issues).toStrictEqual([]);
  });

  it("prefers exact media, then group ranges, then global ranges at the call site", async () => {
    const content = {
      "*/*": { schema: { type: "boolean" } },
      "application/*": { schema: text },
      [json]: { schema: number },
      "application/json;v=2": { schema: { type: "boolean" } },
    };

    const source = document({
      "/send": send("send", content),
      "/optional": send("optional", content, false),
      "/charset": send("charset", {
        "application/*": { schema: text },
        "application/json;charset=utf-8": { schema: number },
        "application/json;v=2": { schema: { type: "boolean" } },
        "application/json;v=2;charset=utf-8": { schema: number },
      }),
    });

    const sent = await exercise(
      source,
      `
      const wrong = {contentType:"application/json", body:"oops"} as const;
      if(false) {
        // A group range cannot shadow a concrete schema.
        items.send(/*TS2345*/wrong/*end*/);
        // Explicit input specialisation checks the media type.
        const /*TS2322*/typed/*end*/:api.SendInput<"application/json"> = wrong;
        // JSON defaults to UTF-8 when charset is absent.
        items.charset({contentType:"application/json",/*TS2322*/body/*end*/:"wrong"});
        // Implicit UTF-8 cannot outrank a direct tie.
        items.charset({contentType:"application/json;v=2",/*TS2322*/body/*end*/:3});
        // The global range cannot shadow the group.
        items.send({contentType:"application/report+json",/*TS2322*/body/*end*/:true});
        // The versioned type overrides plain JSON.
        items.send({contentType:"application/json;v=2",/*TS2322*/body/*end*/:2});
        // An optional body still requires a matching type.
        items.optional({contentType:"application/json",/*TS2322*/body/*end*/:"bad"});
      }
      await items.send({contentType:"application/json",body:1});
      await items.send({contentType:"application/json;v=2",body:false});
      await items.send({contentType:"application/report+json",body:"ok"});
      await items.send({contentType:"text/plain",body:true});
      await items.charset({contentType:"application/json",body:42});
      await items.charset({contentType:"application/json;v=2",body:true});
      await items.charset({contentType:"application/json;v=2; charset=UTF-8",body:3});
      await items.optional();
    `
    );

    await expect(
      Promise.all(sent.map(async (r) => await r.text()))
    ).resolves.toStrictEqual([
      "1",
      "false",
      '"ok"',
      "true",
      "42",
      "true",
      "3",
      "",
    ]);
  });
});
