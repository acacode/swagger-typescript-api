import { pathToFileURL } from "node:url";

import { assert, describe, expect, it, vi } from "vitest";

import { generate } from "../../src/index.ts";
import type { JsonValue, Raw } from "../../src/ir.ts";
import { parts as formParts } from "../conformance/transport.ts";
import { compileConsumer, consumerDiagnostics } from "../consumer.ts";
import {
  contents,
  doc,
  fetchModes,
  generateForMode,
  pets,
  success,
} from "../support.ts";
import type { FetchMode } from "../support.ts";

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

const requiredObject = (properties: Raw) => ({
  ...closedObject(properties),
  required: Object.keys(properties),
});

const requiredField = (name: string, schema: JsonValue = true) => ({
  type: "object",
  properties: { [name]: schema },
  required: [name],
});

const objectOrList = (properties: Raw) => ({
  schema: {
    anyOf: [
      { type: "object", properties, required: Object.keys(properties) },
      list,
    ],
  },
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

async function exercise(
  source: ReturnType<typeof doc>,
  cases: string,
  mode: FetchMode = "zod"
) {
  const result = await generateForMode(source, mode);

  const path = await compileConsumer(
    result,
    `${client + cases}\nexport { sent };`
  );

  const { sent } = await vi.importActual<{ sent: Request[] }>(
    pathToFileURL(path).href
  );

  return sent;
}

describe.each(fetchModes)("Request representations (%s)", (mode) => {
  it("limits structured alternatives of a binary range to encodable media types", async () => {
    const file = { ...text, format: "binary" };

    const source = document({
      "/pick": send("pick", {
        "application/*": { schema: { oneOf: [file, record] } },
      }),
      "/all": send("all", { "*/*": { schema: { anyOf: [record, file] } } }),
    });

    const sent = await exercise(
      source,
      `
        const body = {name: "ok"};
        const bytes = new Blob(["<x/>"]);
        type Xml = Extract<api.PickInput<"application/xml">, { contentType: string }>;
        type FileOnly = Assert<Equal<Xml["body"], Blob>>;
        if (false) {
          const xml = {contentType:"application/xml", body} as const;
          const octets = {contentType:"application/octet-stream", body} as const;
          const text = {contentType:"text/plain", body} as const;
          items.pick(/*TS2345*/xml/*end*/);
          items.pick(/*TS2345*/octets/*end*/);
          items.all(/*TS2345*/text/*end*/);
        }
        await items.pick({contentType:"application/json",body});
        await items.pick({contentType:"application/xml",body:bytes});
        await items.all({contentType:"application/vnd.test+json",body});
        await items.all({contentType:"multipart/form-data;boundary=x",body:new Blob(["--x--"])});
      `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      '{"name":"ok"}',
      "<x/>",
      '{"name":"ok"}',
      "--x--",
    ]);
  });

  it("selects the text or binary projection only after matching the requested media type", async () => {
    const file = { type: "string", contentEncoding: "binary", maxLength: 3 };
    const schema = ref("Data");

    const source = doc({
      openapi: "3.1.2",
      components: { schemas: { Data: file } },
      paths: {
        "/pick": send("pick", {
          "application/*": { schema: { anyOf: [text, record] } },
        }),
        "/upload": send("upload", { "application/*": { schema } }, false),
        "/text": send("text", { "text/*": { schema } }),
        "/exact": send("exact", {
          "*/*": { schema },
          "application/octet-stream": { schema: number },
        }),
      },
    });

    const sent = await exercise(
      source,
      `
      const body = new Blob([Uint8Array.of(0,255,1)], { type:"application/octet-stream" });
      type Choice = api.PickInput<"application/json" | "application/xml">;
      type Xml = Extract<Choice, {contentType:"application/xml"}>;
      type XmlText = Assert<Equal<Xml["body"],string>>;
      declare const stored: Choice;
      const invalid = {contentType:"Application/Report+XML;v=1", body:{name:"x"}} as const;
      if(false) {
        items.pick(stored);
        items.pick(/*TS2345*/invalid/*end*/);
        items.text({/*TS2322*/body/*end*/:body});
        items.text({contentType:"text/xml", /*TS2322*/body/*end*/:body});
        items.exact({contentType:"application/sdp", body:"ok"});
        items.pick({contentType:'application/json;CHARSET="UtF-8"',body:{name:"x"}});
        items.upload({contentType:"application/octet-stream;charset=ascii",body});
        items.pick({contentType:"application/json;charset=ascii",/*TS2322*/body/*end*/:"bad"});
        items.exact({contentType:"application/octet-stream;charset=ascii",/*TS2322*/body/*end*/:7});
        items.text({contentType:"text/plain;charset=latin1",/*TS2322*/body/*end*/:"bad"});
        items.exact({contentType:"image/png", body});
        items.exact({contentType:"application/report+xml", body:"ok"});
        items.upload({contentType:"application/octet-stream", /*TS2322*/body/*end*/:"ok"});
        items.upload({contentType:"application/json", /*TS2322*/body/*end*/:body});
        items.exact({contentType:"application/octet-stream", /*TS2322*/body/*end*/:body});
      }
      await items.pick({contentType:"application/xml",body:"<x/>"});
      await items.pick({contentType:"application/report+json",body:{name:"x"}});
      await items.upload({contentType:"Application/Octet-Stream; v=1",body});
      await items.upload({body});
      await items.upload({contentType:"application/json",body:"ok"});
      await items.upload({contentType:"application/xml",body:"ok"});
      await items.upload();
      await items.exact({contentType:"application/octet-stream",body:7});
      ${
        mode === "zod"
          ? `
      try {
        await items.upload({contentType:"application/octet-stream",body:new Blob(["long"])});
        throw new Error("Oversized binary body reached Fetch");
      } catch (error) {
        if (!(error instanceof TypeError && error.message === "Invalid request body")) throw error;
      }`
          : ""
      }
    `,
      mode
    );

    const [xml, data, explicit, implicit, jsonBody, textBody, empty, exact] =
      sent;

    for (const upload of [explicit, implicit]) {
      await expect(upload?.bytes()).resolves.toStrictEqual(
        Uint8Array.of(0, 255, 1)
      );
    }

    expect(empty?.body).toBeNull();

    const texts = await Promise.all(
      [xml, data, jsonBody, textBody, exact].map(
        async (request) => await request?.text()
      )
    );

    expect(texts).toStrictEqual(["<x/>", '{"name":"x"}', '"ok"', "ok", "7"]);
  });

  it("checks each body against its own content type in either union order", async () => {
    const data = { schema: { type: "object", properties: { name: text } } };
    const file = { schema: { type: "string", contentEncoding: "binary" } };

    const source = document({
      "/pick": send("pick", { [json]: data, "application/octet-stream": file }),
      "/range": send("range", { [json]: data, "application/*": file }, false),
      "/raw": send("raw", { [json]: {}, "application/*": {} }, false),
      "/form": send("form", { [json]: {}, [form]: {} }, false),
    });

    const sent = await exercise(
      source,
      `
      const bytes = {contentType:"application/octet-stream",body:new Blob(["raw"])} as const;
      const note = {contentType:"application/json",body:{name:"Sue"}} as const;
      const fields = {contentType:"application/x-www-form-urlencoded",body:new URLSearchParams("name=Sue")} as const;
      const call = {signal:new AbortController().signal};
      declare const stored: api.PickInput;
      declare const optional: api.FormInput | undefined;
      declare const yes: boolean;
      if (false) {
        items.pick(stored);
        items.pick(/*TS2345*/{}/*end*/);
        items.range(yes ? {} : note);
        items.range(yes ? note : undefined, call);
        items.form(optional, call);
        items.form();
        items.form({}, undefined);
        const args: Parameters<typeof items.form> = [fields, call];
        items.form(...args);
        const forward: (input?: api.FormInput, options?: typeof call) => Promise<api.FormResult> = items.form;
        forward(optional);
        type Media = "application/json" | "application/octet-stream";
        type Callback<Input, Result> = (input?: Input, options?: api.CallOptions) => Promise<Result>;
        const range: Callback<api.RangeInput<Media>, api.RangeResult> = items.range;
        const raw: Callback<api.RawInput<Media>, api.RawResult> = items.raw;
        const /*TS2322*/narrowRange/*end*/: typeof items.range = range;
        const /*TS2322*/narrowRaw/*end*/: typeof items.raw = raw;
        type Invalid = {contentType:"application/json",body:Blob};
        const /*TS2322*/badRange/*end*/: Callback<Invalid, api.RangeResult> = items.range;
        const /*TS2322*/badRaw/*end*/: Callback<Invalid, api.RawResult> = items.raw;
        const /*TS2322*/badForm/*end*/: Callback<Invalid, api.FormResult> = items.form;
        const invalidForm = yes ? note : {...fields, body:bytes.body};
        const invalidJson = yes ? {...note, body:bytes.body} : fields;
        items.form(/*TS2345*/invalidForm/*end*/);
        items.form(/*TS2345*/invalidJson/*end*/);
        items.pick({contentType:note.contentType,body:{name:"Sue",/*TS2353*/extra/*end*/:1}});
        items.range({contentType:note.contentType,body:{name:"Sue",/*TS2345*/extra/*end*/:1}});
      }
      const upload = (binary: boolean) => binary ? bytes : note;
      const reverse = (json: boolean) => json ? note : bytes;
      const update = (encoded: boolean) => encoded ? fields : note;
      await items.pick(upload(true));
      await items.pick(reverse(true));
      await items.range(upload(false));
      await items.range(reverse(false));
      await items.form(update(true));
      await items.form(update(false));
      await items.range(undefined, call);
      await items.form(undefined, call);
    `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      "raw",
      '{"name":"Sue"}',
      '{"name":"Sue"}',
      "raw",
      "name=Sue",
      '{"name":"Sue"}',
      "",
      "",
    ]);
  });

  it("checks supplied form fields separately from same-name JSON members", async () => {
    const filter = { type: "object", properties: { known: text } };
    const style = { style: "deepObject" };

    const content = {
      [json]: {},
      [form]: {
        schema: {
          type: "object",
          required: ["filter"],
          properties: { filter, optional: filter },
        },
        encoding: { filter: style, optional: style },
      },
    };

    const source = document({
      "/send": send("send", content),
      "/numeric": send("numeric", {
        [json]: {},
        [form]: {
          schema: {
            type: "object",
            required: ["0"],
            properties: { "0": filter },
          },
          encoding: { "0": style },
        },
      }),
      "/range": send("range", { ...content, "application/*": {} }),
      "/optional": send("optional", { ...content, "application/*": {} }, false),
      "/variants": send("variants", {
        [`${form};v=1`]: content[form],
        [`${form};v=2`]: {
          ...content[form],
          encoding: { filter: { style: "form", explode: false } },
        },
        "application/*": {},
      }),
    });

    const sent = await exercise(
      source,
      `
      const contentType = "application/x-www-form-urlencoded";
      const fields = {contentType,body:{filter:{other:"ok"}}} as const;
      const nested = {known:"x",other:{bad:1}};
      const invalid = {contentType,body:{filter:nested}} as const;
      const note = {contentType:"application/json",body:{filter:nested}} as const;
      const simple = {contentType:note.contentType,body:{filter:{known:"x"}}} as const;
      const select = (form: boolean) => form ? fields : note;
      const reverse = (form: boolean) => form ? simple : fields;
      const charset = "application/x-www-form-urlencoded; charset=UTF-8";
      declare const yes: boolean;
      type Input = api.RangeInput<typeof contentType, {other:string}>;
      const stored: Input = fields;
      const forward: (input: Input) => Promise<api.RangeResult> = items.range;
      interface Basic {filter:{x:string}}
      interface Extended extends Basic {optional:{y:string}}
      const formBody = (more:boolean): Basic | Extended =>
        more ? {filter:{x:"hi"},optional:{y:"world"}} : {filter:{x:"hi"}};
      if (false) {
        const bad: Basic | (Basic & {optional: typeof nested}) =
          yes ? {filter:{x:"hi"}} : {filter:{x:"hi"},optional:nested};
        items.send(/*TS2345*/{contentType,body:bad}/*end*/);
        const numeric = {contentType,body:{0:nested}} as const;
        items.numeric(/*TS2345*/numeric/*end*/);
        items.range(/*TS2345*/invalid/*end*/);
        items.range(/*TS2345*/yes ? simple : invalid/*end*/);
        items.send(/*TS2345*/yes ? invalid : simple/*end*/);
        const extra = {contentType,body:{filter:{known:"x"},optional:nested}} as const;
        items.range(/*TS2345*/extra/*end*/);
        items.send(reverse(true));
        items.range(select(true));
        items.optional(yes ? fields : undefined);
        items.variants(yes
          ? {contentType:"application/x-www-form-urlencoded;v=1",body:{filter:{known:"a"}}} as const
          : {contentType:"application/x-www-form-urlencoded;v=2",body:{filter:{other:"z"}}} as const);
      }
      await items.range({contentType:charset,body:{filter:{other:"ok"}}});
      await forward(stored);
      await items.range(reverse(false));
      await items.send(select(true));
      await items.optional(select(false));
      await items.send({contentType,body:formBody(false)});
      await items.range({contentType,body:formBody(true)});
      await items.numeric({contentType,body:{0:{known:"abc"}}});
    `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      "filter%5Bother%5D=ok",
      "filter%5Bother%5D=ok",
      "filter%5Bother%5D=ok",
      "filter%5Bother%5D=ok",
      '{"filter":{"known":"x","other":{"bad":1}}}',
      "filter%5Bx%5D=hi",
      "filter%5Bx%5D=hi&optional%5By%5D=world",
      "0%5Bknown%5D=abc",
    ]);
  });

  it("keeps encoded transports out of open JSON and URL form requests", async () => {
    const source = doc({
      openapi: "3.2.1",
      components: { schemas: { Free: {} } },
      paths: {
        "/json": send("json", { [json]: {} }),
        "/open": send("open", { [json]: { schema: {} } }, false),
        "/vendor": send("vendor", {
          "application/note+json": { schema: ref("Free") },
        }),
        "/pick": send("pick", { [json]: {}, "application/*": {} }),
        "/range": send("range", { "application/*": { schema: {} } }),
        "/version": send("version", {
          "application/*": {},
          "application/json;v=1": {},
        }),
        "/form": send("form", { [form]: {} }),
        "/fields": send("fields", { [form]: { schema: {} } }),
      },
    });

    const sent = await exercise(
      source,
      `
      const contentType = "application/json";
      const raw = new Blob(["{}"], {type:contentType});
      const encoded = new URLSearchParams({v:"a b"});
      const multipart = new FormData();
      const stored = {body:raw};
      interface Value { name: string }
      const value: Value = {name:"ok"};
      declare const dynamic: unknown;
      if (false) {
        items.json({/*TS2322*/body/*end*/:raw});
        items.open(/*TS2345*/stored/*end*/);
        items.vendor({/*TS2322*/body/*end*/:encoded});
        items.json({/*TS2322*/body/*end*/:multipart});
        items.json({/*TS2322*/body/*end*/:undefined});
        items.json({/*TS2322*/body/*end*/:Symbol()});
        items.json({/*TS2322*/body/*end*/:()=>1});
        items.json({body:dynamic});
        items.open({body:undefined});
        items.pick({contentType,/*TS2322*/body/*end*/:raw});
        items.version({contentType:"application/json;v=1",/*TS2322*/body/*end*/:raw});
        items.version({contentType:"application/json;v=2",body:raw});
        items.range({contentType:"application/json;charset=ascii",body:raw});
        items.range({contentType,/*TS2740*/body/*end*/:encoded});
        items.range({contentType,/*TS2740*/body/*end*/:multipart});
        items.form({/*TS2322*/body/*end*/:raw});
        items.form({/*TS2322*/body/*end*/:null});
        items.fields({/*TS2322*/body/*end*/:multipart});
        items.fields({/*TS2322*/body/*end*/:[]});
      }
      await items.json({body:value});
      await items.open();
      await items.open({body:null});
      await items.vendor({body:{toJSON(){return [1,false]}}});
      await items.pick({contentType:"application/note+json",body:raw});
      await items.range({body:raw});
      await items.range({contentType,body:{name:"ok"}});
      await items.form({body:{q:"one"}});
      await items.form({body:encoded});
      await items.fields({body:value});
      await items.fields({body:"x=1"});
      await items.range({contentType:"application/x-www-form-urlencoded",body:encoded});
    `,
      mode
    );

    expect(sent[1]?.body).toBeNull();
    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      '{"name":"ok"}',
      "",
      "null",
      "[1,false]",
      "{}",
      "{}",
      '{"name":"ok"}',
      "q=one",
      "v=a+b",
      "name=ok",
      "x=1",
      "v=a+b",
    ]);
  });

  it("checks a stored object's own keys across scalar, array and object alternatives", async () => {
    const paths: Raw = {};
    const calls: string[] = [];
    const array = { items: number };

    function check(
      field: string,
      presence: "required" | "optional",
      property: true | Raw = true
    ) {
      const required = presence === "required";

      const object = {
        properties: { [field]: property },
        additionalProperties: false,
        ...(required && { required: [field] }),
      };

      for (const placement of [
        { ...object, allOf: [array] },
        { allOf: [{ ...object, ...array }] },
        { allOf: [object, array] },
      ]) {
        for (const constraint of [{}, { minLength: 1 }]) {
          const id = calls.length;
          const name = `saveField${id}`;

          const schema = {
            type: ["object", "array", "string"],
            ...constraint,
            ...placement,
          };

          paths[`/${name}`] = send(name, { [json]: { schema } });
          calls.push(`
            interface Own${id} { ${field}: ${property === true ? "unknown" : "string"} }
            declare const own${id}: Own${id};
            declare const stored${id}: {body: Own${id}} | {body: Own${id} & Other};
            declare const valid${id}: {body: number[]} | {body: Own${id}};
            const input${id}: api.SaveField${id}Input = valid${id};
            const unrelated${id}: api.SaveField${id}Input = {/*TS2322*/body/*end*/:other};
            const empty${id}: api.SaveField${id}Input = {${required ? "/*TS2322*/body/*end*/" : "body"}:{}};
            items.${name}({body:own${id}});
            items.${name}(valid${id});
            items.${name}(/*TS2345*/stored${id}/*end*/);
            items.${name}({/*TS2322*/body/*end*/:other});
            items.${name}({${required ? "/*TS2322*/body/*end*/" : "body"}:{}});
          `);
        }
      }
    }

    check("0", "required", text);

    for (const field of [
      "constructor",
      "hasOwnProperty",
      "isPrototypeOf",
      "propertyIsEnumerable",
      "toLocaleString",
      "toString",
      "valueOf",
    ]) {
      check(field, "required");
    }

    for (const field of [
      "toExponential",
      "toFixed",
      "toLocaleString",
      "toPrecision",
      "toString",
      "valueOf",
    ]) {
      check(field, "optional", text);
      check(field, "optional");
    }

    const issues = await consumerDiagnostics(
      await generateForMode(document(paths), mode),
      `
      interface Other { other: number }
      declare const items: api.Client["items"], other: Other;
      ${calls.join("\n")}
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks named interfaces against the fields of closed JSON bodies", async () => {
    const shared = {
      type: "object",
      allOf: [
        { type: "object", properties: { constructor: text } },
        ref("RecordItem"),
      ],
      unevaluatedProperties: false,
    };

    const own = {
      ...closedObject({ toString: true, a: text }),
      oneOf: [{ required: ["toString"] }, { required: ["other"] }],
    };

    const labelled = {
      allOf: [
        { ...closedObject({ name: text }), required: ["name"] },
        { type: "object", additionalProperties: true },
      ],
    };

    const dictionary = {
      allOf: [
        { ...closedObject({ name: text, age: number }), required: ["name"] },
        { type: "object", additionalProperties: text },
      ],
    };

    const sent = await exercise(
      document({
        "/shared": send("shared", { [json]: { schema: shared } }),
        "/empty": send("empty", { [json]: { schema: closedObject({}) } }),
        "/own": send("own", { [json]: { schema: own } }),
        "/dict": send("dict", { [json]: { schema: dictionary } }),
        "/branch": send("branch", {
          [json]: { schema: { anyOf: [labelled, dictionary] } },
        }),
      }),
      `
      interface Empty {}
      interface Factory {
        new(): object;
        [Symbol.hasInstance](value: unknown): boolean;
      }
      interface RecordBody { name: string }
      interface Own { toString: number }
      interface Wrong extends RecordBody { age: number }
      type EmptyIndex = Assert<Equal<api.EmptyInput["body"][string], never>>;
      type SharedIndex = Assert<Equal<api.SharedInput["body"][string], unknown>>;
      const empty: Empty = {};
      const body: RecordBody = {name:"book"};
      const own: Own = {toString: 42};
      const stored = {body: own};
      declare const maybe: RecordBody & {age?: number};
      declare const branded: {body: RecordBody} | {body: RecordBody & symbol};
      declare const missing: {body: Own} | {body: {a: string}};
      if(false) {
        const factory: Factory = class {};
        const extra: Wrong = { ...body, age: 1 };
        const absent = {a:"x"};
        items.shared({/*TS2322*/body/*end*/:extra});
        items.shared({/*TS2322*/body/*end*/:empty});
        items.shared({/*TS2322*/body/*end*/:maybe});
        items.shared(/*TS2345*/branded/*end*/);
        items.own(/*TS2345*/missing/*end*/);
        items.dict({/*TS2322*/body/*end*/:extra});
        items.branch({/*TS2322*/body/*end*/:extra});
        items.branch({body});
        items.empty({/*TS2322*/body/*end*/:body});
        items.empty({/*TS2322*/body/*end*/:[]});
        items.empty({/*TS2322*/body/*end*/:new Blob()});
        items.empty({/*TS2322*/body/*end*/:()=>1});
        items.empty({/*TS2322*/body/*end*/:factory});
        items.own({/*TS2322*/body/*end*/:absent});
      }
      await items.shared({body});
      await items.empty({body:empty});
      await items.own(stored);
      await items.dict({body});
    `,
      mode
    );

    await expect(sent[0]?.text()).resolves.toBe('{"name":"book"}');
    await expect(sent[1]?.text()).resolves.toBe("{}");
    await expect(sent[2]?.text()).resolves.toBe('{"toString":42}');
    await expect(sent[3]?.text()).resolves.toBe('{"name":"book"}');
  });

  it("keeps overlapping closed choices strict for named request bodies", async () => {
    const named = { required: ["name"] };

    const choice = (guard: Raw) => ({
      [json]: {
        schema: {
          ...closedObject({ name: text, id: number }),
          oneOf: [named, { required: ["id"], ...guard }],
        },
      },
    });

    const sent = await exercise(
      document({
        "/minimum": send("minimum", choice({ minProperties: 2 })),
        "/maximum": send("maximum", choice({ maxProperties: 1 })),
        "/guard": send("guard", choice({ not: { required: ["other"] } })),
        "/repeat": send("repeat", choice({ ...named, minProperties: 1 })),
      }),
      `
      interface Name { name: string }
      interface Pair extends Name { id: number }
      interface Fraction extends Name { id: 1.5 }
      interface Identifier { id: number }
      const pair: Pair = { name: "n", id: 1 };
      const saved = {body:pair};
      const id: Identifier = {id: 1};
      const name: Name = {name:"n"};
      const fraction: Fraction = {name:"n",id:1.5};
      if (false) {
        items.minimum({/*TS2322*/body/*end*/:id});
        items.minimum(/*TS2345*/saved/*end*/);
        items.guard({/*TS2322*/body/*end*/:pair});
        items.maximum({/*TS2322*/body/*end*/:fraction});
        items.repeat({/*TS2322*/body/*end*/:name});
      }
      await items.minimum({body:{name:"n"}});
      await items.maximum({body:{name:"n",id:1}});
    `,
      mode
    );

    await expect(sent[0]?.text()).resolves.toBe('{"name":"n"}');
    await expect(sent[1]?.text()).resolves.toBe('{"name":"n","id":1}');
  });

  it("checks the declared keys of stored JSON bodies against closed schemas", async () => {
    const closed = {
      schema: {
        type: ["object", "array", "string", "null"],
        allOf: [
          { properties: { toString: text }, additionalProperties: false },
          { items: number },
        ],
      },
    };

    const method = {
      properties: { constructor: true },
      required: ["constructor"],
      type: "object",
    };

    const open = { schema: { type: "object", properties: { name: text } } };

    const source = document({
      "/save": send("save", { [json]: closed }, false),
      "/id": send("id", {
        [json]: {
          schema: { ...closedObject({ id: number }), required: ["id"] },
        },
      }),
      "/need": send("need", {
        [json]: { schema: { ...method, additionalProperties: false } },
      }),
      "/allow": send("allow", { [json]: { schema: method } }),
      "/choose": send("choose", {
        [json]: {
          schema: {
            anyOf: [
              { ...method, additionalProperties: false },
              closedObject({ id: number }),
            ],
          },
        },
      }),
      "/strict": send("strict", {
        [json]: {
          schema: {
            allOf: [
              closedObject({ toString: text }),
              { type: "object", properties: { other: number } },
            ],
          },
        },
      }),
      "/pick": send("pick", { [json]: closed, "application/x+json": open }),
      "/range": send("range", { "application/*": closed }),
      "/map": send("map", {
        [json]: { schema: { type: "object", additionalProperties: number } },
      }),
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      declare const items: api.Client["items"];
      interface Label { toString: string }
      interface Other { other: number }
      declare const label: Label, optional: Partial<Label>, other: Other;
      declare const either: Label | Other, input: api.SaveInput;
      declare const maybe: Label & Partial<Other>, maybeOther: Partial<Other>;
      declare const own: { constructor: unknown };
      const both = { ...label, ...other };
      const explicit = { id: 1, extra: undefined };
      declare const omitted: { id: number, extra?: never };
      declare const mixed: Label | typeof both;
      declare const valid: {body: Label} | {body: string} | {body: number[]} | {body: null};
      declare const stored: {body: Label} | {body: typeof both};
      declare const indexed: {body: Label} | {body: Label & {0: number}};
      declare const dictionary: {body: Label} | {body: Label & Record<number, string>};
      declare const withIndex: typeof indexed | {body: number[]};
      declare const tagged: {body: Label} | {body: number[] & {tag: string}};
      declare const withTagged: typeof tagged | {body: Label & {7: number}};
      declare const withLength: {body: Label} | {body: number[]} | {body: Label & {length: number}};
      declare const possible: typeof own | Other;
      declare const strict: api.StrictInput, pick: api.PickInput;
      items.save({/*TS2322*/body/*end*/:other});
      items.save({/*TS2322*/body/*end*/:both});
      items.save({/*TS2322*/body/*end*/:maybe});
      items.save({/*TS2322*/body/*end*/:maybeOther});
      items.save({/*TS2322*/body/*end*/:either});
      items.save(/*TS2345*/stored/*end*/);
      items.save(/*TS2345*/indexed/*end*/);
      items.save(/*TS2345*/dictionary/*end*/);
      items.save(/*TS2345*/withIndex/*end*/);
      items.save(/*TS2345*/withTagged/*end*/);
      items.save(/*TS2345*/withLength/*end*/);
      items.save({/*TS2322*/body/*end*/:true});
      items.id({/*TS2375*/body/*end*/:explicit});
      items.strict({/*TS2322*/body/*end*/:both});
      items.need({/*TS2322*/body/*end*/:possible});
      items.need({/*TS2322*/body/*end*/:{}});
      items.need({/*TS2322*/body/*end*/:other});
      type JsonRequest<T> = { contentType: "application/json", body: T };
      declare const storedJson: JsonRequest<Label> | JsonRequest<typeof both>;
      declare const validJson: JsonRequest<Label> | JsonRequest<string> | JsonRequest<number[]>;
      declare const indexedJson: JsonRequest<Label> | JsonRequest<number[]> | JsonRequest<Label & {0: number}>;
      declare const cross: JsonRequest<Label> | {contentType:"application/x+json",body:Other};
      declare const callback: JsonRequest<() => number>;
      declare const maybeCallback: JsonRequest<Label> | typeof callback;
      declare const storedCallback: {body: () => number};
      declare const ownOrCallback: {body: typeof own} | typeof storedCallback;
      items.save(/*TS2345*/storedCallback/*end*/);
      items.need(/*TS2345*/ownOrCallback/*end*/);
      items.pick(/*TS2345*/callback/*end*/);
      items.pick(/*TS2345*/maybeCallback/*end*/);
      items.range(/*TS2345*/maybeCallback/*end*/);
      items.pick(/*TS2345*/{contentType:"application/json",body:other}/*end*/);
      items.pick(/*TS2345*/storedJson/*end*/);
      items.range(/*TS2345*/storedJson/*end*/);
      items.pick(/*TS2345*/indexedJson/*end*/);
      items.range(/*TS2345*/indexedJson/*end*/);
      items.range({contentType:"application/x+json",/*TS2322*/body/*end*/:other});
      items.range({contentType:"application/x+json",/*TS2322*/body/*end*/:mixed});
      items.allow({/*TS2322*/body/*end*/:other});
      items.choose({/*TS2322*/body/*end*/:other});
      items.allow({body:{...own,...other}});
      declare const choice: typeof own | {id:number};
      items.choose({body:choice});
      items.choose({body:{}});
      items.save(input);
      items.save(valid);
      items.save(tagged);
      items.id({body:omitted});
      items.strict({body:label});
      items.strict(strict);
      items.pick(pick);
      items.pick(validJson);
      items.pick(cross);
      items.range(validJson);
      items.save();
      items.save({body:null});
      items.save({body:[1]});
      items.save({body:"ok"});
      items.save({body:{}});
      items.save({body:optional});
      items.save({body:label});
      const withSymbol = { ...label, [Symbol.hasInstance](){return false} };
      items.save({body:withSymbol});
      declare const symbolOrCallback: {body:typeof withSymbol} | typeof storedCallback;
      items.save(/*TS2345*/symbolOrCallback/*end*/);
      declare const mediaOrCallback: JsonRequest<typeof withSymbol> | typeof callback;
      items.pick(/*TS2345*/mediaOrCallback/*end*/);
      items.range(/*TS2345*/mediaOrCallback/*end*/);
      items.need({body:own});
      items.pick({contentType:"application/x+json",body:other});
      items.range({contentType:"application/x+json",body:label});
      items.map({body:{other:1}});
      function forward<T extends {id:number}>(body: T) { return items.id({body}) }
      function request<T extends api.SaveInput>(value:T) { return items.save(value) }
      function pickRequest<T extends api.PickInput>(value:T) { return items.pick(value) }
      function rangeRequest<T extends api.RangeInput<"application/json">>(value:T) { return items.range(value) }
      type Selected = Extract<api.PickInput,{contentType:"application/json"}>;
      function pickBody<T extends Selected["body"]>(body:T) {
        return items.pick({contentType:"application/json",body});
      }
      function rangeBody<T extends api.RangeInput<"application/json">["body"]>(body:T) {
        return items.range({contentType:"application/json",body});
      }
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks required prototype fields on each closed JSON alternative", async () => {
    const id = { ...closedObject({ id: number }), required: ["id"] };

    const tagged = {
      oneOf: [
        {
          ...closedObject({ kind: { const: "a" }, constructor: true }),
          required: ["kind", "constructor"],
        },
        { ...closedObject({ kind: { const: "b" } }), required: ["kind"] },
      ],
    };

    const sameId = {
      oneOf: [
        {
          ...closedObject({ id: number, constructor: true }),
          required: ["id", "constructor"],
        },
        id,
      ],
    };

    const source = document({
      "/tag": send("tag", { [json]: { schema: tagged } }),
      "/edit": send("edit", { [json]: { schema: tagged } }, false),
      "/save": send("save", { [json]: { schema: sameId } }),
      "/id": send("id", { [json]: { schema: id } }),
      "/mixed": send("mixed", { [json]: { schema: { anyOf: [id, list] } } }),
      "/optional": send("optional", {
        [json]: { schema: closedObject({ id: number }) },
      }),
    });

    const sent = await exercise(
      source,
      `
      declare const input: api.TagInput, sameId: api.SaveInput;
      declare const choice: {kind:"a",constructor:string} | {kind:"b"};
      declare const missing: {kind:"a",constructor:string} | {kind:"a"};
      declare const extra: {kind:"a",constructor:string} | {kind:"b",constructor:string};
      const iterable = {id:3,[Symbol.iterator](){return [1].values()}};
      declare const mixed: typeof iterable | number[];
      function forward<T extends api.TagInput>(value:T) { return items.tag(value) }
      if(false) {
        type EditBody = NonNullable<Parameters<typeof items.edit>[0]>["body"];
        const body: EditBody = choice;
        const tagged: api.TagInput = {body:choice};
        const incomplete: api.TagInput = {/*TS2322*/body/*end*/:missing};
        const handler: (value:api.TagInput)=>unknown = items.tag;
        items.tag(input);
        items.tag({body:choice});
        items.tag({/*TS2322*/body/*end*/:missing});
        items.tag({/*TS2322*/body/*end*/:extra});
        items.save(sameId);
        items.mixed({body:mixed});
        items.optional({body:[/*TS2322*/1/*end*/]});
      }
      await items.id({body:iterable});
      const data = {id:1,[Symbol.hasInstance](){return false}};
      await items.save({body:data});
    `,
      mode
    );

    await expect(sent[0]?.text()).resolves.toBe('{"id":3}');
    await expect(sent[1]?.text()).resolves.toBe('{"id":1}');
  });

  it("preserves intersections with closed JSON alternatives and dictionaries", async () => {
    const id = { ...closedObject({ id: number }), required: ["id"] };

    const method = {
      ...closedObject({ constructor: true }),
      required: ["constructor"],
    };

    const index = { type: "object", additionalProperties: number };
    const dictionary = { schema: { allOf: [id, index] } };

    const source = document({
      "/either": send("either", {
        [json]: { schema: { anyOf: [id, method] } },
      }),
      "/mixed": send("mixed", {
        [json]: {
          schema: {
            ...method,
            type: ["object", "array", "string"],
            items: number,
          },
        },
      }),
      "/save": send("save", { [json]: dictionary }),
      "/range": send("range", { "application/*": dictionary }),
      "/typed": send("typed", {
        [json]: {
          schema: {
            allOf: [
              closedObject({ id: number }),
              { ...index, properties: { age: number } },
            ],
          },
        },
      }),
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      declare const items: api.Client["items"];
      declare const mark: unique symbol;
      type Id = {id:number};
      declare const marked: Id & {[mark]:1}, omitted: Id & {extra?:never};
      declare const extra: Id & {extra:number}, wrong: Id & {age:number};
      declare const tagged: number[] & {tag:string};
      declare const mixed: {body:typeof tagged} | {body:{constructor:string}};
      declare const indexed: {body:[]} | {body:{constructor:string}} | {body:{constructor:string,0:number}};
      declare const save: api.SaveInput, typed: api.TypedInput;
      declare const range: api.RangeInput<"application/json">;
      const own: api.SaveInput["body"] & {constructor:unknown} = {id:1,constructor:2};
      items.either({body:marked});
      items.either({body:omitted});
      items.either({/*TS2322*/body/*end*/:extra});
      items.either({/*TS2322*/body/*end*/:{}});
      items.mixed({body:tagged});
      items.mixed(mixed);
      items.mixed(/*TS2345*/indexed/*end*/);
      items.save(save);
      items.typed(typed);
      items.range(range);
      items.save({/*TS2322*/body/*end*/:extra});
      items.save({/*TS2322*/body/*end*/:own});
      items.typed({/*TS2322*/body/*end*/:wrong});
      function saveBody<T extends api.SaveInput["body"]>(body:T) { return items.save({body}) }
      function typedBody<T extends api.TypedInput["body"]>(body:T) { return items.typed({body}) }
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("exposes the body of an open JSON request through Parameters", async () => {
    const schema = {
      type: "object",
      properties: { enabled: { type: "boolean" }, name: text },
    };

    const source = document({ "/edit": send("edit", { [json]: { schema } }) });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      declare const items: api.Client["items"];
      type Body = Parameters<typeof items.edit>[0]["body"];
      const update: Body = { enabled: true, name: "open" };
      const empty: Body = {};
      const bad: Body = { /*TS2322*/name/*end*/: 1 };
      items.edit({ body: update });
      items.edit({ body: empty });
      items.edit({ body: { /*TS2322*/enabled/*end*/: 1 } });
      items.edit({ /*TS2322*/body/*end*/: new Blob() });
      items.edit({ /*TS2322*/body/*end*/: new FormData() });
      items.edit({ /*TS2322*/body/*end*/: new URLSearchParams() });
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("preserves open JSON inputs and their required keys in Parameters", async () => {
    const schema = {
      type: "object",
      required: ["constructor"],
      properties: { constructor: true, name: text },
    };

    const nested = {
      type: "object",
      required: ["constructor", "child"],
      properties: { constructor: true, child: requiredField("entry") },
    };

    const source = document({
      "/nested": send("nested", { [json]: { schema: nested } }),
      "/edit": send("edit", { [json]: { schema } }),
      "/save": send("save", {
        [json]: { schema: { type: "object", additionalProperties: true } },
      }),
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      declare const items: api.Client["items"];
      declare const edit: api.EditInput, save: api.SaveInput;
      declare const nested: api.NestedInput;
      const wrapped: Parameters<typeof items.nested>[0] = nested;
      const update: Parameters<typeof items.edit>[0] = edit;
      const dictionary: Parameters<typeof items.save>[0] = save;
      const missing: Parameters<typeof items.edit>[0] = { /*TS2322*/body/*end*/: { name: "missing" } };
      const inherited: Parameters<typeof items.nested>[0] = { /*TS2322*/body/*end*/: { child: { entry: 1 } } };
      items.nested(wrapped);
      items.edit(update);
      items.save(dictionary);
      items.nested({ body: { constructor: 1, child: { /*TS2322*/entry/*end*/: undefined } } });
      items.edit({ /*TS2322*/body/*end*/: { constructor: undefined } });
      items.save({ /*TS2322*/body/*end*/: new Blob() });
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("keeps closed request parameters with required prototype keys", async () => {
    const choice = {
      anyOf: [requiredObject({ valueOf: {} }), requiredObject({ id: text })],
    };

    const source = document({
      "/required": send("required", {
        [json]: { schema: requiredObject({ constructor: {} }) },
      }),
      "/choice": send("choice", { [json]: { schema: choice } }),
      "/optional": send(
        "optional",
        {
          [json]: {
            schema: requiredObject({
              constructor: {},
              toString: {},
              valueOf: {},
            }),
          },
        },
        false
      ),
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      declare const items: api.Client["items"];
      declare const input: api.RequiredInput, choice: api.ChoiceInput, optional: api.OptionalInput;
      const first: Parameters<typeof items.required>[0] = input;
      const second: Parameters<typeof items.choice>[0] = choice;
      const third: Parameters<typeof items.optional>[0] = optional;
      const missing: Parameters<typeof items.required>[0] = { /*TS2322*/body/*end*/: {} };
      items.required(first);
      items.choice(second);
      items.optional(third);
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("accepts unrelated saved keys on open objects with optional fields", async () => {
    const schema = { type: "object", properties: { toString: text } };

    const source = document({
      "/save": send("save", { [json]: { schema } }),
      "/range": send("range", { "application/*": { schema } }),
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      declare const items:api.Client["items"];
      interface Other { other:number }
      declare const other:Other;
      items.save({body:other});
      items.save({body:{toString:"hi"}});
      items.range({contentType:"application/json",body:other});
      items.save({body:{/*TS2322*/toString/*end*/:4}});
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("keeps optional JSON fields when another alternative requires the same key", async () => {
    const optional = { type: "object", properties: { toString: text } };

    const source = document({
      "/array": send("array", {
        [json]: { schema: { anyOf: [optional, list] } },
      }),
      "/object": send("object", {
        [json]: {
          schema: { anyOf: [optional, requiredField("toString", number)] },
        },
      }),
    });

    const sent = await exercise(
      source,
      `
      interface Other { other: number }
      const other: Other = { other: 1 };
      function relay<T extends api.ArrayInput>(input:T) { return items.array(input); }
      function save<T extends api.ObjectInput["body"]>(body:T) { return items.object({body}); }
      const wrong = ["wrong"];
      if (false) {
        items.array({/*TS2322*/body/*end*/:1});
        items.object({/*TS2322*/body/*end*/:1});
        items.array({/*TS2322*/body/*end*/:wrong});
        items.array({/*TS2375*/body/*end*/:{toString:undefined}});
        items.array({body:{/*TS2322*/toString/*end*/:1}});
      }
      await items.array({body:other});
      await items.object({body:other});
      await relay({body:[1]});
      await save({toString:"ok"});
    `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      '{"other":1}',
      '{"other":1}',
      "[1]",
      '{"toString":"ok"}',
    ]);
  });

  it("accepts a dictionary with a named field alongside other media types", async () => {
    const schema = {
      type: "object",
      properties: { note: text },
      additionalProperties: number,
    };

    const source = document({
      "/save": send("save", {
        [json]: { schema },
        "application/alt+json": { schema: text },
        "text/plain": { schema: text },
      }),
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      declare const items: api.Client["items"];
      declare const input: api.SaveInput;
      items.save(input);
      items.save({contentType:"application/json",body:{note:"ok", id: 1}});
      items.save({contentType:"application/json",body:{note:"ok", /*TS2322*/id/*end*/: "no"}});
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("omits undefined keys when choosing a JSON request alternative", async () => {
    const oneOf = [{ required: ["id"] }, { required: ["slug"] }];
    const dynamic = { schema: ref("Lookup") };

    const closed = {
      schema: {
        ...closedObject({
          id: number,
          slug: text,
          child: requiredField("value"),
        }),
        oneOf,
      },
    };

    const source = doc({
      openapi: "3.1.2",
      info: { title: "Lookup", version: "1" },
      components: {
        schemas: {
          Lookup: { type: "object", additionalProperties: true, oneOf },
        },
      },
      paths: {
        "/save": send("save", { [json]: dynamic }),
        "/either": send("either", {
          [json]: closed,
          [plain]: { schema: text },
        }),
        "/range": send("range", { "application/*": { schema: { oneOf } } }),
      },
    });

    const sent = await exercise(
      source,
      `
      const contentType = "application/json";
      const saved = {body:{id:1,slug:undefined}};
      type StrictModel = Assert<typeof saved.body extends api.Lookup ? false : true>;
      const extra = {id:1,slug:undefined,other:1};
      const missing = {body:{id:undefined,slug:undefined}};
      const callback = {body:{id:()=>1,slug:undefined}};
      const missingChild = {id:1,slug:undefined,child:{value:undefined}};
      declare const flag: boolean;
      if (false) {
        items.save({/*TS2322*/body/*end*/:{id:1,slug:"s"}});
        items.save(/*TS2345*/missing/*end*/);
        items.save(/*TS2345*/callback/*end*/);
        items.save(/*TS2345*/flag ? missing : {body:{id:1}}/*end*/);
        items.range({contentType,/*TS2322*/body/*end*/:{id:undefined,slug:Symbol()}});
        items.either({contentType,/*TS2322*/body/*end*/:extra});
        items.either({contentType,/*TS2322*/body/*end*/:missingChild});
      }
      await items.save(saved);
      await items.either({contentType,body:{id:undefined,slug:"s",child:{value:0}}});
      await items.range({contentType,body:saved.body});
    `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      '{"id":1}',
      '{"slug":"s","child":{"value":0}}',
      '{"id":1}',
    ]);
  });

  it("checks the serialized value of methods that shadow optional JSON fields", async () => {
    const schema = {
      ...closedObject({ toString: text, valueOf: text }),
      type: ["object", "array", "string"],
      allOf: [{ items: number }],
    };

    const sent = await exercise(
      document({ "/save": send("save", { [json]: { schema } }) }),
      `
      const invalid = Object.assign(()=>"ok",{toJSON:()=>42});
      const stored = {valueOf:invalid};
      if(false) {
        items.save({/*TS2322*/body/*end*/:{toString:invalid}});
        items.save({/*TS2322*/body/*end*/:stored});
        items.save({/*TS2375*/body/*end*/:{valueOf:undefined}});
      }
      class Numeric { valueOf() { return 42; } }
      await items.save({body:new Numeric()});
      if(${mode === "default"}) {
        const valid = Object.assign(()=>"ok",{toJSON:()=>"text"});
        const omitted = Object.assign(()=>"ok",{toJSON:()=>undefined});
        await items.save({body:{toString:valid,valueOf:omitted}});
        const plain = Object.assign(()=>"ok",{toJSON:undefined});
        const inert = Object.assign(()=>"ok",{toJSON:42});
        await items.save({body:{toString:inert,valueOf:plain}});
      } else {
        await items.save({body:{toString:"text"}});
      }
    `,
      mode
    );

    const bodies = await Promise.all(
      sent.map(async (item) => await item.text())
    );

    expect(bodies).toStrictEqual([
      "{}",
      '{"toString":"text"}',
      ...(mode === "default" ? ["{}"] : []),
    ]);
  });

  it("checks required methods on open JSON bodies with other fields", async () => {
    const media = {
      schema: {
        type: "object",
        properties: { tag: text, toString: true },
        required: ["tag", "toString"],
      },
    };

    const sent = await exercise(
      document({
        "/save": send("save", { [json]: media }),
        "/pick": send("pick", { [json]: media, [plain]: { schema: text } }),
        "/range": send("range", { "application/*": media }),
      }),
      `
      const missing = {tag:"x"};
      const body = {...missing, toString:"own", extra:1};
      const contentType = "application/json";
      if(false) {
        items.save({/*TS2322*/body/*end*/:{tag:"x"}});
        items.save({/*TS2322*/body/*end*/:missing});
        items.pick({contentType, /*TS2322*/body/*end*/:missing});
        items.range({contentType, /*TS2322*/body/*end*/:missing});
        items.pick({contentType:"text/plain",body:"ok"});
        items.pick({contentType,body:{tag:"x",toString:{toJSON(){return 1}}}});
      }
      await items.save({body});
      await items.pick({contentType,body});
      await items.range({contentType,body});
    `,
      mode
    );

    const expected = '{"tag":"x","toString":"own","extra":1}';

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([expected, expected, expected]);
  });

  const labels = {
    oneOf: [
      {
        type: "object",
        properties: { kind: { const: "required" }, toString: true },
        required: ["kind", "toString"],
      },
      {
        type: "object",
        properties: { kind: { const: "optional" }, toString: text },
        required: ["kind"],
      },
    ],
  };

  it("checks required JSON fields across finite vendor media choices", async () => {
    const sent = await exercise(
      document({
        "/save": send("save", { "application/*": { schema: labels } }, false),
      }),
      `
      async function save(contentType:"application/vnd.1+json" | "application/vnd.2+json") {
        if(false) {
          items.save(/*TS2345*/{contentType,body:{kind:"required"}}/*end*/);
          items.save(/*TS2345*/{contentType,body:{kind:"required",toString:undefined}}/*end*/);
          items.save(/*TS2345*/{contentType,body:{kind:"required",toString:()=>1}}/*end*/);
          items.save(/*TS2345*/{contentType,body:{kind:"required",toString:{toJSON(){return undefined}}}}/*end*/);
        }
        await items.save({contentType,body:{kind:"required",toString:{toJSON(){return 5}}}});
        await items.save({contentType,body:{kind:"optional"}});
      }
      await save("application/vnd.1+json");
      await save("application/vnd.2+json");
    `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      '{"kind":"required","toString":5}',
      '{"kind":"optional"}',
      '{"kind":"required","toString":5}',
      '{"kind":"optional"}',
    ]);
  });

  it("accepts an omitted body when a request supports JSON and forms", async () => {
    const schema = { type: "object", properties: { channel: text } };

    const edit = send(
      "edit",
      { [form]: { schema }, [json]: { schema } },
      false
    );

    const source = document({
      "/edit": {
        post: {
          ...edit.post,
          parameters: [{ name: "token", in: "header", schema: text }],
        },
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      declare const items: api.Client["items"];
      items.edit();
      items.edit({ headers: {token:"test"} });
      items.edit({ contentType:"application/json", body:{channel:"posts"} });
      items.edit({ contentType:"application/x-www-form-urlencoded", body:{channel:"posts"} });
      items.edit(/*TS2345*/{ contentType:"application/json" }/*end*/);
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks optional wildcard requests with a closed object or an array", async () => {
    const wildcard = {
      "application/*": {
        schema: {
          type: ["object", "array", "string", "null"],
          allOf: [
            { properties: { toString: text }, additionalProperties: false },
            { items: number },
          ],
        },
      },
    };

    const mixed = {
      ...wildcard,
      "application/vnd.counts+json": {
        schema: { type: "object", additionalProperties: number },
      },
    };

    const optional = (name: string, content: Raw) => ({
      post: {
        ...send(name, content, false).post,
        parameters: [{ in: "query", name: "filter", schema: true }],
      },
    });

    const source = document({
      "/save": optional("save", wildcard),
      "/mixed": optional("mixed", mixed),
      "/plain": send("plain", mixed, false),
    });

    const result = await generateForMode(source, mode);

    const issues = await consumerDiagnostics(
      result,
      `
      declare const items: api.Client["items"];
      const contentType = "application/json";
      items.save();
      items.save({ contentType, body: { toString: "label" } });
      items.save({ contentType, body: [1, 2] });
      items.save(/*TS2345*/{ contentType, body: true }/*end*/);

      const counts = "application/vnd.counts+json";
      items.mixed({ contentType, body: [1, 2] });
      items.mixed({ contentType: counts, body: { total: 1 } });
      items.mixed(/*TS2345*/{ contentType: counts, body: { total: 1.5 } }/*end*/);
      items.mixed(/*TS2345*/{ contentType: counts, body: { total: "bad" } }/*end*/);

      items.plain();
      items.plain({ contentType, body: [1, 2] });
      items.plain({ contentType: counts, body: { total: 1 } });
      items.plain(/*TS2345*/{ contentType: counts, body: { total: 1.5 } }/*end*/);
      items.plain(/*TS2345*/{ contentType: counts, body: [1] }/*end*/);
      function forward<T extends api.PlainInput<typeof counts | typeof contentType>>(input: T) {
        return items.plain(input);
      }
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("keeps a serialisable method in a wide union on a required prototype key", async () => {
    const schema = {
      ...closedObject({ toString: true }),
      required: ["toString"],
    };

    const values = Array.from({ length: 32 }, (_, i) => i).join(" | ");

    const sent = await exercise(
      document({ "/save": send("save", { [json]: { schema } }) }),
      `
      type Choice = ${values};
      const project = Object.assign(()=>1, {toJSON:(key:string)=>key});
      function forward<T extends api.SaveInput["body"]>(body:T) {
        return items.save({body});
      }
      function send<T extends {toString:Choice | typeof project}>(value:T) {
        const request:api.SaveInput={body:value};
        return forward(request.body);
      }
      type Maybe = {toJSON(key:string):number | undefined};
      function partial<T extends {toString:unknown} | {toString:Maybe}>(body:T) {
        return items.save({/*TS2322*/body/*end*/});
      }
      function optional<T extends {toString:{toJSON?():undefined}}>(body:T) {
        return items.save({/*TS2322*/body/*end*/});
      }
      declare const invalid: {toString:Choice | (()=>number)};
      type Callback = (()=>number) & {toJSON?():string};
      declare const uncertain: {toString:Choice | Callback};
      const meta: {tag:string; [Symbol.hasInstance]?:never} = {tag:"internal"};
      const callback = Object.assign(()=>1,meta);
      const token: symbol & {tag?:never} = Symbol();
      const hidden = Object.assign(()=>1,{toJSON:()=>callback});
      const branded = Object.assign(()=>1,{toJSON:()=>token});
      declare const nested: {toString:Choice | typeof hidden};
      declare const tagged: {toString:Choice | typeof branded};
      if(false) {
        const /*TS2322*/method/*end*/:api.SaveInput["body"]=nested;
        const /*TS2322*/symbolic/*end*/:api.SaveInput["body"]=tagged;
        const /*TS2322*/absent/*end*/:api.SaveInput["body"]=uncertain;
        const bad:api.SaveInput={/*TS2322*/body/*end*/:invalid};
        items.save({/*TS2322*/body/*end*/:invalid});
        const missing:api.SaveInput={/*TS2322*/body/*end*/:{}};
      }
      await send({toString:project});
      await send({toString:0});
      `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual(['{"toString":"toString"}', '{"toString":0}']);
  });

  it("forwards a closed body with a declared prototype field", async () => {
    const schema = {
      ...closedObject({ toString: true }),
      type: ["object", "array", "string"],
      required: ["toString"],
      allOf: [{ items: number }],
    };

    const sent = await exercise(
      document({
        "/save": send("save", { [json]: { schema } }),
        "/single": send("single", {
          [json]: {
            schema: {
              ...closedObject({ toString: true }),
              required: ["toString"],
            },
          },
        }),
      }),
      `
      interface Own { toString: unknown }
      function save<T extends api.SaveInput["body"]>(body:T) {
        return items.save({body});
      }
      function own<T extends Own>(body:T) {
        return items.save({body});
      }
      function fieldValue<T extends string | number>(toString:T) {
        return items.save({body:{toString}});
      }
      function nullable<T extends string | undefined>(toString:T) {
        const body = {toString};
        items.save({/*TS2322*/body/*end*/});
        items.save({/*TS2322*/body/*end*/:{toString}});
      }
      function override<T extends Own>(body:T) {
        if (false) {
          items.single({/*TS2322*/body/*end*/:{...body,toString:undefined}});
          items.save({/*TS2322*/body/*end*/:{...body,other:1}});
          items.save({/*TS2322*/body/*end*/:{...body,toString:():number=>1}});
          items.save({/*TS2322*/body/*end*/:{...body,toString:{toJSON:():undefined=>undefined}}});
        }
        return items.save({body:{...body,toString:"updated"}});
      }
      function replace<T extends {toString:number}>(body:T) {
        if (false) {
          items.single(/*TS2345*/{body:{...body,toString:undefined}}/*end*/);
        }
        return items.single({body:{...body,toString:2}});
      }
      function intersection<T extends Own>(body:T & {0:number}) {
        items.save({/*TS2322*/body/*end*/});
      }
      function alsoLength<T extends Own>(body:T | (T & {length:number})) {
        items.save({/*TS2322*/body/*end*/});
      }
      function lengthOnModel<T extends api.SingleInput["body"]>(body:T | (T & {length:number})) {
        items.single({/*TS2322*/body/*end*/});
      }
      function alsoCallable<T extends {toString:number} | {toString:number & (()=>1)}>(body:T) {
        items.save({/*TS2322*/body/*end*/});
      }
      function omitted<T extends Own | {toString:undefined}>(body:T) {
        return items.save({/*TS2322*/body/*end*/});
      }
      function extra<T extends Own & {other:number}>(body:T) {
        return items.save({/*TS2322*/body/*end*/});
      }
      function projected<T extends {toString:number} & {toString:{toJSON():undefined}}>(body:T) {
        return items.save({/*TS2322*/body/*end*/});
      }
      const meta: { [Symbol.hasInstance]?:never; tag:string } = {tag:"ok"};
      const callback = {toString:Object.assign(()=>1,meta)};
      const choose = (value:Own | typeof callback) => value;
      const field = (toString:string | typeof callback.toString) => ({toString});
      declare const mixed: Own | {toString:symbol};
      if (false) {
        const iterable = {toString:1,*[Symbol.iterator](){yield 1}};
        const array = Object.assign([1],{toString:1});
        items.single({/*TS2322*/body/*end*/:iterable});
        items.single({/*TS2322*/body/*end*/:array});
        items.save({/*TS2322*/body/*end*/:mixed});
        items.save({/*TS2322*/body/*end*/:choose(callback)});
        items.save({/*TS2322*/body/*end*/:callback});
        items.save({/*TS2322*/body/*end*/:field(callback.toString)});
        const projected = Object.assign(()=>1,meta,{toJSON:()=>"ok"});
        items.save({body:{toString:projected}});
      }
      await save({toString:"label"});
      await own({toString:42});
      await fieldValue("key");
      await override({toString:"old"});
      await replace({toString:1});
      await save([1]);
      await save("plain");
      `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      '{"toString":"label"}',
      '{"toString":42}',
      '{"toString":"key"}',
      '{"toString":"updated"}',
      '{"toString":2}',
      "[1]",
      '"plain"',
    ]);
  });

  it("forwards a closed request with a required scalar prototype field", async () => {
    const sent = await exercise(
      document({
        "/save": send("save", {
          [json]: {
            schema: {
              ...closedObject({ toString: true, constructor: text }),
              required: ["toString"],
            },
          },
        }),
        "/either": send("either", {
          [json]: {
            schema: {
              anyOf: [
                {
                  ...closedObject({ constructor: true }),
                  required: ["constructor"],
                },
                { ...closedObject({ tag: number }), required: ["tag"] },
              ],
            },
          },
        }),
      }),
      `
      type Input<T> = {body:{toString:T}};
      function save<T extends Input<string | null>>(input:T) {
        return items.save(input);
      }
      function either<T extends {body:{tag:number}}>(input:T) {
        return items.either(input);
      }
      function omitted<T extends Input<string | undefined>>(input:T) {
        return items.save(/*TS2345*/input/*end*/);
      }
      function hidden<T extends Input<string> | {body:{other:number}}>(input:T) {
        return items.save(/*TS2345*/input/*end*/);
      }
      function extra<T extends {body:{toString:string,other:number}}>(input:T) {
        return items.save(/*TS2345*/input/*end*/);
      }
      function invalid<T extends Input<number> & Input<()=>number>>(input:T) {
        return items.save(/*TS2345*/input/*end*/);
      }
      const wrong = Object.assign(()=>"label",{toJSON(){return 2}});
      const mismatch = {toString:"ok",constructor:wrong};
      if(false) items.save({/*TS2322*/body/*end*/:mismatch});
      await save({body:{toString:"marker"}});
      await save({body:{toString:null}});
      await either({body:{tag:1}});
      `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      '{"toString":"marker"}',
      '{"toString":null}',
      '{"tag":1}',
    ]);
  });

  it("forwards JSON bodies with bounded required prototype fields", async () => {
    const schema = labels;

    const sent = await exercise(
      document({
        "/save": send("save", { [json]: { schema } }),
        "/pick": send("pick", {
          [json]: { schema },
          [plain]: { schema: text },
        }),
        "/range": send("range", { "application/*": { schema } }),
      }),
      `
      const contentType = "application/json";
      type Label<T> = {kind:"required",toString:T} | {kind:"optional",toString?:string};
      type Json<T> = {contentType:typeof contentType,body:Label<T>};
      function save<T extends {body:Label<number>}>(input:T) { return items.save(input) }
      function pick<T extends Json<number>>(input:T) { return items.pick(input) }
      async function field<T extends {toJSON():number}>(input:{body:Label<T>}) {
        await items.save(input);
        await items.pick({contentType,...input});
      }
      async function forward<T extends Label<string | number>>(body:T) {
        await items.save({body});
        await items.range({contentType,body});
      }
      function maybe<T extends number | undefined>(input:{body:Label<T>}) {
        return items.save(/*TS2345*/input/*end*/);
      }
      function omitted<T extends {toJSON():undefined}>(input:Json<T>) {
        return items.pick(/*TS2345*/input/*end*/);
      }
      await save({body:{kind:"required",toString:1}});
      await pick({contentType,body:{kind:"optional",toString:"own"}});
      await field({body:{kind:"required",toString:{toJSON:()=>2}}});
      await forward({kind:"required",toString:"label"});
    `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      '{"kind":"required","toString":1}',
      '{"kind":"optional","toString":"own"}',
      '{"kind":"required","toString":2}',
      '{"kind":"required","toString":2}',
      '{"kind":"required","toString":"label"}',
      '{"kind":"required","toString":"label"}',
    ]);
  });

  it("keeps optional JSON fields local to their body alternative", async () => {
    const schema = {
      oneOf: [
        {
          type: "object",
          properties: { kind: { const: "required" }, value: true },
          required: ["kind", "value"],
        },
        {
          type: "object",
          properties: { kind: { const: "optional" }, value: text },
          required: ["kind"],
        },
      ],
    };

    const sent = await exercise(
      document({ "/save": send("save", { [json]: { schema } }) }),
      `
      type RequiredBody<T> = {kind:"required",value:T};
      type OptionalBody = {kind:"optional",value?:string};
      function direct(input:api.SaveInput) { return items.save(input) }
      function relay<T extends api.SaveInput>(input:T) { return items.save(input) }
      function save(body:api.SaveInput["body"]) { return items.save({body}) }
      const callback: (input:api.SaveInput) => unknown = items.save;
      function concrete(input:{body:RequiredBody<{toJSON:string}> | OptionalBody}) {
        return items.save(input);
      }
      declare const dropped: {body:RequiredBody<number | undefined>} | {body:OptionalBody};
      if(false) {
        items.save(/*TS2345*/dropped/*end*/);
      }
      await direct({body:{kind:"required",value:1}});
      await relay({body:{kind:"optional"}});
      await save({kind:"optional",value:"ok"});
      await callback({body:{kind:"required",value:null}});
      await concrete({body:{kind:"required",value:{toJSON:"metadata"}}});
    `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      '{"kind":"required","value":1}',
      '{"kind":"optional"}',
      '{"kind":"optional","value":"ok"}',
      '{"kind":"required","value":null}',
      '{"kind":"required","value":{"toJSON":"metadata"}}',
    ]);
  });

  it("checks required JSON fields independently across collection members", async () => {
    const box = {
      type: "object",
      properties: { value: true },
      required: ["value"],
    };

    const packet = { type: "object", properties: { box }, required: ["box"] };
    const choice = { anyOf: [packet, { type: "array", items: box }] };

    const entries = {
      type: "object",
      additionalProperties: { type: "object", properties: { box } },
    };

    const pairs = { type: "array", items: entries.additionalProperties };

    const variants = ["required", "optional"].map((kind) => ({
      type: "object",
      properties: { kind: { const: kind }, value: true },
      required: kind === "required" ? ["kind", "value"] : ["kind"],
    }));

    const sent = await exercise(
      document({
        "/entries": send("entries", { [json]: { schema: entries } }),
        "/pairs": send("pairs", { [json]: { schema: pairs } }),
        "/range": send("range", { "application/*": { schema: pairs } }),
        "/rows": send("rows", {
          [json]: { schema: { type: "array", items: box } },
        }),
        "/batch": send("batch", {
          [json]: { schema: { anyOf: [box, { type: "array", items: box }] } },
        }),
        "/choice": send("choice", { [json]: { schema: choice } }),
        "/packet": send("packet", { "application/*": { schema: packet } }),
        "/content": send("content", { "application/*": { schema: choice } }),
        "/matrix": send("matrix", {
          "application/*": {
            schema: { type: "array", items: { type: "array", items: box } },
          },
        }),
        "/nested": send("nested", {
          [json]: {
            schema: {
              type: "object",
              properties: { data: choice },
              required: ["data"],
            },
          },
        }),
        "/mixed": send("mixed", {
          [json]: { schema: { type: "array", items: { oneOf: variants } } },
        }),
      }),
      `
      const dropped = {value:undefined};
      const good = {value:1};
      const invalid = Object.assign([dropped],{box:good});
      const attached = Object.assign([good],{box:dropped});
      function packet<T extends {box:typeof good}>(body:T) {
        return items.packet({contentType:"application/json",body});
      }
      const form = Object.assign(new FormData(),{box:good});
      const params = Object.assign(new URLSearchParams(),{box:good});
      function sendForm<T extends typeof form>(body:T) {
        return items.content({contentType:"application/json",/*TS2322*/body/*end*/});
      }
      function sendParams<T extends typeof params>(body:T) {
        return items.content({contentType:"application/json",/*TS2322*/body/*end*/});
      }
      const entries = {first:{},second:{box:dropped}};
      const opaque: {value:unknown} = {value:1};
      const rows: [typeof opaque,typeof dropped] = [opaque,dropped];
      declare const batch: api.BatchInput;
      if(false) {
        items.entries({/*TS2322*/body/*end*/:entries});
        items.pairs({/*TS2322*/body/*end*/:[entries.first,entries.second]});
        const {first,second} = entries;
        items.range({contentType:"application/json",/*TS2322*/body/*end*/:[first,second]});
        items.range({contentType:"application/json",body:[first,{box:opaque}]});
        items.rows({/*TS2322*/body/*end*/:rows});
        const hidden = Object.assign([dropped],{value:1});
        items.batch({/*TS2322*/body/*end*/:hidden});
        items.batch(batch);
        items.choice({/*TS2322*/body/*end*/:invalid});
        items.choice({/*TS2322*/body/*end*/:Object.assign([dropped],{box:dropped})});
        items.nested({body:{/*TS2322*/data/*end*/:invalid}});
        items.packet({contentType:"application/json",/*TS2322*/body/*end*/:form});
      }
      const optional = {kind:"optional" as const,value:undefined};
      const required = {kind:"required" as const,value:{toJSON:"metadata"}};
      const valid: [typeof opaque,typeof required] = [opaque,required];
      await items.mixed({body:[optional,required]});
      await items.rows({body:valid});
      await items.pairs({body:[entries.first,{box:opaque}]});
      await items.batch({body:Object.assign([{value:2}],{value:1})});
      await items.choice({body:attached});
      await items.nested({body:{data:attached}});
      await packet(Object.assign(new Set<number>(),{box:good}));
      await items.matrix({contentType:"application/json",body:[[{value:1}]]});
    `,
      mode
    );

    await expect(sent[0]?.json()).resolves.toStrictEqual([
      { kind: "optional" },
      { kind: "required", value: { toJSON: "metadata" } },
    ]);
    await expect(sent[1]?.json()).resolves.toStrictEqual([
      { value: 1 },
      { kind: "required", value: { toJSON: "metadata" } },
    ]);
    await expect(sent[2]?.json()).resolves.toStrictEqual([
      {},
      { box: { value: 1 } },
    ]);
    await expect(sent[3]?.json()).resolves.toStrictEqual([{ value: 2 }]);
    await expect(
      Promise.all(sent.slice(4).map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      '[{"value":1}]',
      '{"data":[{"value":1}]}',
      '{"box":{"value":1}}',
      '[[{"value":1}]]',
    ]);
  });

  it("checks each untagged JSON item against its own alternative", async () => {
    const properties = { toString: true, constructor: true };
    const label = { type: "object", properties, required: ["toString"] };
    const value = { type: "object", required: ["value"] };
    const ctor = { type: "object", properties, required: ["constructor"] };

    const rows = (other: Raw) => ({
      type: "array",
      items: { anyOf: [label, other] },
    });

    const sent = await exercise(
      document({
        "/values": send("values", {
          [json]: {
            schema: { type: "array", items: { anyOf: [value, record] } },
          },
        }),
        "/both": send("both", { [json]: { schema: rows(ctor) } }),
        "/labels": send("labels", {
          [json]: {
            schema: {
              type: "object",
              properties: { rows: rows(record) },
              required: ["rows"],
            },
          },
        }),
      }),
      `
      const value: unknown = 1;
      const other = {name:"ok"};
      const empty = {rows:[{},other]};
      const dropped = [{value:undefined},other];
      const label = {toString:value};
      const hidden = [label,{constructor:undefined,id:2}];
      if(false) {
        items.labels({/*TS2322*/body/*end*/:empty});
        items.values({/*TS2322*/body/*end*/:dropped});
        items.both({/*TS2322*/body/*end*/:hidden});
      }
      const mixed = [{value,id:1},{name:"ok",value:undefined}];
      const first = {...label,id:1}, second = {constructor:value,label:2};
      const pair = [first,second];
      await items.values({body:mixed});
      await items.labels({body:{rows:[label,other]}});
      await items.both({body:[label,{constructor:{toJSON:"meta"}}]});
      await items.both({body:pair});
    `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      '[{"value":1,"id":1},{"name":"ok"}]',
      '{"rows":[{"toString":1},{"name":"ok"}]}',
      '[{"toString":1},{"constructor":{"toJSON":"meta"}}]',
      '[{"toString":1,"id":1},{"constructor":1,"label":2}]',
    ]);
  });

  it("checks JSON triggers inside recursive intersections", async () => {
    const source = doc({
      openapi: "3.1.2",
      components: {
        schemas: {
          Node: { allOf: [ref("Left"), ref("Right")] },
          Left: { ...ref("Shared"), properties: { x: { const: 1 } } },
          Right: {
            allOf: [
              ref("Shared"),
              { if: { required: ["n"] }, else: { required: ["x"] } },
            ],
          },
          Shared: {
            properties: { n: ref("Node") },
            patternProperties: { "^x": ref("Right") },
          },
        },
      },
      paths: {
        "/nodes": send("nodes", { [json]: { schema: ref("Node") } }),
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      declare const items: api.Client["items"];
      items.nodes({body:{n:0}});
      items.nodes({body:{n:{x:1}}});
      items.nodes({/*TS2322*/body/*end*/:{}});
      items.nodes({/*TS2322*/body/*end*/:{n:{n:undefined}}});
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks submitted children of recursive pattern alternatives", async () => {
    const source = doc({
      openapi: "3.1.2",
      components: {
        schemas: {
          Node: {
            anyOf: [ref("Left"), ref("Right")],
            unevaluatedProperties: number,
            unevaluatedItems: false,
          },
          Left: { ...ref("Shared"), properties: { x: { const: 1 } } },
          Right: { allOf: [ref("Shared"), { required: ["x"] }] },
          Shared: {
            properties: { n: ref("Node") },
            patternProperties: { "^n": ref("Left"), e$: ref("Right") },
          },
        },
      },
      paths: {
        "/nodes": send("nodes", { [json]: { schema: ref("Node") } }),
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      declare const items: api.Client["items"];
      items.nodes({body:{n:0}});
      items.nodes({body:{n:{n:0}}});
      items.nodes({/*TS2322*/body/*end*/:{n:[0]}});
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks required JSON fields through recursive lists and tuples", async () => {
    const entry = requiredField("n");

    const source = doc({
      openapi: "3.1.2",
      components: {
        schemas: {
          List: { anyOf: [entry, { type: "array", items: ref("List") }] },
          Tuple: {
            anyOf: [entry, { type: "array", prefixItems: [ref("Tuple")] }],
          },
          Matrix: {
            anyOf: [
              entry,
              { type: "array", items: { type: "array", items: ref("Matrix") } },
            ],
          },
        },
      },
      paths: {
        "/list": send("list", { [json]: { schema: ref("List") } }),
        "/tuple": send("tuple", { [json]: { schema: ref("Tuple") } }),
        "/matrix": send("matrix", { [json]: { schema: ref("Matrix") } }),
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      declare const items: api.Client["items"], input: api.ListInput, tuple: api.TupleInput;
      function submit<T extends {n:number}>(body:T) {
        items.list({body});
        items.tuple({body});
      }
      items.matrix({body:[[{n:0}]]});
      items.tuple({body:{n:0}});
      items.tuple({body:[{n:0}]});
      items.list({body:{n:0}});
      items.list({body:[[{n:null}]]});
      items.list(input);
      items.tuple(tuple);
      items.list({/*TS2322*/body/*end*/:[[{n:undefined}]]});
      items.list({/*TS2322*/body/*end*/:[{n:{toJSON:()=>undefined}}]});
      items.tuple({body:[/*TS2322*/{}/*end*/]});
      items.matrix({/*TS2322*/body/*end*/:[[{n:undefined}]]});
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks open object prefixes and tuple tails when an array method conflicts", async () => {
    const entry = { type: "object", required: ["n"] };
    const prefix = { type: "array", prefixItems: [entry] };

    const source = doc({
      openapi: "3.1.2",
      components: {
        schemas: {
          Tree: {
            anyOf: [entry, { type: "array", prefixItems: [ref("Tree")] }],
          },
        },
      },
      paths: {
        "/tree": send("tree", { [json]: { schema: ref("Tree") } }),
        "/tail": send("tail", {
          [json]: { schema: { anyOf: [entry, { ...prefix, items: text }] } },
        }),
        "/spread": send("spread", {
          [json]: {
            schema: { ...prefix, prefixItems: [entry, text], items: number },
          },
        }),
        "/fixed": send("fixed", {
          [json]: { schema: { ...prefix, items: false } },
        }),
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      declare const items: api.Client["items"];
      const fields = {toString:undefined};
      const first: [{n:number}] = [{n:0}];
      const pair: [{n:number},string] = [{n:0},"x"];
      const duplicate: [{n:number},{n:number}] = [{n:0},{n:1}];
      const words: [{n:number},...string[]] = [{n:0},"x","y"];
      const missing: [{n:undefined}] = [{n:undefined}];
      const nodes: {n:number}[] = [{n:0}];
      function forward<T extends typeof pair>(body:T) { return items.tail({body}); }
      items.tree({body:[{n:0}]});
      items.tree({body:[[{n:0}]]});
      items.tree({body:nodes});
      items.tree({body:Object.assign(first,fields)});
      items.tail({body:pair});
      items.tail({body:Object.assign(pair,fields)});
      items.tail({body:words});
      items.spread({body:[{n:0},"x",1]});
      items.tree({/*TS2322*/body/*end*/:[{n:undefined}]});
      /*TS2345*/items.tree({body:Object.assign(missing,fields)})/*end*/;
      /*TS2345*/items.tail({body:Object.assign(duplicate,fields)})/*end*/;
      /*TS2345*/items.tail({body:Object.assign(["x"],fields)})/*end*/;
      /*TS2345*/items.tail({body:nodes})/*end*/;
      /*TS2345*/items.tail({body:Object.assign(nodes,fields)})/*end*/;
      /*TS2345*/items.spread({body:words})/*end*/;
      /*TS2345*/items.spread({body:Object.assign(words,fields)})/*end*/;
      /*TS2345*/items.fixed({body:Object.assign(pair,fields)})/*end*/;
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("accepts separately typed recursive JSON alternatives and lists", async () => {
    const entry = ref("Entry");
    const rows = ref("Rows");
    const box = { type: "object", required: ["value"] };

    const source = doc({
      openapi: "3.1.2",
      components: {
        schemas: {
          Entry: {
            anyOf: ["value", "other"].map((key) => ({
              type: "object",
              properties: { [key]: true, next: entry },
              required: [key],
            })),
          },
          Rows: { type: "array", items: rows },
        },
      },
      paths: {
        "/entries": send("entries", {
          [json]: { schema: { type: "array", items: entry } },
        }),
        "/lists": send("lists", {
          [json]: {
            schema: {
              type: "object",
              properties: { rows, box },
              required: ["rows", "box"],
            },
          },
        }),
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      type Left = {value:number,next?:Left};
      type Right = {other:number,next?:Right};
      type Rows = Rows[];
      declare const items: api.Client["items"], left: Left, right: Right, rows: Rows;
      items.entries({body:[left]});
      items.entries({body:[right]});
      items.lists({body:{rows,box:{value:1}}});
      items.lists({body:{rows,box:{/*TS2322*/value/*end*/:undefined}}});
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("preserves required keys of a JSON cookie in OpenAPI 3.1", async () => {
    const schema = {
      type: "object",
      properties: { id: {} },
      required: ["id"],
    };

    const source = doc({
      openapi: "3.1.2",
      info: { title: "Cookies", version: "1" },
      paths: {
        "/cookie": read("cookie", {
          in: "cookie",
          content: { [json]: { schema } },
        }),
      },
    });

    const result = await generateForMode(source, mode);

    const issues = await consumerDiagnostics(
      result,
      `
      declare const items: api.Client["items"];
      items.cookie({cookies:{q:{id:null}}});
      const missing = {id:undefined};
      items.cookie({cookies:{/*TS2322*/q/*end*/:missing}});
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("requires serialised keys in JSON parameters, YAML and encoded form fields", async () => {
    const schema = {
      type: "object",
      properties: { id: {}, note: {} },
      required: ["id"],
    };

    const content = { [json]: { schema } };

    const row = {
      schema: {
        type: "object",
        properties: { row: schema, loose: {} },
        required: ["row"],
      },
      encoding: { row: { contentType: json }, loose: { contentType: json } },
    };

    const source = document({
      "/query": read("search", { content }),
      "/path/{q}": read("path", { in: "path", content }),
      "/header": read("header", { in: "header", content }),
      "/whole": read("whole", { in: "querystring", content }),
      "/yaml": send("yaml", { "application/yaml": { schema } }),
      "/form": send("form", { [form]: row }),
      "/upload": send("upload", { "multipart/form-data": row }),
    });

    const sent = await exercise(
      source,
      `
        const bad = { id: undefined };
        const good = { id: null, note: undefined };
        const omitted = {id:{toJSON:()=>undefined}};
        declare const maybe: number | undefined;
        declare const stored: api.SearchInput;
        function submit<T extends string>(id: T) {
          items.search({query:{q:{id}}});
          items.form({body:{row:{id}}});
          items.upload({body:{row:{id}}});
          items.yaml({body:{id}});
        }
        if (false) {
          items.search({query:{q:{/*TS2322*/id/*end*/:undefined}}});
          items.path({path:{/*TS2322*/q/*end*/:bad}});
          items.header({headers:{/*TS2322*/q/*end*/:omitted}});
          items.whole({query:{/*TS2322*/id/*end*/:maybe}});
          items.yaml({/*TS2322*/body/*end*/:bad});
          items.form({body:{/*TS2322*/row/*end*/:bad}});
          items.upload({body:{/*TS2322*/row/*end*/:bad}});
          items.search(stored);
        }
        await items.search({query:{q:good}});
        await items.path({path:{q:good}});
        await items.header({headers:{q:good}});
        await items.whole({query:good});
        await items.yaml({body:good});
        await items.form({body:{row:good,loose:[{free:true}]}});
        await items.upload({body:{row:good}});
      `,
      mode
    );

    const [search, path, header, whole, yaml, fields, upload] = sent;
    const value = '{"id":null}';
    assert.isDefined(search);
    assert.isDefined(path);
    assert.isDefined(whole);
    expect(new URL(search.url).searchParams.get("q")).toBe(value);
    expect(decodeURIComponent(new URL(path.url).pathname)).toBe(
      `/path/${value}`
    );
    expect(header?.headers.get("q")).toBe(value);
    expect(decodeURIComponent(new URL(whole.url).search.slice(1))).toBe(value);
    await expect(yaml?.text()).resolves.toBe(value);

    for (const request of [fields, upload]) {
      const data = await request?.formData();
      expect(data?.get("row")).toBe(value);
    }
  });

  it("checks a JSON argument and body independently when forwarding a request", async () => {
    const schema = { type: "object", properties: { id: {} }, required: ["id"] };
    const content = { [json]: { schema } };
    const { post } = send("save", content);

    const source = document({
      "/save": {
        post: {
          ...post,
          parameters: [{ in: "query", name: "q", required: true, content }],
        },
      },
    });

    const [request] = await exercise(
      source,
      `
      type Id = { id: string };
      function forward<T extends {query: {q: Id}, body: Id}>(input: T) {
        return items.save(input);
      }
      const bad = {id:undefined};
      const body = {id:"saved"};
      const query = {q:{id:"found"}};
      if (false) {
        items.save({query:{/*TS2322*/q/*end*/:bad},body});
        items.save({query,/*TS2322*/body/*end*/:bad});
      }
      await forward({query,body});
    `,
      mode
    );

    assert.isDefined(request);
    expect(new URL(request.url).searchParams.get("q")).toBe('{"id":"found"}');
    await expect(request.text()).resolves.toBe('{"id":"saved"}');
  });

  it("checks JSON members in nested forms and binary media ranges", async () => {
    const file = { type: "string", format: "binary" };
    const schema = { type: "object", properties: { id: {} }, required: ["id"] };

    const part = {
      type: "object",
      properties: { row: schema },
      required: ["row"],
    };

    const multipart = "multipart/form-data";

    const source = document({
      "/nested": send("nested", {
        [multipart]: {
          schema: { type: "object", properties: { part }, required: ["part"] },
          encoding: {
            part: {
              contentType: multipart,
              encoding: { row: { contentType: json } },
            },
          },
        },
      }),
      "/range": send("range", {
        "application/*": { schema: { oneOf: [file, schema] } },
      }),
      "/mixed": send("mixed", {
        "application/yaml": { schema },
        "*/*": { schema: file },
      }),
    });

    const result = await generateForMode(source, mode);

    const issues = await consumerDiagnostics(
      result,
      `
      declare const items: api.Client["items"];
      const good = { id: null };
      const bad = { id: undefined };
      const invalidFile = {size:1,type:"",arrayBuffer:"x",bytes:"x",slice:"x",stream:"x",text:"x"};
      items.nested({body:{part:{row:good}}});
      items.nested({body:{part:{/*TS2322*/row/*end*/:bad}}});
      items.range({contentType:"application/json",body:good});
      items.range({contentType:"application/json",body:new Blob()});
      items.range({contentType:"application/json",/*TS2322*/body/*end*/:bad});
      items.mixed({contentType:"application/xml",body:new Blob()});
      items.mixed({contentType:"application/xml",/*TS2322*/body/*end*/:invalidFile});
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks required unknown JSON fields in unions, objects and arrays", async () => {
    const box = {
      type: "object",
      properties: {
        value: true,
        note: true,
        children: { type: "array", items: ref("Box") },
      },
      required: ["value"],
    };

    const nested = {
      type: "object",
      properties: {
        box: ref("Box"),
        byName: { type: "object", additionalProperties: ref("Box") },
      },
      required: ["box"],
    };

    const batch = { type: "array", items: ref("Box") };

    const sent = await exercise(
      doc({
        openapi: "3.1.0",
        components: { schemas: { Box: box, Batch: batch } },
        paths: {
          "/save": send("save", { [json]: { schema: box } }),
          "/nested": send("nested", { [json]: { schema: nested } }),
          "/closed": send("closed", {
            [json]: { schema: { ...nested, additionalProperties: false } },
          }),
          "/batch": send("batch", { [json]: { schema: ref("Batch") } }),
          "/optional": send("optional", { [json]: { schema: nested } }, false),
        },
      }),
      `
      declare const maybe: string | undefined;
      declare const stored: {body:{box:{value:string}}} | {body:{box:{value:undefined}}};
      type ByName<T> = {body:{box:{value:string}}} | {body:{box:{value:string},byName:{a:{value:T}}}};
      declare const sparse: ByName<undefined>;
      declare const present: ByName<number>;
      const valid = {value:"ok"};
      if(false) {
        items.save({body:{/*TS2322*/value/*end*/:undefined}});
        items.save({body:{/*TS2322*/value/*end*/:maybe}});
        items.nested({body:{box:{/*TS2322*/value/*end*/:undefined}}});
        items.batch({/*TS2322*/body/*end*/:[{value:1},{value:undefined}]});
        items.batch({/*TS2322*/body/*end*/:[{value:0,children:[{value:maybe}]}]});
        items.nested({body:{box:valid,/*TS2322*/byName/*end*/:{a:{value:Symbol()}}}});
        items.nested(/*TS2345*/stored/*end*/);
        items.optional(/*TS2345*/stored/*end*/);
        items.optional(/*TS2345*/sparse/*end*/);
        items.optional(present);
        items.optional();
        items.closed(/*TS2345*/stored/*end*/);
      }
      await items.save({body:{value:"ok",note:undefined}});
      await items.nested({body:{box:{value:null}}});
      await items.batch({body:[{value:0,children:[valid]}]});
    `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      '{"value":"ok"}',
      '{"box":{"value":null}}',
      '[{"value":0,"children":[{"value":"ok"}]}]',
    ]);
  });

  it("checks declared integer fields on serialised JSON children", async () => {
    const child = {
      type: "object",
      properties: { value: true, count: number },
      required: ["value", "count"],
    };

    const row = (entry: Raw = child) => ({
      type: "object",
      properties: { label: text, child: entry },
    });

    const source = doc({
      openapi: "3.1.0",
      components: {
        schemas: {
          Count: number,
          Child: {
            ...child,
            properties: { value: true, count: ref("Count") },
            required: ["value"],
          },
          Parent: row(ref("Child")),
        },
      },
      paths: {
        "/save": send("save", { [json]: { schema: row() } }),
        "/named": send("named", { [json]: { schema: ref("Parent") } }),
        "/counts": send("counts", {
          [json]: {
            schema: {
              type: "object",
              properties: {
                child,
                count: number,
                quantity: { type: ["integer", "string", "null"] },
                summary: { anyOf: [number, record] },
                alternate: {
                  anyOf: [number, { type: "array", items: number }],
                },
              },
            },
          },
        }),
        "/total": send("total", {
          [json]: { schema: requiredField("count", number) },
        }),
        "/choice": send("choice", {
          [json]: {
            schema: row({
              anyOf: [child, requiredField("count", { type: "number" })],
            }),
          },
        }),
      },
    });

    const body = mode === "zod" ? "/*TS2322*/body/*end*/" : "body";

    const sent = await exercise(
      source,
      `
      const fraction = { value: 1, count: 1.5 } as const;
      const whole = { value: 1.5, count: 1 } as const;
      const fixed = { ...fraction, toJSON() { return whole; } };
      const changed = { ...whole, toJSON() { return fraction; } };
      const replaced = { child: fraction, toJSON() { return { child: whole }; } };
      function check(value: unknown, count: number) {
        items.save({ body: { child: { value, count } } });
        items.named({ body: {} });
        items.named({ body: { child: { value: null } } });
        items.choice({ body: { child: fraction } });
        items.save({ /*TS2322*/body/*end*/: { child: { value: 1, count: 1.5 } } });
        items.save({ /*TS2322*/body/*end*/: { child: changed } });
        items.named({ /*TS2322*/body/*end*/: { child: fraction } });
        items.counts({ /*TS2322*/body/*end*/: { child: whole, toJSON() { return { child: whole, count: false }; } } });
        items.counts({ /*TS2322*/body/*end*/: { child: whole, toJSON() { return { child: whole, count: { toJSON() { return "x"; } } }; } } });
        items.counts({ /*TS2322*/body/*end*/: { child: whole, toJSON() { return { child: whole, count: { toJSON() { return 1.5 as const; } } }; } } });
        items.counts({ /*TS2322*/body/*end*/: { child: whole, toJSON() { return { quantity: { toJSON() { return false; } } }; } } });
        items.counts({ /*TS2322*/body/*end*/: { child: whole, toJSON() { return { alternate: "x" }; } } });
        items.counts({ /*TS2322*/body/*end*/: { child: whole, toJSON() { return { summary: [1] }; } } });
        items.total({ /*TS2322*/body/*end*/: { count: 1, toJSON() { return { count: Symbol() }; } } });
        items.total({ /*TS2322*/body/*end*/: { count: 1, toJSON() { return { count: 1.5 } as const; } } });
      }
      function forward<T extends api.SaveInput>(input: T) { items.save(input); }
      function forwardCounts<T extends api.CountsInput>(input: T) { items.counts(input); }
      function forwardQuantity<T extends string>(quantity: T) {
        items.counts({ body: { child: whole, toJSON() { return { quantity }; } } });
      }
      function send<T extends number>(count: T) {
        items.named({ body: { child: { value: 1.5, count } } });
        items.total({ body: { count: 1, toJSON() { return { count }; } } });
      }
      async function projected(call: Promise<unknown>) {
        if (${mode === "default"}) return await call;
        try {
          await call;
        } catch (error) {
          if (error instanceof TypeError) return;
          throw error;
        }
        throw new Error("Expected validation to reject the supplied count");
      }
      const valid = { ...whole, toJSON() { return { value: 1.5, count: 2 } as const; } };
      const root = { child: whole, toJSON() { return { child: valid }; } };
      function countFor(key: "count"): 2;
      function countFor(key: string): "x";
      function countFor(key: string) { return key === "count" ? 2 : "x"; }
      function bodyFor(key: ""): { count: 2 };
      function bodyFor(key: string): { count: "x" };
      function bodyFor(key: string) { return { count: key === "" ? 2 : "x" }; }
      await items.save({ body: { child: whole } });
      await items.save({ body: { child: valid } });
      await items.save({ body: root });
      await items.total({ body: { count: 1, toJSON: bodyFor } });
      await items.counts({ body: { child: whole, toJSON() { return { child: whole, count: { toJSON: countFor } }; } } });
      await items.counts({ body: { child: whole, toJSON() { return { child: whole, count: Symbol() }; } } });
      await items.counts({ body: { child: whole, toJSON() { return { alternate: [1], quantity: null } as const; } } });
      await items.counts({ body: { child: whole, toJSON() { return { quantity: new String("none"), summary: { name: "ok" } }; } } });
      await projected(items.save({ ${body}: { child: fixed } }));
      await projected(items.save({ ${body}: replaced }));
    `,
      mode
    );

    const whole = '{"child":{"value":1.5,"count":1}}';

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      whole,
      '{"child":{"value":1.5,"count":2}}',
      '{"child":{"value":1.5,"count":2}}',
      '{"count":2}',
      '{"child":{"value":1.5,"count":1},"count":2}',
      whole,
      '{"alternate":[1],"quantity":null}',
      '{"quantity":"none","summary":{"name":"ok"}}',
      ...(mode === "default" ? [whole, whole] : []),
    ]);
  });

  it("accepts extra literal keys on implicitly open nested JSON objects", async () => {
    const schema = {
      type: "object",
      properties: { label: text, child: requiredField("value") },
    };

    const required = { ...schema, required: ["child"] };
    const closed = { ...required, additionalProperties: false };

    const closedChild = {
      type: "object",
      properties: { child: requiredObject({ value: true }) },
    };

    const sent = await exercise(
      document({
        "/save": send("save", { [json]: { schema } }),
        "/put": send("put", { [json]: { schema: required } }),
        "/closed": send("closed", { [json]: { schema: closed } }),
        "/strict": send("strict", { [json]: { schema: closedChild } }),
        "/choice": send("choice", {
          [json]: { schema: { anyOf: [closed, requiredField("other", text)] } },
        }),
      }),
      `
      function relay<T extends api.SaveInput>(input: T) { return items.save(input); }
      function put<T extends { child: { value: number } }>(body: T) { return items.put({ body }); }
      declare const extraChild: { value: 1; hidden: string };
      declare const projected: { value: 1; toJSON(): {} };
      if (false) {
        items.put({ body: { extra: 1, child: { /*TS2322*/value/*end*/: undefined } } });
        items.put({ body: { child: projected, /*TS2353*/extra/*end*/: 1 } });
        items.save({ body: { label: "tea", /*TS2322*/toJSON/*end*/() { return null; } } });
        items.closed({ body: { child: { value: null }, /*TS2322*/extra/*end*/: 1 } });
        items.strict({ body: { child: extraChild, /*TS2353*/extra/*end*/: 1 } });
        items.choice({ body: { child: { value: null }, /*TS2353*/extra/*end*/: 1 } });
      }
      await items.save({ body: { label: "tea", extra: 1 } });
      await items.put({ body: { child: { value: null }, constructor: 3 } });
      await relay({ body: { child: { value: 2 }, length: 5 } });
    `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      '{"label":"tea","extra":1}',
      '{"child":{"value":null},"constructor":3}',
      '{"child":{"value":2},"length":5}',
    ]);
  });

  it("checks primitive results from child integer projections", async () => {
    const child = { type: "object", required: ["value", "count"] };

    const row = (count: Raw) => ({
      type: "object",
      properties: { child: { ...child, properties: { value: true, count } } },
    });

    const sent = await exercise(
      document({
        "/save": send("save", { [json]: { schema: row(number) } }),
        "/mixed": send("mixed", {
          [json]: { schema: row({ type: ["integer", "string"] }) },
        }),
      }),
      `
      const whole = { value: 1, count: 2 };
      const text = { child: { ...whole, toJSON() { return { value: 1, count: "two" }; } } };
      const dropped = { child: { ...whole, toJSON() { return null; } } };
      if (false) {
        items.save({ /*TS2322*/body/*end*/: text });
        items.save({ /*TS2322*/body/*end*/: dropped });
      }
      function forward<T extends typeof whole>(value: T) {
        const child = { ...whole, toJSON() { return value; } };
        return items.save({ body: { child } });
      }
      const nested = { value: 1, count: { toJSON() { return 3; } } };
      function project(key: "child"): typeof nested;
      function project(key: string): null;
      function project(key: string) { return key === "child" ? nested : null; }
      const selected = { ...whole, toJSON: project };
      const replaced = { ...dropped, toJSON() { return {}; } };
      await items.save({ body: replaced });
      await items.save({ body: { child: selected } });
      await forward(whole);
      await items.mixed({ body: text });
    `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      "{}",
      '{"child":{"value":1,"count":3}}',
      '{"child":{"value":1,"count":2}}',
      '{"child":{"value":1,"count":"two"}}',
    ]);
  });

  it("checks the JSON object returned by a named body or child", async () => {
    const schema = {
      type: "object",
      properties: { label: text, child: requiredField("value") },
    };

    const required = { ...schema, required: ["child"] };

    const sent = await exercise(
      document({
        "/save": send("save", { [json]: { schema } }),
        "/put": send("put", { [json]: { schema: required } }),
      }),
      `
      const changed = { label: "tea", child: { value: 1 }, toJSON() { return 0; } };
      const dropped = { label: "tea", child: { value: 1, toJSON() { return null; } } };
      const omitted = { label: "tea", child: { value: 1, toJSON() { return undefined; } } };
      if (false) {
        items.save({ /*TS2322*/body/*end*/: changed });
        items.save({ /*TS2322*/body/*end*/: dropped });
        items.put({ /*TS2322*/body/*end*/: omitted });
      }
      const kept = { child: { value: 1, toJSON() { return { value: 2 }; } } };
      const replaced = { ...dropped, toJSON() { return { label: "mint" }; } };
      await items.save({ body: omitted });
      await items.put({ body: kept });
      await items.save({ body: replaced });
    `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      '{"label":"tea"}',
      '{"child":{"value":2}}',
      '{"label":"mint"}',
    ]);
  });

  it("forwards generic JSON requests with union bodies", async () => {
    const inner = {
      type: "object",
      properties: { value: true },
      required: ["value"],
    };

    const packet = {
      type: "object",
      properties: {
        inner: {
          type: "object",
          properties: { id: true, box: inner },
          required: ["id"],
        },
      },
      required: ["inner"],
    };

    const patch = {
      type: "object",
      properties: { source: text },
      anyOf: [{ required: ["source"] }, { required: ["public"] }],
    };

    const sent = await exercise(
      document({
        "/save": send("save", {
          [json]: { schema: { anyOf: [text, packet] } },
        }),
        "/box": send("box", {
          [json]: { schema: { anyOf: [inner, text] } },
        }),
        "/patch": send("patch", { [json]: { schema: patch } }),
      }),
      `
      function save<T extends api.SaveInput>(input:T) { return items.save(input) }
      function patch<T extends api.PatchInput>(input:T) { return items.patch(input) }
      function box<T extends api.BoxInput>(input:T) { return items.box(input) }
      const model: api.BoxInput = {body:{value:1}};
      const callback: (input:api.BoxInput) => unknown = items.box;
      type Boxed<T, Id = number> = {body:{inner:{id:Id,box:{value:T}}}};
      type Sparse<T, Id = number> = {body:{inner:{id:Id}}} | Boxed<T, Id>;
      declare const sparse: Sparse<undefined>;
      declare const opaqueId: Sparse<undefined, unknown>;
      declare const valid: Sparse<string, unknown>;
      declare const unknownBox: Boxed<unknown> | Boxed<undefined>;
      declare const mixed: {body:string} | {body:{value:undefined}};
      if(false) {
        items.box(/*TS2345*/mixed/*end*/);
        items.save(/*TS2345*/sparse/*end*/);
        items.save(/*TS2345*/opaqueId/*end*/);
        items.save(/*TS2345*/unknownBox/*end*/);
        items.save(valid);
      }
      await items.box(model);
      await callback(model);
      await box(model);
      await save({body:{inner:{id:1,box:{value:null}}}});
      await patch({body:{source:"main"}});
    `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      '{"value":1}',
      '{"value":1}',
      '{"value":1}',
      '{"inner":{"id":1,"box":{"value":null}}}',
      '{"source":"main"}',
    ]);
  });

  it("requires unknown JSON fields to survive serialisation", async () => {
    const schema = {
      type: "object",
      properties: { tag: text, value: true, note: true },
      required: ["tag", "value"],
    };

    const sent = await exercise(
      document({
        "/save": send("save", { [json]: { schema } }),
        "/pick": send("pick", {
          [json]: { schema: { ...schema, additionalProperties: false } },
          [plain]: { schema: text },
        }),
        "/range": send("range", { "application/*": { schema } }),
      }),
      `
      interface Box<T> { tag:string; value:T }
      declare const unknownBox:Box<unknown>;
      const contentType = "application/json";
      function save<T extends string|number>(body:Box<T>) { return items.save({body}) }
      function saveProjected<T extends {toJSON():number}>(body:Box<T>) {
        return items.save({body});
      }
      function saveOmitted<T extends {toJSON():undefined}>(body:Box<T>) {
        return items.save({/*TS2322*/body/*end*/});
      }
      function saveFunction<T extends ()=>1>(body:Box<T>) {
        return items.save({/*TS2322*/body/*end*/});
      }
      function pick<T extends {toJSON():number[]}>(body:Box<T>) {
        return items.pick({contentType,body});
      }
      function range<T extends number[]>(body:Box<T>) {
        return items.range({contentType,body});
      }
      const dropped = {tag:"x",value:()=>1};
      const omitted = {tag:"x",value:{toJSON:()=>undefined}};
      if(false) {
        items.save({body:unknownBox});
        items.save({body:{tag:"x",/*TS2322*/value/*end*/:undefined}});
        items.save({body:{tag:"x",/*TS2322*/value/*end*/:Symbol()}});
        items.pick({contentType,/*TS2322*/body/*end*/:dropped});
        items.range({contentType,/*TS2322*/body/*end*/:omitted});
        items.range({contentType,/*TS2322*/body/*end*/:new Blob()});
      }
      const callable = Object.assign(()=>0,{toJSON:()=>9});
      await items.save({body:{tag:"x",value:callable,note:()=>1}});
      await save({tag:"x",value:0});
      await saveProjected({tag:"x",value:{toJSON:()=>3}});
      await pick({tag:"x",value:{toJSON(){return [1]}}});
      await range({tag:"x",value:[2]});
    `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      '{"tag":"x","value":9}',
      '{"tag":"x","value":0}',
      '{"tag":"x","value":3}',
      '{"tag":"x","value":[1]}',
      '{"tag":"x","value":[2]}',
    ]);
  });

  it("checks optional toJSON methods on required JSON fields", async () => {
    const sent = await exercise(
      document({
        "/save": send("save", {
          [json]: {
            schema: {
              ...closedObject({ toString: true }),
              required: ["toString"],
            },
          },
        }),
        "/box": send("box", { [json]: { schema: requiredField("value") } }),
      }),
      `
      interface Label<T> { name:string; toJSON?(key:string):T }
      const label:Label<string>={name:"stored",toJSON:key=>key};
      const plain:Label<string>={name:"plain"};
      const missing:Label<number | undefined>={name:"missing",toJSON:()=>undefined};
      const token:{toJSON:(()=>symbol) | undefined}={toJSON:()=>Symbol()};
      const callback:(()=>number) & {toJSON?:()=>number}=()=>1;
      const boxed=Object.assign(1,missing);
      interface Actions {
        length:number;
        bind():void;
        call():void;
        toJSON?:(key:"value")=>string;
      }
      function relay<T extends Actions>(value:T) { return items.box({body:{value}}) }
      if(false) {
        items.box({body:{/*TS2322*/value/*end*/:boxed}});
        items.save({/*TS2322*/body/*end*/:{toString:missing}});
        items.box({body:{/*TS2322*/value/*end*/:token}});
        items.box({body:{value:/*TS2322*/callback/*end*/}});
      }
      await items.save({body:{toString:label}});
      await items.box({body:{value:plain}});
      await items.box({body:{value:{toJSON:undefined}}});
      await relay({...label,length:2,bind(){},call(){}});
      `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      '{"toString":"toString"}',
      '{"value":{"name":"plain"}}',
      '{"value":{}}',
      '{"value":"value"}',
    ]);
  });

  it("requires JSON fields to survive inside objects and array items", async () => {
    const box = ref("Box");
    const rows = { type: "array", items: box };

    const schema = {
      type: "object",
      properties: { inner: box, rows },
    };

    const source = doc({
      openapi: "3.1.2",
      components: {
        schemas: {
          Anything: {},
          Box: {
            type: "object",
            properties: { value: ref("Anything"), child: box },
            required: ["value"],
          },
        },
      },
      paths: {
        "/save": send("save", {
          [json]: { schema: { ...schema, additionalProperties: false } },
        }),
        "/rows": send("rows", { [json]: { schema: rows } }),
        "/tree": send("tree", { [json]: { schema: box } }),
        "/pick": send("pick", {
          [json]: { schema: { ...schema, required: ["inner"] } },
          [plain]: { schema: text },
        }),
        "/range": send("range", { "application/*": { schema: rows } }),
        "/methods": send("methods", {
          [json]: {
            schema: {
              ...rows,
              items: {
                anyOf: [
                  { type: "object", required: ["toString"] },
                  { type: "null" },
                ],
              },
            },
          },
        }),
      },
    });

    const sent = await exercise(
      source,
      `
      const contentType = "application/json";
      const omitted = {value:{toJSON(){return undefined}}};
      const dropped = [omitted];
      declare const stored: api.Box;
      declare const maybe: ({toString:unknown} | null)[];
      function pick<T extends {contentType:typeof contentType, body:{inner:{value:string}}}>(request:T) {
        return items.pick(request);
      }
      function range<T extends {value:number}[]>(body:T) {
        return items.range({contentType,body});
      }
      if(false) {
        items.save({body:{/*TS2322*/inner/*end*/:{value:undefined}}});
        items.save({body:{/*TS2322*/rows/*end*/:[{value:0,child:{value:Symbol()}}]}});
        items.rows({/*TS2322*/body/*end*/:[{value:1},{value:()=>1}]});
        items.rows({/*TS2322*/body/*end*/:[stored,{value:undefined}]});
        items.rows({body:[stored,{value:1}]});
        items.tree({body:{value:1,/*TS2322*/child/*end*/:{value:undefined}}});
        items.pick({contentType,body:{/*TS2322*/inner/*end*/:omitted}});
        items.range({contentType,/*TS2322*/body/*end*/:dropped});
        items.methods({/*TS2322*/body/*end*/:[{}]});
        items.methods({body:maybe});
        items.save({body:{inner:stored}});
      }
      await items.save({body:{inner:{value:null},rows:[{value:[undefined]}]}});
      await items.rows({body:[{value:{toJSON(){return 1}}}]});
      await items.methods({body:[{toString:"own"}]});
      await pick({contentType,body:{inner:{value:"ok"}}});
      await range([{value:2}]);
      await items.range({contentType,body:[{value:0,child:{value:{toJSON(){return 1}}}}]});
    `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      '{"inner":{"value":null},"rows":[{"value":[null]}]}',
      '[{"value":1}]',
      '[{"toString":"own"}]',
      '{"inner":{"value":"ok"}}',
      '[{"value":2}]',
      '[{"value":0,"child":{"value":1}}]',
    ]);
  });

  it("checks required prototype keys on the matching JSON array item", async () => {
    const items: Raw = {
      oneOf: [
        {
          type: "object",
          properties: { kind: { const: "label" }, toString: true },
          required: ["kind", "toString"],
        },
        {
          type: "object",
          properties: { kind: { const: "title" }, title: text },
          required: ["kind", "title"],
        },
      ],
    };

    const sent = await exercise(
      document({
        "/save": send("save", { [json]: { schema: { type: "array", items } } }),
      }),
      `
      type Title = {kind:"title",title:string};
      function save(body:{kind:"label",toString:unknown}[] | Title[]) {
        return items.save({body});
      }
      declare const missing: ({kind:"label"} | (Title & {toString:number}))[];
      if(false) {
        items.save({/*TS2322*/body/*end*/:missing});
      }
      await save([{kind:"label",toString:"own"}]);
    `,
      mode
    );

    await expect(sent[0]?.json()).resolves.toStrictEqual([
      { kind: "label", toString: "own" },
    ]);
  });

  it("checks required array item fields that resolve to unknown", async () => {
    const fields = {
      save: ref("Opaque"),
      joined: { allOf: [ref("Empty"), ref("Anything")] },
      imported: { ...number, format: "imported" },
    };

    const paths: Raw = {};

    for (const [operation, value] of Object.entries(fields)) {
      const items = {
        type: "object",
        properties: { value },
        required: ["value"],
      };

      paths[`/${operation}`] = send(operation, {
        [json]: { schema: { type: "array", items } },
      });
    }

    const result = await generate({
      source: doc({
        openapi: "3.1.2",
        components: {
          schemas: {
            Opaque: { ...number, format: "opaque" },
            Empty: {},
            Anything: {},
          },
        },
        paths,
      }),
      ...(mode === "zod" && { validation: mode }),
      plugins: [
        {
          name: "opaque",
          mapScalar: ({ format }) => {
            if (format === "imported") {
              return { name: "Hidden", from: "domain" };
            }

            return format === "opaque" ? "unknown" : undefined;
          },
        },
      ],
    });

    const issues = await consumerDiagnostics(
      success(result),
      `
      declare const items: api.Client["items"], value: unknown;
      items.save({body:[{value}]});
      items.joined({body:[{value}]});
      items.imported({body:[{value}]});
      items.save({/*TS2322*/body/*end*/:[{value:undefined}]});
      items.joined({/*TS2322*/body/*end*/:[{value:undefined}]});
      items.imported({/*TS2322*/body/*end*/:[{value:undefined}]});
    `,
      'declare module "domain" {export type Hidden = unknown}'
    );

    expect(issues).toStrictEqual([]);
  });

  it("preserves extra keys when only an ordinary JSON field is required", async () => {
    const media = { schema: { required: ["a"] } };

    const sent = await exercise(
      document({
        "/save": send("save", { [json]: media }),
        "/pick": send("pick", { [json]: media, [plain]: { schema: text } }),
        "/range": send("range", { "application/*": media }),
      }),
      `
      const contentType = "application/json";
      const dropped = {toString:1,a:undefined};
      if(false) {
        items.save({/*TS2322*/body/*end*/:dropped});
        items.pick({contentType,/*TS2322*/body/*end*/:dropped});
        items.range({contentType,/*TS2322*/body/*end*/:dropped});
      }
      await items.save({body:{toString:1,a:"x"}});
      await items.pick({contentType,body:{toString:1,a:"x",extra:undefined}});
      await items.range({contentType,body:{toString:1,a:"x"}});
      await items.save({body:"x"});
    `,
      mode
    );

    const expected = { toString: 1, a: "x" };

    await expect(sent[0]?.json()).resolves.toStrictEqual(expected);
    await expect(sent[1]?.json()).resolves.toStrictEqual(expected);
    await expect(sent[2]?.json()).resolves.toStrictEqual(expected);
    await expect(sent[3]?.json()).resolves.toBe("x");
  });

  it("infers inline toJSON methods when selecting a closed body by content type", async () => {
    const schema = {
      ...closedObject({ constructor: true }),
      required: ["constructor"],
    };

    const sent = await exercise(
      document({
        "/save": send("save", {
          [json]: { schema },
          [plain]: { schema: text },
        }),
        "/pick": send("pick", {
          "application/*": { schema },
          [plain]: { schema: text },
        }),
      }),
      `
      const contentType = "application/json";
      await items.save({contentType,body:{constructor:{toJSON(){return 1}}}});
      await items.pick({contentType,body:{constructor:{toJSON:()=>2}}});
    `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual(['{"constructor":1}', '{"constructor":2}']);
  });

  it("checks required JSON methods on every request for the selected media type", async () => {
    const media = {
      schema: { ...closedObject({ toString: true }), required: ["toString"] },
    };

    const sent = await exercise(
      document({
        "/save": send("save", { [json]: media }),
        "/pick": send("pick", { [json]: media, [plain]: { schema: text } }),
        "/range": send("range", { "application/*": media }),
      }),
      `
      const contentType = "application/json";
      declare const maybe: {toJSON():number | undefined};
      declare const stored: {body:{toString:string}} | {body:{toString:undefined}};
      declare const missing:
        | {contentType:"application/json",body:{toString:string}}
        | {contentType:"application/json",body:{toString:undefined}};
      declare const mixed:
        | {contentType:"application/json",body:{toString:number}}
        | {contentType:"text/plain",body:string};
      if(false) {
        items.save(/*TS2345*/stored/*end*/);
        items.pick({contentType,body:{/*TS2322*/toString/*end*/:maybe}});
        items.pick(/*TS2345*/missing/*end*/);
        items.range(/*TS2345*/missing/*end*/);
        items.pick(mixed);
      }
      await items.range({contentType,body:{toString:{toJSON(){return 1}}}});
    `,
      mode
    );

    await expect(sent[0]?.text()).resolves.toBe('{"toString":1}');
  });

  it("checks required and forbidden JSON fields after applying their toJSON methods", async () => {
    const schema = {
      ...closedObject({ constructor: true }),
      required: ["constructor"],
    };

    const sent = await exercise(
      document({
        "/save": send("save", { [json]: { schema } }),
        "/id": send("id", { [json]: { schema: closedObject({ id: number }) } }),
      }),
      `
      const method = Object.assign(()=>"ok",{toJSON:()=>"present"});
      const stored = {id:1,toString:method};
      const omitted = Object.assign(()=>"ok",{toJSON:()=>undefined});
      if(false) {
        items.id({body:{id:1,/*TS2322*/toString/*end*/:method}});
        items.id({body:{id:1,/*TS2322*/constructor/*end*/:method}});
        items.id({/*TS2322*/body/*end*/:stored});
        items.id({body:{id:1,toString:omitted}});
        items.save({/*TS2322*/body/*end*/:{constructor:()=>null}});
        items.save({/*TS2322*/body/*end*/:{constructor:{toJSON:()=>undefined}}});
        items.save({/*TS2322*/body/*end*/:{constructor:{toJSON:()=>Symbol()}}});
      }
      await items.save({body:{constructor:method}});
      await items.save({body:{constructor:"declared"}});
    `,
      mode
    );

    await expect(sent[0]?.text()).resolves.toBe('{"constructor":"present"}');
    await expect(sent[1]?.text()).resolves.toBe('{"constructor":"declared"}');
  });

  it("rejects required JSON fields attached to transports, functions and arrays", async () => {
    const box = {
      type: "object",
      properties: { value: true },
      required: ["value"],
    };

    const sent = await exercise(
      document({
        "/save": send("save", { [json]: { schema: box } }),
        "/label": send("label", {
          [json]: {
            schema: {
              type: "object",
              properties: { toString: true },
              required: ["toString"],
            },
          },
        }),
        "/pick": send("pick", { [json]: { schema: { anyOf: [box, list] } } }),
        "/range": send("range", { "application/*": { schema: box } }),
      }),
      `
      const plain = {value:1};
      const form = Object.assign(new FormData(),plain);
      const query = Object.assign(new URLSearchParams(),plain);
      const rows = Object.assign([1],plain);
      const wrong = Object.assign(["x"],plain);
      const label = Object.assign([1],{toString:1});
      const callback = Object.assign(()=>1,plain);
      declare const first: typeof form | typeof plain;
      declare const last: typeof plain | typeof form;
      declare const before: {body:typeof query} | {body:typeof plain};
      declare const after: {body:typeof plain} | {body:typeof query};
      if(false) {
        items.save({/*TS2322*/body/*end*/:form});
        items.save({/*TS2322*/body/*end*/:first});
        items.save({/*TS2322*/body/*end*/:last});
        items.save(/*TS2345*/before/*end*/);
        items.save(/*TS2345*/after/*end*/);
        items.save({/*TS2322*/body/*end*/:callback});
        items.save({/*TS2322*/body/*end*/:rows});
        items.label({/*TS2322*/body/*end*/:label});
        items.pick({/*TS2322*/body/*end*/:wrong});
      }
      function carry<T extends {body:{toString:number} & Iterable<number>}>(input:T) {
        return items.label(input);
      }
      function saveLabel<T extends {toString:number}>(body:T) {
        return items.label({body});
      }
      function saveForm<T extends FormData & typeof plain>(body:T) {
        return items.save({/*TS2322*/body/*end*/});
      }
      const raw = Object.assign(new Blob(['{"value":4}']),plain);
      function range<T extends {contentType:"application/json",body:typeof raw | typeof plain}>(input:T) {
        return items.range(${mode === "zod" ? "/*TS2345*/input/*end*/" : "input"});
      }
      const data = {...plain,append:"ok",arrayBuffer:2};
      await items.save({body:data});
      await items.pick({body:rows});
      await carry({body:{toString:2,*[Symbol.iterator](){yield 1}}});
      await saveLabel({toString:3});
      if (${mode === "default"}) await range({contentType:"application/json",body:raw});
    `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      '{"value":1,"append":"ok","arrayBuffer":2}',
      "[1]",
      '{"toString":2}',
      '{"toString":3}',
      ...(mode === "default" ? ['{"value":4}'] : []),
    ]);
  });

  it("rejects inherited array and primitive methods but sends own JSON fields on iterables", async () => {
    const sorted = {
      type: "object",
      properties: { sort: record },
      required: ["sort"],
    };

    const rounded = objectOrList({ toFixed: true });

    const source = document({
      "/save": send("save", { [json]: { schema: sorted } }),
      "/map": send("map", { [json]: objectOrList({ map: true }) }),
      "/trim": send("trim", { [json]: objectOrList({ trim: ref("Name") }) }),
      "/round": send("round", { [json]: rounded }),
      "/batch": send("batch", {
        [json]: { schema: { type: "array", items: rounded.schema } },
      }),
    });

    const sent = await exercise(
      source,
      `
      const { save, map, trim, round, batch } = items;
      const iterable = { *[Symbol.iterator]() { yield 1; } };
      const body = { sort: { name: "ok" }, ...iterable };
      const input: api.SaveInput = { body };
      function forward<T extends ({ toFixed: number } | number[])[]>(body: T) {
        return batch({ body });
      }
      await save(input);
      await map({ body: { map: "ok", ...iterable } });
      await trim({ body: { trim: "ok", ...iterable } });
      await round({ body: { toFixed: 1, ...iterable } });
      await round({ body: [1] });
      await forward([{ toFixed: 2, ...iterable }, [3]]);
      if (false) {
        save({ body: { sort: { name: "ok" } } });
        round({ body: { toFixed: 1 } });
        const invalid: api.SaveInput = { /*TS2322*/body/*end*/: ["wrong"] };
        save({ /*TS2322*/body/*end*/: ["wrong"] });
        const wrong = ["wrong"];
        map({ /*TS2322*/body/*end*/: wrong });
        trim({ /*TS2322*/body/*end*/: "wrong" });
        round({ /*TS2322*/body/*end*/: 42 });
        const numbers: api.BatchInput = { body: [/*TS2322*/42/*end*/] };
        batch({ /*TS2322*/body/*end*/: [42] });
      }
      `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      '{"sort":{"name":"ok"}}',
      '{"map":"ok"}',
      '{"trim":"ok"}',
      '{"toFixed":1}',
      "[1]",
      '[{"toFixed":2},[3]]',
    ]);
  });

  it("keeps extra keys on implicit and intersected objects and rejects inherited Map entries", async () => {
    const entries = { properties: { entries: record }, required: ["entries"] };

    const source = doc({
      openapi: "3.1.2",
      components: {
        schemas: {
          Text: text,
          Mapped: {
            properties: { map: ref("Text") },
            required: ["map"],
            items: number,
          },
          Entries: { ...entries, items: number },
          Parent: { type: "object", ...entries },
          Bound: {
            allOf: [ref("Parent"), { type: ["object", "null"] }],
          },
        },
      },
      paths: {
        "/map": send("map", { [json]: { schema: ref("Mapped") } }),
        "/save": send("save", { [json]: { schema: ref("Entries") } }),
        "/bound": send("bound", { [json]: { schema: ref("Bound") } }),
      },
    });

    const sent = await exercise(
      source,
      `
      const model: api.Mapped = { map: "ok", note: "model" };
      const input: api.MapInput = { body: { map: "ok", note: "input" } };
      await items.map({ body: model });
      await items.map(input);
      await items.map({ body: { map: "ok", note: "call" } });
      await items.save({ body: { entries: { name: "ok" }, note: "own" } });
      await items.bound({ body: { entries: { name: "ok" }, note: "extra" } });
      if (false) {
        const value = new Map([["x", 1]]);
        const /*TS2322*/invalid/*end*/: api.Entries = value;
        const bad: api.SaveInput = { /*TS2322*/body/*end*/: value };
        items.save({ /*TS2322*/body/*end*/: value });
        const /*TS2322*/inherited/*end*/: api.Bound = value;
        items.bound({ /*TS2322*/body/*end*/: value });
      }
      `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      '{"map":"ok","note":"model"}',
      '{"map":"ok","note":"input"}',
      '{"map":"ok","note":"call"}',
      '{"entries":{"name":"ok"},"note":"own"}',
      '{"entries":{"name":"ok"},"note":"extra"}',
    ]);
  });

  it("requires own JSON fields when nested keys match inherited methods", async () => {
    const source = doc({
      openapi: "3.1.2",
      components: {
        schemas: {
          Named: requiredField(
            "constructor",
            requiredField("name", requiredField("toUpperCase"))
          ),
          Sized: requiredField(
            "toString",
            requiredField("length", requiredField("toFixed"))
          ),
        },
      },
      paths: {
        "/named": send("named", { [json]: { schema: ref("Named") } }),
        "/sized": send("sized", { [json]: { schema: ref("Sized") } }),
      },
    });

    const sent = await exercise(
      source,
      `
      interface Extended extends api.Named { note: string }
      const body: Extended = { constructor: { name: { toUpperCase: 1 } }, note: "own" };
      await items.named({ body });
      await items.sized({ body: { toString: { length: { toFixed: 2 } } } });
      if (false) {
        const missing = { note: "missing" };
        items.named({ /*TS2322*/body/*end*/: {} });
        items.sized({ /*TS2322*/body/*end*/: missing });
      }
      `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      '{"constructor":{"name":{"toUpperCase":1}},"note":"own"}',
      '{"toString":{"length":{"toFixed":2}}}',
    ]);
  });

  it("requires own query and form fields named after number methods", async () => {
    const schema = {
      type: "object",
      required: ["toPrecision"],
      properties: { toPrecision: record },
    };

    const source = document({
      "/find": read("find", { schema }),
      "/submit": send("submit", { [form]: { schema } }),
    });

    const [query, submission] = await exercise(
      source,
      `
      const value = { toPrecision: { name: "Ada" } };
      const find: api.FindInput = { query: { q: value } };
      const submit: api.SubmitInput = { body: value };
      await items.find(find);
      await items.submit(submit);
      if (false) {
        const invalidQuery: api.FindInput = { query: { /*TS2322*/q/*end*/: 3 } };
        const invalidForm: api.SubmitInput = { /*TS2322*/body/*end*/: 3 };
        items.find({ query: { /*TS2322*/q/*end*/: 3 } });
        items.submit({ /*TS2322*/body/*end*/: 3 });
      }
      `,
      mode
    );

    const encoded = "toPrecision=%7B%22name%22%3A%22Ada%22%7D";
    expect(new URL(query?.url ?? "").search).toBe(`?${encoded}`);
    await expect(submission?.text()).resolves.toBe(encoded);
  });

  it("checks JSON object fields independently of valid array alternatives", async () => {
    const closed = { ...closedObject({ value: true }), required: ["value"] };

    const named = {
      ...closedObject({ toString: true, other: number }),
      required: ["toString"],
    };

    const sent = await exercise(
      document({
        "/update": send("update", {
          [json]: objectOrList({
            append: text,
            delete: text,
            slice: text,
            value: true,
          }),
        }),
        "/label": send("label", { [json]: objectOrList({ toString: true }) }),
        "/ctor": send("ctor", { [json]: objectOrList({ constructor: true }) }),
        "/named": send("named", {
          [json]: { schema: { anyOf: [named, list] } },
        }),
        "/closed": send("closed", {
          "application/*": { schema: { anyOf: [closed, list] } },
        }),
        "/fields": send("fields", {
          "application/*": objectOrList({
            append: text,
            slice: text,
            value: true,
          }),
        }),
        "/range": send("range", {
          "application/*": objectOrList({ value: true }),
        }),
      }),
      `
      function forward(input:api.UpdateInput) {
        return items.update(input);
      }
      function choose(asArray:boolean) {
        const first = asArray ? {body:[1]} : {body:{other:1}};
        const last = asArray ? {body:{other:1}} : {body:[1]};
        const mixed: {body:{toString:number}} | typeof first = asArray ? {body:{toString:2}} : first;
        const valid = asArray ? {body:[1]} : {body:{toString:2}};
        if(false) {
          items.label(/*TS2345*/first/*end*/);
          items.label(/*TS2345*/last/*end*/);
          items.label(/*TS2345*/mixed/*end*/);
          items.ctor(/*TS2345*/first/*end*/);
          items.ctor(/*TS2345*/last/*end*/);
          items.named(/*TS2345*/first/*end*/);
        }
        return items.label(valid);
      }
      const data = Object.assign(new Set<number>(),{value:1});
      function save<T extends {contentType:"application/json",body:typeof data}>(input:T) {
        return items.range(input);
      }
      const fields = {append:"a",slice:"b",value:1};
      function saveFields<T extends {contentType:"application/json",body:typeof fields}>(input:T) {
        return items.fields(input);
      }
      type Vendor = "application/vnd.a+json" | "application/vnd.b+json";
      type RequestOf<T> = {contentType:Vendor,body:T};
      declare const change: RequestOf<{value:number}> | RequestOf<number[]>;
      function relay<T extends RequestOf<number[]>>(input:T) {
        return items.closed(input);
      }
      async function send(contentType:Vendor) {
        const rows = Object.assign([1],{value:1});
        const wrong = Object.assign(["x"],{value:1});
        if(false) {
          items.range({contentType,/*TS2322*/body/*end*/:wrong});
          items.closed({contentType,/*TS2322*/body/*end*/:fields});
          items.closed(change);
        }
        await items.closed({contentType,body:{value:2}});
        await items.fields({contentType,body:fields});
        await items.range({contentType,body:rows});
        await items.range({contentType,body:[2]});
        await relay({contentType,body:[4]});
      }
      type Choice<T> = {body:number[]} | {body:{toString:T}};
      declare const missing: Choice<undefined>, valid: Choice<true>;
      declare const stored: api.LabelInput;
      if(false) {
        items.label(/*TS2345*/missing/*end*/);
        items.label(valid);
        items.label(stored);
      }
      await forward({body:{append:"a",delete:"b",slice:"c",value:1}});
      await forward({body:[3]});
      await save({contentType:"application/json",body:data});
      await saveFields({contentType:"application/json",body:fields});
      await send("application/vnd.a+json");
      await choose(true);
      await choose(false);
    `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      '{"append":"a","delete":"b","slice":"c","value":1}',
      "[3]",
      '{"value":1}',
      '{"append":"a","slice":"b","value":1}',
      '{"value":2}',
      '{"append":"a","slice":"b","value":1}',
      "[1]",
      "[2]",
      "[4]",
      "[1]",
      '{"toString":2}',
    ]);
  });

  it("checks a forwarded prototype field against the declared JSON keys", async () => {
    const fields = {
      constructor: true,
      hasOwnProperty: true,
      isPrototypeOf: true,
      propertyIsEnumerable: true,
      toLocaleString: true,
      toString: true,
      valueOf: true,
    };

    const source = doc({
      openapi: "3.1.2",
      components: {
        schemas: {
          Closed: {
            ...closedObject({ toString: true }),
            required: ["toString"],
          },
          Entry: {
            type: "object",
            properties: { constructor: record },
            required: ["constructor"],
          },
          Tree: {
            type: "object",
            properties: { toString: true, child: ref("Tree") },
            required: ["toString"],
          },
          Fields: {
            type: "object",
            properties: fields,
            required: Object.keys(fields),
          },
        },
      },
      paths: {
        "/save": send("save", { [json]: { schema: ref("Closed") } }),
        "/entry": send("entry", { [json]: { schema: ref("Entry") } }),
        "/tree": send("tree", { [json]: { schema: ref("Tree") } }),
        "/nest": send("nest", {
          [json]: {
            schema: {
              type: "object",
              properties: { fields: ref("Fields") },
              required: ["fields"],
            },
          },
        }),
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      declare const items:api.Client["items"], entry:Readonly<api.Entry>;
      function save<T extends api.SaveInput>(input:T) { return items.save(input) }
      function tree<T extends api.TreeInput>(input:T) { return items.tree(input) }
      function extra<T extends {toString:number,extra:string}>(body:T) {
        return items.save({/*TS2322*/body/*end*/});
      }
      function omitted<T extends {toString:string|undefined}>(body:T) {
        return items.save({/*TS2322*/body/*end*/});
      }
      items.entry({body:entry});
      items.entry({body:{...entry}});
      declare const child: {toString:string|(()=>string)};
      items.tree({body:{toString:1,/*TS2322*/child/*end*/}});
      const fields = {
        constructor:1,hasOwnProperty:2,isPrototypeOf:3,propertyIsEnumerable:4,
        toLocaleString:5,toString:6,valueOf:7
      };
      items.nest({body:{fields}});
      const { valueOf, ...missing } = fields;
      const /*TS2322*/bad/*end*/: api.Fields = missing;
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks array elements when a forwarded body shadows toString", async () => {
    const choice = objectOrList({ toString: true });

    const sent = await exercise(
      document({
        "/save": send("save", { [json]: choice }),
        "/pick": send("pick", { [json]: choice, [plain]: { schema: text } }),
      }),
      `
      const fields: {toString: unknown} = {toString: undefined};
      const numbers = Object.assign([1], fields);
      const words = Object.assign(["x"], fields);
      type Json<T> = {contentType:"application/json", body:T};
      function save<T extends number[]>(body:T) {
        return items.save({body});
      }
      function pick<T extends Json<number[]>>(request:T) {
        return items.pick(request);
      }
      function badBody<T extends number[] | typeof words>(body:T) {
        return items.save({/*TS2322*/body/*end*/});
      }
      function badRequest<T extends Json<number[]> | Json<typeof words>>(request:T) {
        return items.pick(/*TS2345*/request/*end*/);
      }
      if(false) {
        items.save({/*TS2322*/body/*end*/:words});
        items.pick({contentType:"application/json",/*TS2322*/body/*end*/:words});
      }
      await save(numbers);
      await pick({contentType:"application/json",body:numbers});
      `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual(["[1]", "[1]"]);
  });

  it("checks integer items on the selected JSON array request", async () => {
    const ids = { schema: ref("Ids") };
    const readings = { schema: { type: "array", items: { type: "number" } } };
    const counted = "application/vnd.counts+json";

    const source = document({
      "/ids": send("ids", { [json]: ids }),
      "/optional": send("optional", { [json]: ids }, false),
      "/range": send("range", { "application/*": ids }),
      "/pick": send("pick", { [counted]: ids, "application/*": readings }),
      "/choose": send(
        "choose",
        { [counted]: ids, "application/*": readings },
        false
      ),
      "/bounded": send("bounded", {
        [json]: { schema: { ...list, items: { ...number, maximum: 10 } } },
      }),
      "/choice": send("choice", {
        [json]: { schema: { anyOf: [ref("Ids"), { type: "null" }] } },
      }),
      "/nullable": send("nullable", {
        [json]: {
          schema: {
            type: ["array", "null"],
            items: { type: ["integer", "null"] },
          },
        },
      }),
      "/labels": send("labels", {
        [json]: { schema: { ...list, items: { oneOf: [number, text] } } },
      }),
      "/mixed": send("mixed", {
        [json]: {
          schema: { ...list, items: { anyOf: [number, { type: "number" }] } },
        },
      }),
      "/exceptions": send("exceptions", {
        [json]: {
          schema: { ...list, items: { anyOf: [number, { const: 1.5 }] } },
        },
      }),
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      declare const items: api.Client["items"];
      const contentType = "application/vnd.counts+json";
      declare const values: number[], pair: [1, 1.5], ints: [1, 2];
      const shadowed = Object.assign(pair, {toString:undefined});
      items.ids({body:Object.assign(ints, {toString:undefined})});
      items.choose({contentType:"application/json", body:shadowed});
      /*TS2345*/items.ids({body:shadowed})/*end*/;
      /*TS2345*/items.choose({contentType, body:shadowed})/*end*/;
      items.ids({body:values});
      items.ids({body:[0, -1, 1e21]});
      items.optional();
      items.optional({body:[1] as const});
      declare const options: api.CallOptions[];
      items.choose();
      items.choose({contentType, body:[1]}, ...options);
      items.choose({contentType:"application/json", body:[1.5]});
      items.optional({body:values}, ...options);
      items.choice({body:null});
      items.choice({body:[1]});
      items.bounded({body:[1]});
      items.pick({contentType, body:[1]});
      items.pick({contentType:"application/json", body:[1.5]});
      items.range({contentType, body:[1]});
      items.nullable({body:null});
      items.nullable({body:[null, 1]});
      items.exceptions({body:[1, 1.5]});
      items.labels({body:["ok", 1]});
      items.mixed({body:[1.5]});
      /*TS2345*/items.labels({body:["ok", 1.5]})/*end*/;
      /*TS2345*/items.ids({body:[1.5]})/*end*/;
      /*TS2345*/items.ids({body:pair})/*end*/;
      /*TS2345*/items.ids({body:[...values, 1.5]})/*end*/;
      /*TS2345*/items.optional({body:[1.5] as const})/*end*/;
      /*TS2345*/items.pick({contentType, body:[1.5]})/*end*/;
      /*TS2345*/items.choose({contentType, body:[1.5] as const})/*end*/;
      /*TS2345*/items.bounded({body:[1.5]})/*end*/;
      /*TS2345*/items.choice({body:[1.5]})/*end*/;
      /*TS2345*/items.range({contentType, body:[1e-7]})/*end*/;
      /*TS2345*/items.nullable({body:[null, 1.5]})/*end*/;
      /*TS2345*/items.exceptions({body:[1, 2.5]})/*end*/;
      function relay<N extends number>(body:N[]) { return items.ids({body}) }
      function invalid<T extends [1,1.5]>(body:T) {
        /*TS2345*/items.ids({body})/*end*/;
      }
      type Counts<T> = {contentType: typeof contentType, body:T};
      type Readings = {contentType:"application/json", body:[1.5]};
      declare const valid: Counts<[1]> | Readings;
      declare const mixed: Counts<[1.5]> | Readings;
      items.pick(valid);
      /*TS2345*/items.pick(mixed)/*end*/;
      declare const sameType: Counts<[1]> | Counts<[1.5]>;
      declare const media: typeof contentType | "application/json";
      declare const optional: {body:[1]} | {body:[1.5]};
      items.choose(valid, ...options);
      items.choose({contentType:media, body:[1]});
      items.choose({contentType, body:values, /*TS2353*/extra/*end*/:1});
      /*TS2345*/items.optional(optional)/*end*/;
      /*TS2345*/items.choose(mixed)/*end*/;
      /*TS2345*/items.choose(sameType)/*end*/;
      function forward<T extends typeof valid>(request:T) {
        items.choose(request);
        return items.pick(request);
      }
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks JSON array items after an intersection reduces the body to never", async () => {
    const choice = objectOrList({ toString: true });

    const sent = await exercise(
      document({
        "/save": send("save", { [json]: { schema: ref("Ids") } }),
        "/bulk": send("bulk", { "application/*": { schema: list } }),
        "/pick": send("pick", { [json]: choice, [plain]: { schema: text } }),
        "/range": send("range", { "application/*": choice }),
        "/open": send("open", {
          [json]: choice,
          "application/vnd.any+json": {},
        }),
        "/select": send("select", {
          [json]: { schema: list },
          "application/vnd.words+json": {
            schema: { type: "array", items: text },
          },
        }),
        "/records": send("records", {
          [json]: { schema: { type: "array", items: record } },
        }),
        "/pair": send("pair", {
          [json]: {
            schema: {
              type: "array",
              prefixItems: [number, text],
              minItems: 2,
              items: false,
            },
          },
        }),
        "/words": send(
          "words",
          {
            [json]: { schema: { type: "array", items: text } },
          },
          false
        ),
      }),
      `
      const fields = {toString:undefined, append:"x", delete:"y"};
      const numbers = Object.assign([1], fields);
      const words = Object.assign(["x"], fields);
      const empty = Object.assign([], fields);
      const objects = Object.assign([{name:"x"}], fields);
      const invalid = Object.assign([{name:1}], fields);
      const pair: [number, number] = [1, 2];
      const tuple = Object.assign(pair, {toString:undefined});
      const ordered: [number, string] = [1, "x"];
      const reversed: [string, number] = ["x", 1];
      const noMap = Object.assign(["x"], {map:undefined});
      type Json<T> = {contentType:"application/json", body:T};
      function save<T extends number[]>(body:T) {
        return items.save({body});
      }
      function pick<T extends Json<number[]> | Json<typeof numbers>>(input:T) {
        return items.pick(input);
      }
      function range<T extends Json<number[]> | Json<typeof empty>>(input:T) {
        return items.range(input);
      }
      function wrong<T extends Json<number[]> | Json<typeof words>>(input:T) {
        /*TS2345*/items.pick(input)/*end*/;
        /*TS2345*/items.range(input)/*end*/;
        /*TS2345*/items.select(input)/*end*/;
      }
      function forward<T extends number[] | typeof numbers>(body:T, call?:api.CallOptions) {
        return items.save({body}, call);
      }
      function bulk<T extends {body:number[]} | {body:typeof numbers}>(input:T) {
        return items.bulk({contentType:"application/json", ...input});
      }
      function badBulk<T extends {body:number[]} | {body:typeof words}>(input:T) {
        /*TS2345*/items.bulk({contentType:"application/json", ...input})/*end*/;
      }
      function badBody<T extends number[] | typeof words>(body:T) {
        /*TS2345*/items.save({body})/*end*/;
        /*TS2345*/items.pick({contentType:"application/json",body})/*end*/;
      }
      function badOnly<T extends typeof words>(body:T) {
        /*TS2345*/items.range({contentType:"application/json",body})/*end*/;
      }
      function badRecords<T extends {name:string}[] | typeof invalid>(body:T) {
        /*TS2345*/items.records({body})/*end*/;
      }
      declare const mixed: number[] | typeof words;
      type Args = [api.SaveInput, (api.CallOptions | undefined)?];
      type SaveInput = Assert<Equal<Parameters<typeof items.save>,Args>>;
      declare const options: api.CallOptions[];
      declare const replacement: (...args:Args) => ReturnType<typeof items.save>;
      if(false) {
        const saveMethod: typeof items.save = replacement;
        /*TS2345*/items.save({body:words})/*end*/;
        /*TS2345*/items.save({body:mixed})/*end*/;
        /*TS2345*/items.save({body:objects})/*end*/;
        /*TS2345*/items.save({body:noMap})/*end*/;
        /*TS2345*/items.pair({body:Object.assign(reversed, fields)})/*end*/;
        /*TS2345*/items.records({body:invalid})/*end*/;
        /*TS2345*/items.select({contentType:"application/json",body:words})/*end*/;
        /*TS2345*/items.select({contentType:"application/vnd.words+json",body:tuple})/*end*/;
        /*TS2345*/items.words({body:numbers})/*end*/;
        items.words();
        items.save({body:numbers}, ...options);
        items.save({body:Object.assign([], {toString:undefined})});
      }
      await save([1]);
      await forward(numbers);
      await range({contentType:"application/json",body:empty});
      await items.save({body:numbers});
      await pick({contentType:"application/json",body:numbers});
      await items.words({body:words});
      await items.open({contentType:"application/vnd.any+json",body:words});
      await items.select({contentType:"application/vnd.words+json",body:words});
      await items.select({contentType:"application/json",body:tuple});
      await items.records({body:objects});
      await items.pair({body:Object.assign(ordered, fields)});
      await bulk({body:numbers});
      `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      "[1]",
      "[1]",
      "[]",
      "[1]",
      "[1]",
      '["x"]',
      '["x"]',
      '["x"]',
      "[1,2]",
      '[{"name":"x"}]',
      '[1,"x"]',
      "[1]",
    ]);
  });

  it("keeps array bounds and literal choices when an array method conflicts", async () => {
    const tuple = { type: "array", prefixItems: [number, text], items: false };

    const source = document({
      "/fixed": send("fixed", {
        [json]: { schema: { type: "array", minItems: 1, maxItems: 1 } },
      }),
      "/limited": send("limited", { [json]: { schema: { maxItems: 1 } } }),
      "/single": send("single", { [json]: { schema: { const: [1] } } }),
      "/choices": send("choices", {
        [json]: { schema: { enum: [[1], [2]] } },
      }),
      "/pair": send("pair", {
        "application/*": { schema: { ...tuple, minItems: 2, maxItems: 2 } },
      }),
      "/tuple": send("tuple", { "application/*": { schema: tuple } }),
      "/many": send("many", {
        "application/*": { schema: { ...list, minItems: 1 } },
      }),
      "/bounds": send("bounds", { "*/*": { schema: { maxItems: 1 } } }),
      "/alternative": send("alternative", {
        "application/*": {
          schema: {
            anyOf: [
              tuple,
              {
                type: "object",
                properties: { toString: true },
                required: ["toString"],
              },
            ],
          },
        },
      }),
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      declare const items:api.Client["items"];
      const empty: [] = [];
      const one: [1] = [1];
      const two: [2] = [2];
      const pair: [1, 2] = [1, 2];
      const fields = {toString:undefined};
      const first = Object.assign(one, fields);
      const second = Object.assign(two, fields);
      const both = Object.assign(pair, fields);
      items.fixed({body:first});
      items.limited({body:second});
      items.limited({body:"text"});
      items.single({body:first});
      items.choices({body:second});
      const contentType = "application/json";
      items.pair({contentType,body:[1,"x"]});
      items.tuple({contentType,body:[1,"x"]});
      items.tuple({contentType,body:[]});
      items.tuple({contentType,body:[1]});
      items.many({contentType,body:[1]});
      items.many({contentType,body:[1,2]});
      items.bounds({contentType,body:[1]});
      items.alternative({contentType,body:[1,"x"]});
      /*TS2345*/items.fixed({body:Object.assign(empty, fields)})/*end*/;
      /*TS2345*/items.fixed({body:both})/*end*/;
      /*TS2345*/items.limited({body:both})/*end*/;
      /*TS2345*/items.single({body:second})/*end*/;
      /*TS2345*/items.choices({body:both})/*end*/;
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("keeps the array element check when spreading a generic JSON alternative", async () => {
    const sent = await exercise(
      document({
        "/save": send("save", {
          "application/*": objectOrList({ value: true }),
        }),
      }),
      `
      const contentType = "application/json";
      const fields = {toString:undefined};
      const numbers = Object.assign([1], fields);
      const words = Object.assign(["x"], fields);
      function save<T extends {body:number[]} | {body:typeof numbers}>(input:T) {
        return items.save({contentType, ...input});
      }
      function invalid<T extends {body:number[]} | {body:typeof words}>(input:T) {
        items.save(/*TS2345*/{contentType, ...input}/*end*/);
      }
      type Json<T> = {contentType:typeof contentType, body:T};
      declare const stored: Json<number[]> | Json<typeof words>;
      if (false) {
        /*TS2345*/items.save(stored)/*end*/;
      }
      await save({body:numbers});
      `,
      mode
    );

    await expect(sent[0]?.text()).resolves.toBe("[1]");
  });

  it("forwards open objects across JSON, form and wildcard media", async () => {
    const fields = {
      schema: { type: "object", properties: { name: text } },
    };

    const sent = await exercise(
      document({
        "/edit": send("edit", { [json]: fields, [form]: fields }),
        "/patch": send("patch", { "*/*": fields }, false),
        "/raw": send("raw", { [json]: {}, [plain]: { schema: text } }),
      }),
      `
      type Patch = api.PatchInput<"application/json">;
      const contentType = "application/json";
      function edit<T extends api.EditInput>(input:T) {
        return items.edit(input);
      }
      function patch<T extends Patch>(input:T) {
        return items.patch(input);
      }
      function update<T extends Extract<Patch, {contentType:string}>["body"]>(body:T) {
        return items.patch({contentType, body});
      }
      function invalid<T extends {contentType:"application/json", body:Blob}>(input:T) {
        return items.edit(/*TS2345*/input/*end*/);
      }
      type Json<Body> = {contentType:"application/json", body:Body};
      declare const callback: Json<() => number>;
      declare const encoded: Json<URLSearchParams>;
      declare const branded: Json<symbol & {name:string}>;
      if (false) {
        items.edit(/*TS2345*/callback/*end*/);
        items.patch(/*TS2345*/encoded/*end*/);
        items.raw(/*TS2345*/branded/*end*/);
      }
      const stored: api.EditInput = {contentType, body:{name:"Joe"}};
      const handler: (input:api.EditInput) => Promise<api.EditResult> = items.edit;
      await edit(stored);
      await handler({contentType:"application/x-www-form-urlencoded", body:{name:"Sue"}});
      await patch({contentType, body:{name:"Tom"}});
      await update({});
      `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      '{"name":"Joe"}',
      "name=Sue",
      '{"name":"Tom"}',
      "{}",
    ]);
  });

  it("rejects transport objects that structurally match a declared body", async () => {
    const named = ref("RecordItem");

    const source = document({
      "/describe": send("describe", {
        [json]: {
          schema: { ...record, properties: { type: text }, required: ["type"] },
        },
      }),
      "/named": send("named", { [json]: { schema: named } }),
      "/patch": send("patch", {
        [json]: { schema: { type: "object", properties: { name: text } } },
      }),
      "/form": send("form", {
        [form]: { schema: { type: "object", properties: { name: text } } },
      }),
      "/save": send("save", {
        [json]: {
          schema: {
            type: "object",
            properties: { id: number },
            required: ["id"],
          },
        },
      }),
    });

    const sent = await exercise(
      source,
      `
      const file = new File(["hello"],"doc.txt");
      declare const possible: Blob | {type:string};
      declare const stored: api.NamedInput;
      function save<T extends {id:number}>(body:T) { return items.save({body}) }
      if(false) {
        items.describe({/*TS2322*/body/*end*/:new Blob()});
        items.describe({/*TS2322*/body/*end*/:possible});
        items.named({/*TS2322*/body/*end*/:file});
        items.patch({/*TS2322*/body/*end*/:new Blob()});
        items.form({/*TS2322*/body/*end*/:new Blob()});
        items.form({/*TS2322*/body/*end*/:()=>1});
        items.describe({body:{/*TS2322*/type/*end*/:7}});
        items.named({body:{name:"ok",/*TS2353*/extra/*end*/:false}});
        items.named(stored);
      }
      await items.describe({body:{type:"text/plain"}});
      await items.named({body:{name:"ok"}});
      await items.patch({body:{}});
      await items.form({body:{name:"ok"}});
      await save({id:1});
    `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      '{"type":"text/plain"}',
      '{"name":"ok"}',
      "{}",
      "name=ok",
      '{"id":1}',
    ]);
  });

  it("sends pre-encoded files through a binary media range", async () => {
    const file = { schema: { ...text, format: "binary", maxLength: 4 } };

    const source = document({
      "/upload": send("upload", { "*/*": file }),
      "/pick": send("pick", { "application/*": file, [json]: {} }),
    });

    const sent = await exercise(
      source,
      `
      const body = new Blob(['"é"'], {type:"application/json"});
      await items.upload({body});
      await items.pick({contentType:"application/problem+json",body});
      await items.pick({contentType:"application/x-www-form-urlencoded",body:new Blob(["v=1"])});

      async function reject(call: Promise<unknown>) {
        try {
          await call;
          throw new Error("Invalid body reached Fetch");
        } catch (error) {
          if (!(error instanceof TypeError)) throw error;
        }
      }
      await reject(items.pick({contentType:"application/json",/*TS2322*/body/*end*/:body}));
      ${
        mode === "zod"
          ? `await reject(items.upload({contentType:"application/json",body:new Blob(['"abc"'])}));`
          : ""
      }
    `,
      mode
    );

    const bytes = new TextEncoder().encode('"é"');
    await expect(
      Promise.all(
        sent.map(async (request) => [
          request.headers.get("content-type"),
          await request.bytes(),
        ])
      )
    ).resolves.toStrictEqual([
      [json, bytes],
      ["application/problem+json", bytes],
      [form, new TextEncoder().encode("v=1")],
    ]);
  });

  it("accepts raw wildcard and URL form inputs through a reference to an open schema", async () => {
    const media = { schema: ref("Free") };

    const source = doc({
      openapi: "3.2.1",
      components: { schemas: { Free: {} } },
      paths: {
        "/upload": send("upload", { "application/*": media }),
        "/form": send("form", { [form]: media }),
      },
    });

    const sent = await exercise(
      source,
      `
      const body = new Blob(["{}"], {type:"application/json"});
      await items.upload({body});
      await items.form({body:new URLSearchParams({q:"a b"})});
    `,
      mode
    );

    await expect(sent[0]?.text()).resolves.toBe("{}");
    await expect(sent[1]?.text()).resolves.toBe("q=a+b");
  });

  it("uses raw bodies only when the selected request has no validator", async () => {
    const limited = { schema: ref("Limited") };

    const source = doc({
      openapi: "3.2.1",
      components: { schemas: { Limited: { maxLength: 3 } } },
      paths: {
        "/upload": send("upload", { "application/*": limited, "*/*": {} }),
        "/parts": send("parts", { "*/*": limited }),
        "/form": send("form", { [form]: limited }),
        "/list": send("list", { [form]: { schema: list } }),
      },
    });

    const sent = await exercise(
      source,
      `
      const raw = new Blob(["{}"], {type:"application/json"});
      const encoded = new URLSearchParams({v:"a b"});
      const contentType = "multipart/form-data; boundary=b";
      type Parts = { contentType: typeof contentType; body: Blob };
      type Allowed = Parts extends api.PartsInput<typeof contentType> ? true : false;
      type Multipart = Assert<Equal<Allowed, ${mode !== "zod"}>>;
      if(false) {
        items.upload({contentType,body:raw});
        items.list({/*TS2322*/body/*end*/:[1,2]});
        ${
          mode === "zod"
            ? `
        items.upload({contentType:"application/json",/*TS2322*/body/*end*/:raw});
        items.upload({contentType:"application/x-www-form-urlencoded",/*TS2322*/body/*end*/:encoded});
        items.parts(/*TS2345*/{contentType,body:raw}/*end*/);
        items.form({/*TS2322*/body/*end*/:encoded});
        `
            : `
        items.upload({contentType:"application/json",body:raw});
        items.upload({contentType:"application/x-www-form-urlencoded",body:encoded});
        items.parts({contentType,body:raw});
        items.form({body:encoded});
        `
        }
      }
      await items.upload({contentType:"text/json",body:raw});
      await items.form({body:"v=1"});
    `,
      mode
    );

    await expect(sent[0]?.text()).resolves.toBe("{}");
    await expect(sent[1]?.text()).resolves.toBe("v=1");
  });

  it("sends OpenAPI 3.0 files with string and binary on separate allOf layers", async () => {
    const format = { format: "binary" };
    const schema = ref("Form");
    const binary = { ...text, ...format };
    const fileForm = requiredField("file", binary);
    const choices = { oneOf: [fileForm, requiredField("file", text)] };
    const choice = { oneOf: [ref("Alias"), text] };

    const dictionaries = {
      oneOf: [
        { type: "object", additionalProperties: binary },
        { type: "object", additionalProperties: text },
      ],
    };

    const source = doc({
      openapi: "3.0.4",
      components: {
        schemas: {
          Text: text,
          Data: { allOf: [format, ref("Text")] },
          Alias: ref("Data"),
          Choices: { type: "array", items: choice },
          Form: ref("Upload"),
          Upload: requiredObject({
            file: { allOf: [text, format] },
            files: { type: "array", items: ref("Data") },
            caption: ref("Text"),
          }),
        },
      },
      paths: {
        "/upload": send("upload", { "multipart/form-data": { schema } }),
        "/json": send("json", { [json]: { schema } }),
        "/pick": send("pick", {
          "multipart/form-data": { schema: requiredField("file", choice) },
        }),
        "/wrapped": send("wrapped", {
          "multipart/form-data": {
            schema: requiredField("file", {
              ...text,
              pattern: "^p",
              anyOf: [ref("Alias"), text],
            }),
          },
        }),
        "/conjunct": send("conjunct", {
          "multipart/form-data": {
            schema: requiredField("file", {
              allOf: [ref("Text"), { oneOf: [binary, ref("Text")] }],
            }),
          },
        }),
        "/encoded": send("encoded", {
          "multipart/form-data": {
            schema: requiredObject({
              files: ref("Choices"),
              attachments: ref("Choices"),
              raw: choice,
            }),
            encoding: {
              files: { contentType: plain },
              attachments: {
                contentType: "image/png, application/octet-stream",
              },
              raw: { contentType: "application/octet-stream" },
            },
          },
        }),
        "/choose": send("choose", {
          "multipart/form-data": { schema: choices },
        }),
        "/encodedChoice": send("encodedChoice", {
          "multipart/form-data": {
            schema: choices,
            encoding: { file: { contentType: "application/octet-stream" } },
          },
        }),
        "/dictionary": send("dictionary", {
          "multipart/form-data": { schema: dictionaries },
        }),
        "/formats": send("formats", {
          "multipart/form-data": {
            schema: requiredField("file", {
              anyOf: [binary, { ...text, format: "file" }],
            }),
          },
        }),
        "/required": send("required", {
          "multipart/form-data": { schema: { allOf: [fileForm, choices] } },
        }),
      },
    });

    const sent = await exercise(
      source,
      `
      type Upload = api.UploadInput["body"];
      type File = Assert<Equal<Upload["file"], Blob>>;
      type Files = Assert<Equal<Upload["files"][number], Blob>>;
      type Json = Assert<Equal<api.Data, string>>;
      const file = new Blob([Uint8Array.of(255, 0)]);
      await items.upload({body:{file, files:[file, file], caption:"ok"}});
      await items.json({body:{file:"text", files:["text"], caption:"ok"}});
      const image = new Blob(["x"], {type:"image/png"});
      const body: api.EncodedInput["body"] = {files:["plain",file], attachments:[image], raw:file};
      await items.encoded({body});
      await items.encodedChoice({body:{file}});
      await items.pick({body:{file}});
      await items.pick({body:{file:"plain"}});
      await items.wrapped({body:{file}});
      await items.wrapped({body:{file:"plain"}});
      await items.conjunct({body:{file}});
      await items.conjunct({body:{file:"plain"}});
      await items.choose({body:{file}});
      await items.choose({body:{file:"plain"}});
      await items.dictionary({body:{file}});
      await items.dictionary({body:{file:"plain"}});
      await items.required({body:{file}});
      await items.formats({body:{file}});
      for (const submit of [
        ...(${mode === "zod"} ? [() => items.wrapped({body:{file:"xyz"}})] : []),
        () => items.encoded({body:{...body, /*TS2322*/raw/*end*/:"plain"}}),
        () => items.encoded({body:{...body, attachments:[/*TS2322*/"plain"/*end*/]}}),
        () => items.encoded({body:{...body, attachments:[file]}}),
        () => items.encoded({body:{...body, files:[image]}}),
        () => items.encodedChoice({body:{/*TS2322*/file/*end*/:"plain"}}),
        () => items.required({body:{/*TS2322*/file/*end*/:"plain"}}),
        () => items.formats({body:{/*TS2322*/file/*end*/:"plain"}}),
      ]) {
        try {
          await submit();
          throw new Error("Sent an invalid multipart value");
        } catch (error) {
          if (!(error instanceof TypeError)) throw error;
        }
      }
    `,
      mode
    );

    const bytes = Uint8Array.of(255, 0);
    const [upload, data, encoded, ...requests] = sent;
    assert.isDefined(upload);
    const fields = await formParts(upload);
    expect(fields.map((part) => [part.name, part.bytes])).toStrictEqual([
      ["file", bytes],
      ["files", bytes],
      ["files", bytes],
      ["caption", new TextEncoder().encode("ok")],
    ]);
    await expect(data?.json()).resolves.toStrictEqual({
      file: "text",
      files: ["text"],
      caption: "ok",
    });

    assert.isDefined(encoded);
    const parts = await formParts(encoded);
    expect(
      parts.map((part) => [part.name, part.headers["content-type"], part.bytes])
    ).toStrictEqual([
      ["files", undefined, new TextEncoder().encode("plain")],
      ["files", plain, bytes],
      ["attachments", "image/png", new TextEncoder().encode("x")],
      ["raw", "application/octet-stream", bytes],
    ]);

    const values = await Promise.all(
      requests.map(async (request) => {
        const formData = await request.formData();
        const value = formData.get("file");

        return [
          new URL(request.url).pathname,
          value instanceof Blob ? await value.bytes() : value,
        ];
      })
    );

    expect(values).toStrictEqual([
      ["/encodedChoice", bytes],
      ["/pick", bytes],
      ["/pick", "plain"],
      ["/wrapped", bytes],
      ["/wrapped", "plain"],
      ["/conjunct", bytes],
      ["/conjunct", "plain"],
      ["/choose", bytes],
      ["/choose", "plain"],
      ["/dictionary", bytes],
      ["/dictionary", "plain"],
      ["/required", bytes],
      ["/formats", bytes],
    ]);
  });

  it("encodes fields declared by successful multipart branches", async () => {
    const multipart = "multipart/form-data";

    const variants = {
      type: "object",
      oneOf: [
        {
          required: ["kind", "x"],
          properties: { kind: { const: "many" }, x: list },
        },
        {
          required: ["kind", "x"],
          properties: { kind: { const: "one" }, x: ref("RecordItem") },
        },
      ],
    };

    const counts = {
      type: "object",
      anyOf: [
        { required: ["count"], properties: { count: number, note: text } },
        { required: ["name"], properties: { name: text } },
        { required: ["name"], properties: { name: {} } },
        { required: ["name"], properties: { name: { maxLength: 1 }, x: list } },
      ],
    };

    const guarded = {
      type: "object",
      properties: { kind: text },
      if: { properties: { kind: { const: "other" } } },
      else: { properties: { x: list } },
    };

    const source = document({
      "/counts": send("counts", { [multipart]: { schema: counts } }),
      "/variants": send("variants", { [multipart]: { schema: variants } }),
      "/nested": send("nested", {
        "multipart/mixed": {
          schema: { type: "array", items: guarded },
          itemEncoding: { contentType: multipart },
        },
      }),
    });

    const sent = await exercise(
      source,
      `
        await items.counts({body:{count:42}});
        await items.counts({body:{count:1,name:"ok",note:undefined}});
        await items.variants({body:{kind:"one",x:{name:"ok"}}});
        await items.variants({body:{kind:"many",x:[1,2]}});
        await items.nested({body:[{kind:"many",x:[3,4]},{kind:"other",x:"plain"}]});
        for (const submit of [
          () => items.nested({body:[{kind:"other",x:[5]}]}),
          () => items.counts({body:{name:new Blob(["long"]),x:[6]}}),
        ]) {
          try {
            await submit();
            throw new Error("Sent an inactive multipart field");
          } catch (error) {
            if (!(error instanceof TypeError) || error.message !== "No multipart representation for x") throw error;
          }
        }
      `,
      mode
    );

    expect(sent).toHaveLength(5);

    const fields = [];

    for (const request of sent.slice(0, 4)) {
      const entries = await formParts(request);
      fields.push(
        entries.map(({ name, headers, text: value }) => [
          name,
          headers["content-type"],
          value,
        ])
      );
    }

    expect(fields).toStrictEqual([
      [["count", undefined, "42"]],
      [
        ["count", undefined, "1"],
        ["name", undefined, "ok"],
      ],
      [
        ["kind", undefined, "one"],
        ["x", json, '{"name":"ok"}'],
      ],
      [
        ["kind", undefined, "many"],
        ["x", undefined, "1"],
        ["x", undefined, "2"],
      ],
    ]);

    const nested = await sent[4]?.text();
    assert.isDefined(nested);

    const pattern =
      /name="x"\r\nContent-Type: text\/plain\r\n\r\n(?<value>[^\r]+)/gu;

    expect(
      [...nested.matchAll(pattern)].map((match) => match.groups?.["value"])
    ).toStrictEqual(["3", "4", "plain"]);
  });

  it.each([
    ["3.1.2", ["single=1,2"], ["many=3,4"]],
    ["3.2.1", ["single=1", "single=2"], ["many=3,4", "many=5"]],
  ] as const)(
    "applies multipart styles independently of inactive declarations in %s",
    async (openapi, single, many) => {
      const rows = openapi === "3.2.1";

      const schema = {
        type: "object",
        properties: { tag: text },
        if: { properties: { tag: { const: "open\n" } } },
        else: {
          properties: {
            single: number,
            many: rows ? { ...list, items: list } : list,
          },
        },
      };

      const packed = { style: "form", explode: false };
      const encoding = { single: packed, many: packed };

      const source = doc({
        openapi,
        paths: {
          "/submit": send("submit", {
            "multipart/form-data": { schema, encoding },
          }),
        },
      });

      const sent = await exercise(
        source,
        `
          const many = ${rows ? "[[3,4],[5]]" : "[3,4]"};
          await items.submit({body:{single:[1,2],many}});
          await items.submit({body:{tag:"typed",single:1,many}});
          await items.submit({body:{tag:"open\\n",single:1,many}});
        `,
        mode
      );

      const fields = await Promise.all(sent.map(formParts));

      expect(
        fields.map((parts) => parts.map((part) => `${part.name}=${part.text}`))
      ).toStrictEqual([
        [...single, ...many],
        ["tag=typed", "single=1", ...many],
        ["tag=open\r\n", "single=1", ...many],
      ]);
    }
  );

  it("serialises each unrestricted multipart JSON item once", async () => {
    const schema = {
      type: "object",
      if: { properties: { info: { type: "array" } } },
      else: { properties: { info: { type: "object" } } },
    };

    const encoding = { info: { contentType: json } };

    const source = document({
      "/submit": send("submit", {
        "multipart/form-data": { schema, encoding },
      }),
    });

    const [request] = await exercise(
      source,
      `
        let id = 0;
        const row = { toJSON() { return { id: ++id }; } };
        await items.submit({body:{info:[row,row]}});
      `,
      mode
    );

    assert.isDefined(request);
    const fields = await formParts(request);
    expect(fields.map((part) => [part.name, part.text])).toStrictEqual([
      ["info", '{"id":1}'],
      ["info", '{"id":2}'],
    ]);
  });

  it("reads multipart JSON getters in serialization order", async () => {
    const schema = {
      type: "object",
      properties: { kind: text, info: { type: "object" } },
      if: { properties: { kind: { const: "one" } } },
      else: { properties: { x: list } },
    };

    const source = document({
      "/submit": send("submit", { "multipart/form-data": { schema } }),
    });

    const sent = await exercise(
      source,
      `
        const custom = {
          nested: { get ignored() { throw new Error("Read a hidden property"); } },
          toJSON() { return { a: "ok" }; },
        };
        const info = { id: 1, get note() { this.id = 2; return "ok"; } };
        await items.submit({body:{kind:"one",info:custom}});
        await items.submit({body:{kind:"one",info}});
      `,
      mode
    );

    const fields = await Promise.all(sent.map(formParts));
    expect(fields.map((parts) => parts.map((part) => part.text))).toStrictEqual(
      [
        ["one", '{"a":"ok"}'],
        ["one", '{"id":1,"note":"ok"}'],
      ]
    );
  });

  it("omits undefined JSON fields when selecting multipart branches", async () => {
    const info = {
      type: "object",
      required: ["id"],
      properties: { id: number, note: text },
    };

    const schema = {
      type: "object",
      properties: { meta: { type: "object" }, info: { type: "object" } },
      if: { not: { properties: { info } } },
      else: { properties: { x: list } },
    };

    const source = document({
      "/submit": send("submit", {
        "multipart/form-data": {
          schema,
          encoding: { info: { contentType: json } },
        },
      }),
    });

    const sent = await exercise(
      source,
      `
        let id = 1, reads = 0;
        const meta = { toJSON() { return { id: id++ }; } };
        const info = { get id() { reads++; return id; }, note: undefined };
        await items.submit({body:{meta,info,x:[1,2]}});
        if (${mode === "default"} && reads !== 1) throw new Error("Read id twice");
        const projected = { id: 3, get note() { return undefined; }, toJSON() { return { id: this.id + 1 }; } };
        await items.submit({body:{info:projected,x:[3]}});
      `,
      mode
    );

    const [request, projected] = sent;
    assert.isDefined(request);
    assert.isDefined(projected);
    const fields = await formParts(request);
    expect(fields.map((part) => [part.name, part.text])).toStrictEqual([
      ["meta", '{"id":1}'],
      ["info", '{"id":2}'],
      ["x", "1"],
      ["x", "2"],
    ]);
    const custom = await formParts(projected);
    expect(custom.map((part) => [part.name, part.text])).toStrictEqual([
      ["info", '{"id":4}'],
      ["x", "3"],
    ]);
  });

  it("keeps exact int64 values when rechecking multipart JSON branches", async () => {
    const int64 = { type: "integer", format: "int64" };

    const info = {
      type: "object",
      required: ["id", "count"],
      properties: { id: int64, count: { ...int64, multipleOf: 3 } },
    };

    const schema = {
      type: "object",
      oneOf: [
        { required: ["info"], properties: { info } },
        { required: ["name"], properties: { name: text } },
      ],
    };

    const source = document({
      "/submit": send("submit", { "multipart/form-data": { schema } }),
    });

    const sent = await exercise(
      source,
      `await items.submit({body:{info:{id:9223372036854775807n,count:9007199254740993n}}});`,
      mode
    );

    const [request] = sent;
    assert.isDefined(request);
    const fields = await formParts(request);
    expect(fields.map((part) => [part.name, part.text])).toStrictEqual([
      ["info", '{"id":9223372036854775807,"count":9007199254740993}'],
    ]);
  });

  it("distinguishes raw, URL-encoded and styled multipart fields", async () => {
    const multipart = "multipart/form-data";

    const schema = {
      type: "object",
      required: ["field"],
      properties: {
        field: { type: "object", properties: { x: { anyOf: [text, record] } } },
      },
    };

    const packed = {
      schema,
      encoding: { field: { style: "form", explode: false } },
    };

    const source = document({
      "/raw": send("raw", { "*/*": {} }),
      "/upload": send("upload", { [multipart]: packed }),
      "/form": send("form", { [form]: packed }),
      "/encoded": send("encoded", {
        [form]: {
          schema: { ...schema, properties: { field: {} } },
          encoding: { field: { contentType: json } },
        },
      }),
    });

    const sent = await exercise(
      source,
      `
      const mime = "multipart/form-data";
      const url = "application/x-www-form-urlencoded";
      const field = {x:{name:"ok"}};
      if (false) {
        items.raw({contentType:"application/json;charset=ascii",body:new Blob()});
        items.raw({contentType:mime,/*TS2322*/body/*end*/:"bad"});
        items.raw({contentType:url,/*TS2322*/body/*end*/:null});
        items.raw({contentType:url,/*TS2322*/body/*end*/:[1]});
        items.upload({body:{/*TS2322*/field/*end*/:field}});
        items.encoded({body:{/*TS2322*/field/*end*/:[]}});
      }
      await items.raw({contentType:mime,body:new Blob(["raw"])});
      await items.raw({contentType:url,body:{key:["a","b"]}});
      await items.upload({body:{field:{x:"ok"}}});
      await items.form({body:{field}});
      await items.encoded({body:{field:[null]}});
    `,
      mode
    );

    await expect(sent[0]?.text()).resolves.toBe("raw");
    await expect(sent[1]?.text()).resolves.toBe("key=a&key=b");
    const parts = await sent[2]?.formData();

    expect(parts?.get("field")).toBe("x,ok");
    await expect(sent[3]?.text()).resolves.toBe(
      "field=x,%7B%22name%22%3A%22ok%22%7D"
    );
    await expect(sent[4]?.text()).resolves.toBe("field=null");
  });

  it.each(["3.1.2", "3.2.1"])(
    "checks explicit text fields and repeated items in %s",
    async (openapi) => {
      const value = { anyOf: [text, record] };

      const schema = {
        type: "object",
        required: ["field", "rows"],
        properties: {
          field: value,
          rows: { type: "array", items: value },
          note: nullable,
        },
      };

      const encoded = { contentType: plain };

      const media = {
        schema,
        encoding: { field: encoded, rows: encoded, note: encoded },
      };

      const source = doc({
        openapi,
        paths: {
          "/submit": send("submit", { [form]: media }),
          "/json": send("json", {
            [form]: { schema, encoding: { field: { contentType: json } } },
          }),
        },
      });

      const sent = await exercise(
        source,
        `
      const entry = {name:"x"};
      if (false) {
        items.submit({body:{/*TS2322*/field/*end*/:entry,rows:["ok"]}});
        items.submit({body:{field:"ok",rows:[/*TS2322*/entry/*end*/]}});
        items.submit({body:{field:"ok",/*TS2322*/rows/*end*/:[]}});
      }
      await items.submit({body:{field:"ok",rows:["a","b"],note:null}});
      await items.json({body:{field:entry,rows:["a"]}});
    `,
        mode
      );

      await expect(sent[0]?.text()).resolves.toBe("field=ok&rows=a&rows=b");
      await expect(sent[1]?.text()).resolves.toBe(
        "field=%7B%22name%22%3A%22x%22%7D&rows=a"
      );
    }
  );

  it("requires one same-name pair from each exploded row and checks supplied form keys", async () => {
    const open = { type: "object", properties: { known: text } };

    const schema = {
      type: "object",
      required: ["filter"],
      properties: {
        filter: open,
        optional: open,
        allowed: { type: "array", items: open },
        closed: { type: "array", items: closedObject(open.properties) },
        field: { anyOf: [record, text] },
        records: { type: "array", items: record },
        rows: { type: "array", items: { type: "array", items: text } },
        named: { type: "array", items: { type: "object" } },
      },
    };

    const expanded = { style: "form", explode: true };

    const encoding = {
      filter: { style: "deepObject" },
      optional: { style: "deepObject" },
      allowed: expanded,
      closed: expanded,
      field: { contentType: plain },
      records: expanded,
      rows: { style: "form" },
      named: expanded,
    };

    const content = { [form]: { schema, encoding } };

    const source = document({
      "/whole": read("whole", { in: "querystring", content }),
      "/submit": send("submit", content),
      "/primary": send("primary", {
        [form]: {
          schema: {
            ...schema,
            properties: { filter: { ...open, required: ["known"] } },
          },
          encoding: { filter: encoding.filter },
        },
      }),
      "/compact": send("compact", {
        [form]: {
          schema,
          encoding: { records: { ...expanded, explode: false } },
        },
      }),
    });

    const sent = await exercise(
      source,
      `
      const filter = {other:"ok"};
      const record = {name:"x"};
      const extra = {named:"a", other:"b"};
      const nested = {known:"x", other:{a:1}};
      const closed = [{closed:"x"}];
      type Rows = NonNullable<api.SubmitInput["body"]["records"]>;
      type Wrong = Assert<Equal<{name:string; records:string} extends Rows[number] ? true : false,false>>;
      if (false) {
        items.whole({query:{filter,optional:{}}});
        items.whole({query:{filter,optional:filter}});
        items.whole({query:{filter,/*TS2322*/optional/*end*/:nested}});
        items.whole({query:{/*TS2322*/filter/*end*/:{}}});
        items.whole({query:{/*TS2322*/filter/*end*/:nested}});
        items.submit({body:{/*TS2322*/filter/*end*/:{other:undefined}}});
        items.whole({query:{filter,/*TS2322*/field/*end*/:record}});
        items.submit({body:{filter,records:[/*TS2322*/record/*end*/]}});
        items.whole({query:{filter,rows:[[/*TS2322*/"a"/*end*/,/*TS2322*/"b"/*end*/]]}});
        items.submit({body:{filter,named:[/*TS2322*/extra/*end*/]}});
        items.submit({body:{filter,closed:[/*TS2322*/{closed:"x"}/*end*/]}});
        items.submit({body:{filter,/*TS2322*/closed/*end*/}});
      }
      await items.whole({query:{filter,field:"hi"}});
      await items.submit({body:{filter,rows:[["a"]],named:[{named:"v"}]}});
      await items.submit({body:{filter:{known:"x"},records:[]}});
      await items.compact({body:{filter,records:[record]}});
      const allowed = [{allowed:"x"}];
      await items.submit({body:{filter,allowed}});
      for (const other of [undefined, "more"]) {
        const primary = {known:"x", other};
        if (false) {
          items.submit({body:{/*TS2322*/filter/*end*/:{other}}});
        }
        await items.primary({body:{filter:primary}});
        await items.submit({body:{filter:primary}});
      }
    `,
      mode
    );

    expect(new URL(sent[0]?.url ?? "").search).toBe(
      "?filter%5Bother%5D=ok&field=hi"
    );
    await expect(sent[1]?.text()).resolves.toBe(
      "filter%5Bother%5D=ok&rows=a&named=v"
    );
    await expect(sent[2]?.text()).resolves.toBe("filter%5Bknown%5D=x");
    await expect(sent[3]?.text()).resolves.toBe(
      "filter=%7B%22other%22%3A%22ok%22%7D&records=name,x"
    );
    const base = "filter%5Bknown%5D=x";
    const more = `${base}&filter%5Bother%5D=more`;
    await expect(
      Promise.all(sent.slice(4).map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      "filter%5Bother%5D=ok&allowed=x",
      base,
      base,
      more,
      more,
    ]);
  });

  it("checks each supplied property of compact form rows", async () => {
    const compact = { style: "form", explode: false };

    const media = {
      schema: {
        type: "object",
        required: ["rows"],
        properties: {
          rows: { type: "array", items: {} },
          records: { type: "array", items: record },
          fields: {
            type: "array",
            items: { type: "object", additionalProperties: {} },
          },
        },
      },
      encoding: { rows: compact, records: compact, fields: compact },
    };

    const source = document({
      "/submit": send("submit", { [form]: media }),
      "/mixed": send("mixed", { [form]: media, [json]: {} }),
    });

    const sent = await exercise(
      source,
      `
      interface User { name: string }
      const user: User = {name:"Sue"};
      const omitted = {name:"Joe",extra:undefined};
      const file = {name:"Joe",extra:new Blob()};
      const missing = {name:"Joe",extra:null};
      const nested = {name:"Joe",extra:{id:1}};
      const contentType = "${form}";
      const rows: [string] = ["ok"];
      const body = {rows,records:[nested]};
      const forward = <T extends User>(row:T) => items.submit({body:{rows:[row],records:[row]}});
      if (false) {
        const invalid = <T extends typeof file>(row:T) =>
          items.mixed(/*TS2345*/{contentType,body:{rows:[row]}}/*end*/);
        items.submit({body:{rows:[/*TS2322*/{extra:undefined}/*end*/]}});
        items.submit({body:{rows,/*TS2322*/records/*end*/:[user,file]}});
        items.submit({body:{rows,records:[/*TS2322*/missing/*end*/]}});
        items.mixed(/*TS2345*/{contentType,body}/*end*/);
      }
      await items.submit({body:{rows:[user],fields:[omitted]}});
      await items.mixed({contentType,body:{rows:[omitted],fields:[user]}});
      await forward(user);
      await items.mixed({contentType:"${json}",body});
    `,
      mode
    );

    await expect(
      Promise.all(sent.map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      "rows=name,Sue&fields=name,Joe",
      "rows=name,Joe&fields=name,Sue",
      "rows=name,Sue&records=name,Sue",
      '{"rows":["ok"],"records":[{"name":"Joe","extra":{"id":1}}]}',
    ]);
  });

  it("allows shorter tuple parameters without allowing holes", async () => {
    const bounds = { type: "array", minItems: 1, maxItems: 3 };

    const source = document({
      "/numbers": read("numbers", { schema: { ...bounds, items: number } }),
      "/prefix": read("prefix", {
        schema: {
          type: "array",
          prefixItems: [number, number, number],
          items: number,
        },
      }),
      "/values": read("values", {
        required: false,
        schema: { ...bounds, items: {} },
      }),
    });

    const sent = await exercise(
      source,
      `
      if (false) {
        const input: api.NumbersInput = {query:{/*TS2375*/q/*end*/:[1,,2]}};
        items.numbers({query:{/*TS2375*/q/*end*/:[1,,]}});
        items.prefix({query:{/*TS2375*/q/*end*/:[1,,3]}});
        const values: api.ValuesInput = {query:{/*TS2375*/q/*end*/:[1,,2]}};
        items.values({query:{/*TS2322*/q/*end*/:[{photo:new Blob(),toJSON:()=>1},,2]}});
      }
      const short: api.NumbersInput = {query:{q:[1]}};
      await items.numbers(short);
      await items.numbers({query:{q:[1,2,3]}});
      await items.prefix({query:{q:[1,2,3,4]}});
      await items.values({query:{q:[{photo:new Blob(),toJSON:()=>1},2]}});
    `,
      mode
    );

    expect(sent.map((request) => new URL(request.url).search)).toStrictEqual([
      "?q=1",
      "?q=1&q=2&q=3",
      "?q=1&q=2&q=3&q=4",
      "?q=1&q=2",
    ]);
  });

  it("checks the JSON representation of parameter members with generic properties", async () => {
    const values = { type: "array", items: {} };
    const projected = '{name:"Sue",photo:new Blob(),toJSON:()=>({name:"ok"})}';

    const source = document({
      "/array": read("array", { schema: values }),
      "/header": read("header", { in: "header", schema: values }),
      "/optional": read("optional", { schema: values, required: false }),
      "/dictionary": read("dictionary", {
        schema: { type: "object", additionalProperties: {} },
      }),
    });

    const sent = await exercise(
      source,
      `
      const project = async <T extends string>(name:T) => {
        await items.array({query:{q:[{name,photo:new Blob(),toJSON:()=>({name:"ok"})}]}});
        await items.dictionary({query:{q:{
          k:{name,photo:new Blob(),toJSON:()=>({name:"ok"})},
          other:{v:null}
        }}});
        await items.header({headers:{q:[{photo:new Blob(),toJSON:()=>({user:{name:"ok"}})}]}});
      };
      if (false) {
        const array: api.ArrayInput = {query:{q:[/*TS2322*/{photo:new Blob()}/*end*/]}};
        const dictionary: api.DictionaryInput = {query:{q:{/*TS2322*/k/*end*/:{photo:new Blob()}}}};
        const binary = <T extends {name:string;photo:Blob}>(owner:T) =>
          items.array(/*TS2345*/{query:{q:[owner]}}/*end*/);
        items.array(/*TS2345*/{query:{q:[{toJSON:()=>({photo:new Blob()})}]}}/*end*/);
        items.dictionary({query:{/*TS2322*/q/*end*/:{k:{name:"x",extra:()=>1}}}});
        items.optional(/*TS2345*/{query:{q:[${projected},{photo:new Blob()}]}}/*end*/);
        items.optional(/*TS2345*/{query:{q:[{photo:new Blob()},${projected}]}}/*end*/);
        items.optional({query:{q:[/*TS2322*/undefined/*end*/]}});
        items.optional({query:{/*TS2322*/q/*end*/:[,]}});
      }
      await project("original");
      await items.optional({query:{q:[${projected},{v:null}]}});
      await items.optional({query:{q:[{v:null},${projected}]}});
    `,
      mode
    );

    expect(sent.map((request) => new URL(request.url).search)).toStrictEqual([
      "?q=%7B%22name%22%3A%22ok%22%7D",
      "?k=%7B%22name%22%3A%22ok%22%7D&other=%7B%22v%22%3Anull%7D",
      "",
      "?q=%7B%22name%22%3A%22ok%22%7D&q=%7B%22v%22%3Anull%7D",
      "?q=%7B%22v%22%3Anull%7D&q=%7B%22name%22%3A%22ok%22%7D",
    ]);
    expect(sent[2]?.headers.get("q")).toBe('{"user":{"name":"ok"}}');
  });

  it("excludes null only at the expansion boundary of unconstrained members", async () => {
    const values = { type: "array", items: {} };
    const dictionary = { type: "object", additionalProperties: {} };
    const fields = { schema: { type: "object", properties: { dictionary } } };

    const source = document({
      "/required": read("required", { schema: values }),
      "/optional": read("optional", { schema: values, required: false }),
      "/dictionary": read("dictionary", { schema: dictionary }),
      "/mixed": send("mixed", { [json]: fields, [form]: fields }),
      "/ranged": send("ranged", {
        [json]: fields,
        [form]: fields,
        "application/*": {},
      }),
      "/form": send("form", {
        [form]: {
          schema: { type: "object", properties: { values, field: {} } },
        },
      }),
      "/encoded": send("encoded", {
        [form]: {
          schema: {
            type: "object",
            properties: { field: {} },
            required: ["field"],
          },
          encoding: { field: { contentType: json } },
        },
      }),
      "/json": read("json", { content: { [json]: { schema: values } } }),
    });

    const sent = await exercise(
      source,
      `
      interface User { name: string }
      const user: User = {name:"sue"};
      const stored = {name:"sue",extra:new Blob()};
      const projected = {...stored,toJSON:()=>user};
      const forward = <T extends User>(value:T) => items.required({query:{q:[value]}});
      const submit = <T extends User>(owner:T) => items.mixed({
        contentType:"${form}",body:{dictionary:{owner}}
      });
      const omitted = {toJSON:()=>undefined};
      declare const choice: boolean;
      if (false) {
        const data = {contentType:"${json}",body:{dictionary:{owner:user}}} as const;
        const bad = {contentType:"${form}",body:{dictionary:{owner:stored}}} as const;
        const mixed = <T extends User>(owner:T) => {
          const input = {contentType:"${form}",body:{dictionary:{owner}}} as const;
          items.mixed(choice ? data : input);
          items.mixed(choice ? input : data);
        };
        const named = <T extends string>(name:T) => items.mixed({
          contentType:"${form}",body:{dictionary:{owner:{name}}}
        });
        const binary = <T extends User & {photo:Blob}>(owner:T) => {
          const input = {contentType:"${form}",body:{dictionary:{owner}}} as const;
          items.mixed(/*TS2345*/choice ? data : input/*end*/);
          items.ranged(/*TS2345*/choice ? input : data/*end*/);
        };
        const empty = {contentType:"${json}",body:{}} as const;
        items.ranged(/*TS2345*/choice ? empty : bad/*end*/);
        items.ranged(/*TS2345*/choice ? bad : empty/*end*/);
        items.mixed(/*TS2345*/bad/*end*/);
        items.mixed(/*TS2345*/choice ? data : bad/*end*/);
        items.mixed(/*TS2345*/choice ? bad : data/*end*/);
        items.required(/*TS2345*/{query:{q:[stored]}}/*end*/);
        items.dictionary(/*TS2345*/{query:{q:{k:stored}}}/*end*/);
        items.form(/*TS2345*/{body:{values:[stored]}}/*end*/);
        items.encoded(/*TS2345*/{body:{field:[stored]}}/*end*/);
        items.optional(/*TS2345*/{query:{q:[stored]}}/*end*/);
        items.required({query:{q:[/*TS2322*/null/*end*/]}});
        items.required({query:{q:[/*TS2322*/new Blob()/*end*/]}});
        items.required({query:{q:[/*TS2322*/() => true/*end*/]}});
        items.required({query:{q:[/*TS2322*/omitted/*end*/]}});
        items.optional({query:{q:[/*TS2322*/null/*end*/]}});
        items.dictionary({query:{/*TS2322*/q/*end*/:{v:null}}});
        items.form({body:{values:[/*TS2322*/null/*end*/]}});
        items.form({body:{/*TS2322*/field/*end*/:[null]}});
        items.form({body:{field:{key:null}}});
      }
      await items.required({query:{q:[{v:null},"ok"]}});
      await items.optional({query:{q:[]}});
      await items.dictionary({query:{q:{v:1}}});
      await items.form({body:{values:[1,"ok"]}});
      await items.json({query:{q:[null]}});
      await items.required({query:{q:[user]}});
      await items.dictionary({query:{q:{k:user}}});
      await items.form({body:{values:[user],field:[user]}});
      await items.encoded({body:{field:[user]}});
      await items.required({query:{q:[{toJSON:()=>user}]}});
      await forward(user);
      await items.encoded({body:{field:[projected]}});
      await submit(projected);
    `,
      mode
    );

    const encoded = "%7B%22name%22%3A%22sue%22%7D";
    expect(sent.map((request) => new URL(request.url).search)).toStrictEqual([
      "?q=%7B%22v%22%3Anull%7D&q=ok",
      "",
      "?v=1",
      "",
      "?q=%5Bnull%5D",
      `?q=${encoded}`,
      `?k=${encoded}`,
      "",
      "",
      `?q=${encoded}`,
      `?q=${encoded}`,
      "",
      "",
    ]);
    await expect(sent[3]?.text()).resolves.toBe("values=1&values=ok");
    await expect(sent[7]?.text()).resolves.toBe(
      `values=${encoded}&field=${encoded}`
    );
    await expect(sent[8]?.text()).resolves.toBe(`field=${encoded}`);
    await expect(
      Promise.all(sent.slice(11).map(async (request) => await request.text()))
    ).resolves.toStrictEqual([
      `field=${encoded}`,
      `dictionary=%7B%22owner%22%3A${encoded}%7D`,
    ]);
  });

  it("checks stored JSON keys against the selected media type", async () => {
    const id = {
      schema: { ...closedObject({ id: number }), required: ["id"] },
    };

    const open = { schema: { type: "object" } };

    const source = document({
      "/pick": send("pick", { [json]: id, "application/other+json": open }),
      "/optional": {
        post: {
          ...send("optional", { [json]: id, [plain]: { schema: text } }, false)
            .post,
          parameters: [{ in: "query", name: "filter", schema: true }],
        },
      },
      "/fallback": send("fallback", { [json]: id, "*/*": open }),
      "/choose": send("choose", {
        [json]: id,
        "application/*": { schema: closedObject({ age: number }) },
      }),
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, mode),
      `
      declare const items: api.Client["items"], input: api.PickInput;
      type Json<T> = {contentType:"application/json",body:T};
      type Other = {contentType:"application/other+json",body:{age:number}};
      declare const choice: Json<{id:number}> | Other;
      declare const extra: typeof choice | Json<{id:number,age:number}>;
      declare const dictionary: api.PickInput | Json<{id:number,age:number}>;
      declare const indexed: Json<{id:number,age:number}> |
        {contentType:"application/other+json",body:{[key:string]:number}};
      declare const form: api.FallbackInput<"application/json"|"application/x-www-form-urlencoded">;
      const handler: (input:api.PickInput) => unknown = items.pick;
      function forward<T extends api.PickInput>(input:T) { return items.pick(input) }
      items.pick(input);
      items.pick(choice);
      const query = {filter:[{file:new Blob(),toJSON:()=>({id:1})}]};
      items.optional({query});
      items.optional({query,contentType:"application/json",body:{id:1}});
      items.optional({query,contentType:"text/plain",body:"ok"});
      items.optional(/*TS2345*/{query:{filter:[{file:new Blob()}]}}/*end*/);
      items.optional(/*TS2345*/{query,contentType:"text/plain",body:{id:1}}/*end*/);
      items.fallback(choice);
      items.fallback(form);
      items.choose(choice);
      items.pick(/*TS2345*/extra/*end*/);
      items.pick(/*TS2345*/dictionary/*end*/);
      items.fallback(/*TS2345*/dictionary/*end*/);
      items.pick(/*TS2345*/indexed/*end*/);
      items.fallback(/*TS2345*/extra/*end*/);
      items.choose(/*TS2345*/extra/*end*/);
    `
    );

    expect(issues).toStrictEqual([]);
  });
});

describe("Multipart branch selection in the default client", () => {
  const multipart = "multipart/form-data";

  it("captures a file before a later JSON part changes its name", async () => {
    const file = { type: "string", contentEncoding: "binary" };

    const schema = {
      type: "object",
      properties: { file, info: { type: "object" } },
      if: { properties: { info: { properties: { id: number } } } },
      else: { properties: { x: list } },
    };

    const source = document({
      "/submit": send("submit", { [multipart]: { schema } }),
    });

    const [request] = await exercise(
      source,
      `
        let id = 1;
        class Upload extends File {
          override get name() { return "item-" + id + ".txt"; }
        }
        const file = new Upload(["data"], "item-1.txt");
        const info = { toJSON() { return { id: id++ }; } };
        await items.submit({body:{file,info}});
      `,
      "default"
    );

    assert.isDefined(request);
    const [upload, info] = await formParts(request);
    expect(upload?.filename).toBe("item-1.txt");
    expect(info?.text).toBe('{"id":1}');
  });

  it("packs the array items read by the branch condition", async () => {
    const schema = {
      type: "object",
      properties: { values: list },
      if: { not: { properties: { values: list } } },
      else: { properties: { x: list } },
    };

    const encoding = { values: { style: "form", explode: false } };

    const source = doc({
      openapi: "3.1.2",
      paths: {
        "/submit": send("submit", { [multipart]: { schema, encoding } }),
      },
    });

    const sent = await exercise(
      source,
      `
        let reads = 0;
        const values: [number, number] = [0, 3];
        Object.defineProperty(values, "0", { get() { return ++reads; } });
        await items.submit({body:{values,x:[4]}});
      `,
      "default"
    );

    const [request] = sent;
    assert.isDefined(request);
    const fields = await formParts(request);
    expect(fields.map((part) => part.text)).toStrictEqual(["1,3", "4"]);
  });

  it.each([multipart, "multipart/mixed"])(
    "selects outer branches from the JSON sent in each nested %s message",
    async (contentType) => {
      const forms = (item: Raw) => ({
        type: "array",
        items:
          contentType === multipart
            ? { type: "object", properties: { item } }
            : { type: "array", items: item },
      });

      const check = forms({
        type: "object",
        required: ["id"],
        properties: { id: number, note: text },
      });

      const schema = {
        type: "object",
        properties: { inner: forms({ type: "object" }) },
        if: { not: { properties: { inner: check } } },
        else: { properties: { x: list } },
      };

      const encoding = { inner: { contentType } };

      const source = document({
        "/submit": send("submit", { [multipart]: { schema, encoding } }),
      });

      const sent = await exercise(
        source,
        `
        let id = 0;
        const row = { get id() { return ++id; }, note: undefined };
        const custom = {
          get note() { throw new Error("Read a hidden property"); },
          toJSON() { return { id: ++id }; },
        };
        await items.submit({body:{
          inner: ${contentType === multipart ? "[{item:row},{item:custom},{item:row}]" : "[[row],[custom],[row]]"},
          x:[4]
        }});
      `,
        "default"
      );

      const [request] = sent;
      assert.isDefined(request);
      const fields = await formParts(request);
      expect(fields.map((part) => part.name)).toStrictEqual([
        "inner",
        "inner",
        "inner",
        "x",
      ]);

      for (const [index, part] of fields.slice(0, 3).entries()) {
        expect(part.text).toContain(
          `Content-Type: application/json\r\n\r\n{"id":${index + 1}}\r\n`
        );
      }

      expect(fields[3]?.text).toBe("4");
    }
  );
});

describe("Fetch representation types", () => {
  it("rejects implicit Blobs when a range requires a JSON object", async () => {
    const schema = {
      type: "object",
      required: ["type"],
      properties: { type: text },
    };

    const binary = { ...text, contentEncoding: "binary" };

    const source = document({
      "/upload": send("upload", { "*/*": { schema } }),
      "/mixed": send("mixed", {
        "*/*": { schema: { anyOf: [schema, binary] } },
      }),
    });

    const sent = await exercise(
      source,
      `
      const body = new Blob(["abc"], {type:"application/octet-stream"});
      type Input = api.UploadInput<"application/octet-stream">;
      type Implicit = Assert<Equal<{body: Blob} extends Input ? true : false, false>>;
      try {
        await items.upload({/*TS2322*/body/*end*/});
        throw new Error("Unexpected Blob reached Fetch");
      } catch (error) {
        if (!(error instanceof TypeError && error.message === "Invalid request body")) throw error;
      }
      await items.upload({contentType:"application/json",body:{type:"ok"}});
      const mixed: api.MixedInput<"application/octet-stream"> = {body};
      await items.mixed(mixed);
    `
    );

    expect(sent).toHaveLength(2);
    await expect(sent[0]?.text()).resolves.toBe('{"type":"ok"}');
    await expect(sent[1]?.text()).resolves.toBe("abc");
  });

  it("emits a single Blob for implicit binary uploads", async () => {
    const source = document({
      "/upload": send("upload", {
        "*/*": { schema: { type: "string", contentEncoding: "binary" } },
      }),
    });

    const result = await generateForMode(source, "default");
    expect(contents(result, "contracts.ts")).toContain("body: Blob;");
  });

  it("keeps wildcard standalone bodies independent of Fetch charset and codec limits", async () => {
    const source = document({
      "/pick": send("pick", { "application/*": { schema: record } }),
    });

    const result = await generateForMode(source, "standalone");

    const issues = await consumerDiagnostics(
      result,
      `
      const contentType = "application/xml;charset=ascii";
      const request: api.PickInput<typeof contentType> = {contentType,body:{name:"x"}};
    `
    );

    expect(issues).toStrictEqual([]);
  });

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

  it("distinguishes text and file exclusions in OpenAPI 3.0 multipart choices", async () => {
    const format = { format: "binary" };
    const binary = { ...text, ...format };
    const oneOf = [binary, text];

    const schema = requiredObject({
      value: { oneOf, not: { ...text, pattern: "^bad" } },
      direct: { oneOf, not: binary },
      split: { oneOf, not: { allOf: [text, format] } },
    });

    const source = doc({
      openapi: "3.0.4",
      paths: {
        "/upload": send("upload", { "multipart/form-data": { schema } }),
      },
    });

    const sent = await exercise(
      source,
      `
      const file = new Blob(["good"]);
      const body = {value:"ok", direct:"a", split:"b"};
      await items.upload({body:{...body, value:file}});
      await items.upload({body});
      for (const change of [{value:"bad"}, {direct:file}, {split:file}]) {
        try {
          await items.upload({body:{...body, ...change}});
          throw new Error("Excluded value reached Fetch");
        } catch (error) {
          if (!(error instanceof TypeError)) throw error;
        }
      }
    `
    );

    expect(sent).toHaveLength(2);
    const upload = await sent[0]?.formData();
    const fields = await sent[1]?.formData();
    const file = upload?.get("value");
    assert.instanceOf(file, Blob);
    await expect(file.text()).resolves.toBe("good");
    assert.isDefined(fields);
    expect(Object.fromEntries(fields)).toStrictEqual({
      value: "ok",
      direct: "a",
      split: "b",
    });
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

  it.each(fetchModes)(
    "checks stored JSON keys evaluated across allOf and references (%s)",
    async (mode) => {
      const save = (id: string, extra: Raw, type = json) =>
        send(id, {
          [type]: {
            schema: {
              type: "object",
              allOf: [
                ref("RecordItem"),
                { type: "object", properties: { id: number }, ...extra },
              ],
              unevaluatedProperties: false,
            },
          },
        });

      const source = document({
        "/save": save("save", {}),
        "/vendor": save("vendor", {}, "application/vendor+json"),
        "/range": save("range", {}, "application/*"),
        "/open": save("open", { additionalProperties: true }),
        "/bounded": save("bounded", {
          properties: { name: text, id: number },
          additionalProperties: false,
        }),
        "/pattern": save("pattern", { patternProperties: { "^x": text } }),
        "/map": save("map", { additionalProperties: text }),
        "/nested": save("nested", { unevaluatedProperties: true }),
        "/both": send("both", {
          [json]: {
            schema: {
              type: ["object", "number", "array"],
              anyOf: [{ properties: { x: text } }, { properties: { y: text } }],
              unevaluatedProperties: false,
            },
          },
        }),
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
      declare const items: api.Client["items"], input: api.SaveInput;
      const valid = { name: "A", id: 1 };
      const extra = { ...valid, x: "B" };
      items.save({body:valid});
      items.save(input);
      items.save({body:input.body});
      items.save({/*TS2322*/body/*end*/:extra});
      items.vendor({body:valid});
      items.vendor({/*TS2322*/body/*end*/:extra});
      items.range({contentType:"application/vendor+json",body:valid});
      items.range({contentType:"application/json",/*TS2322*/body/*end*/:extra});
      declare const range: api.RangeInput<"application/json">;
      items.range(range);
      items.open({body:extra});
      items.bounded({body:valid});
      items.bounded({/*TS2322*/body/*end*/:extra});
      items.pattern({body:extra});
      items.map({body:extra});
      items.nested({body:extra});
      const evaluated = { x: "A", y: "B" };
      items.both({body:evaluated});
    `
      );

      expect(issues).toStrictEqual([]);
    }
  );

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
