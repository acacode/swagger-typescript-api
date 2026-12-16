import { assert, describe, expect, it, vi } from "vitest";

import type { Raw } from "../../src/ir.ts";
import type {
  ClientOptions,
  Decoded,
  HttpCase,
} from "../../src/runtime/types.ts";
import { doc, schemaVersions } from "../support.ts";
import { call, modelClient } from "./client.ts";
import type { ExpectedIssue } from "./issues.ts";
import {
  validationIssues,
  invalidType,
  objectUnion,
  oneOfOverlap,
} from "./issues.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { parts, transport } from "./transport.ts";

const multipart = "multipart/form-data";
const octets = "application/octet-stream";
const image = "image/png";
const filename = "sample.bin";

const branch = (key: "then" | "else", schema: Raw | boolean) => ({
  [key]: schema,
});

// Ill-formed UTF-8, é and 中 distinguish octets from text length.
const samples = {
  Empty: Uint8Array.of(),
  Byte: Uint8Array.of(255),
  Double: Uint8Array.of(195, 169),
  Triple: Uint8Array.of(228, 184, 173),
};

const names = new Map(
  Object.entries(samples).map(([name, bytes]) => [String(bytes), name])
);

function sample(bytes: Uint8Array) {
  const name = names.get(String(bytes));
  assert.isDefined(name, `Unexpected bytes ${String(bytes)}`);

  return name;
}

type Place = "Body" | "Part" | "First" | "Last";

interface Operation {
  text: ExpectedIssue[];
  bytes: ExpectedIssue;
  id: string;
  bound: string;
  place: Place;
  type: string;
}

type Checks = Partial<Pick<Operation, "type" | "text" | "bytes">>;

const formSchema = (v: Raw) => ({
  type: "object",
  required: ["v"],
  properties: { v },
});

function api(openapi: string) {
  const modern = openapi !== "3.0.4";
  const raw = modern ? {} : { type: "string", format: "binary" };
  const empty = { ...raw, maxLength: 0 };
  const limited = { ...raw, maxLength: 2 };
  const ref = { $ref: "#/components/schemas/Limited" };
  const paths: Raw = {};
  const operations: Operation[] = [];
  const blob = invalidType("Blob");
  const limit: ExpectedIssue = { code: "custom", path: [] };
  const never = invalidType("never");

  function operation(
    bound: string,
    place: Place,
    schema: Raw | boolean | undefined,
    { type = multipart, text = [blob], bytes = limit }: Checks = {}
  ) {
    const id = `op${operations.length}`;
    const content = { [type]: schema === undefined ? {} : { schema } };
    operations.push({ id, bound, place, type, text, bytes });
    paths[`/${id}`] = {
      post: {
        operationId: id,
        tags: ["files"],
        requestBody: { required: true, content },
        responses: { 200: { description: "File", content } },
      },
    };
  }

  function add(
    bound: string,
    value: Raw,
    { type = octets, text = [blob], bytes = limit }: Checks = {}
  ) {
    operation(bound, "Body", value, { type, text, bytes });
    const repeated = formSchema({ type: "array", items: value });

    for (const [place, schema, path] of [
      ["Part", formSchema(value), ["v"]],
      ["First", repeated, ["v", 0]],
      ["Last", repeated, ["v", 1]],
    ] satisfies [Place, Raw, ExpectedIssue["path"]][]) {
      // Union alternatives report paths relative to the rejected value.
      const atField = (issue: ExpectedIssue) => ({ ...issue, path });
      operation(bound, place, schema, {
        text: text.map(atField),
        bytes: atField(bytes),
      });
    }
  }

  // In 3.1 the raw media type requires a Blob independently of the schema.
  // A 3.0 binary string with maxLength uses a single size check.
  const bounded = { text: modern ? [blob] : [limit] };
  const composed = { text: modern ? [blob, blob] : [blob] };
  const zero = { text: modern ? [blob, limit] : [limit] };

  add("Unbounded", raw);
  add("Zero", empty, zero);
  add("Two", limited, bounded);
  add("Two", ref, { type: image, ...bounded });
  add("Two", { allOf: [raw, { maxLength: 2 }] }, composed);
  add("Two", { allOf: [ref, { maxLength: 3 }] }, { type: image, ...bounded });
  add(
    "Two",
    { allOf: [raw, { $ref: "#/components/schemas/Bound" }] },
    composed
  );
  add(
    "Two",
    { allOf: [raw, { not: { not: ref } }] },
    modern ? composed : { text: [blob, limit] }
  );
  add("Nonempty", { allOf: [raw, { not: empty }] }, composed);

  const neither: ExpectedIssue = {
    code: "invalid_union",
    path: [],
    errors: [[blob], [limit]],
  };

  add(
    "Nonempty",
    { oneOf: [raw, empty] },
    {
      text: modern ? [blob, neither] : [neither],
      bytes: oneOfOverlap,
    }
  );

  if (modern) {
    operation("Unbounded", "Body", undefined, { type: octets });
    operation("Unbounded", "Body", true, { type: image });
    operation("Unbounded", "Body", { description: "File" }, { type: octets });
    const rawRef = { $ref: "#/components/schemas/Raw" };
    operation("Unbounded", "Body", rawRef, { type: image, ...composed });
    add("Two", { ...rawRef, maxLength: 2 }, { type: image, ...composed });
    add("Two", { if: { maxLength: 1 }, else: ref }, composed);
    add("Zero", { if: false, ...branch("then", ref), else: empty }, zero);
    add(
      "Nonempty",
      { if: empty, ...branch("then", false) },
      { ...composed, bytes: never }
    );

    // OAS 3.1 raw data is outside the JSON type system.
    const text = { type: "string" };
    add("Two", { allOf: [{ not: text }, ref] }, { text: [blob, limit] });
    add(
      "Two",
      { if: text, ...branch("then", false), else: ref },
      { type: image, text: [blob, never] }
    );
    add(
      "Two",
      { ...limited, minimum: 3, minItems: 3, pattern: "^x" },
      { text: [blob, limit] }
    );
    const compound = { ...limited, maxItems: 2 };
    add("Two", compound);
    add(
      "Two",
      {
        if: { required: ["key"] },
        ...branch("then", ref),
        else: false,
      },
      { text: [blob, never] }
    );

    // The form declares a file once. Predicates only constrain its size.
    const file = formSchema(raw);
    const blank = { properties: { v: empty } };
    const guard = { $ref: "#/components/schemas/Guard" };
    const field = invalidType("Blob", "v");
    const forbidden = { text: [field], bytes: never };

    // Collecting evaluated properties for this form must leave the Blob
    // intact for the shared validator's size check in every operation.
    operation(
      "Two",
      "Part",
      {
        ...file,
        if: { required: ["v"] },
        ...branch("then", { properties: { v: compound } }),
      },
      {
        text: [field, objectUnion(field)],
        bytes: objectUnion({ ...limit, path: ["v"] }),
      }
    );
    operation("Nonempty", "Part", { ...file, not: blank }, { text: [field] });
    operation(
      "Nonempty",
      "Part",
      {
        ...file,
        if: blank,
        ...branch("then", false),
      },
      forbidden
    );
    operation(
      "Two",
      "Part",
      {
        ...file,
        if: { properties: { v: guard } },
        else: false,
      },
      forbidden
    );
  }

  const source = doc({
    openapi,
    info: { title: "Binary", version: "1" },
    paths,
    components: {
      schemas: {
        Limited: limited,
        Raw: raw,
        Bound: { maxLength: 2 },
        Guard: { maxLength: 2 },
      },
      securitySchemes: {
        key: { type: "apiKey", name: "X-Auth", in: "header" },
      },
    },
    security: [{ key: [] }],
  });

  return { operations, source };
}

function consumer(operations: Operation[]) {
  const placements = {
    Body: ["Blob", "file", "text"],
    Part: ["{v: Blob}", "{v: file}", "{v: text}"],
    First: ["{v: Blob[]}", "{v: [file, file]}", "{v: [text, file]}"],
    Last: ["{v: Blob[]}", "{v: [file, file]}", "{v: [file, text]}"],
  } as const;

  // TypeScript reports a wrong tuple head on the element and a wrong
  // rest element on the property containing the tuple.
  const targets = { Body: "body", Part: "v", First: "text", Last: "v" };
  const checks = ['const file = new Blob(); const text = "x";'];

  for (const { id, place } of operations) {
    const [expected, valid, invalid] = placements[place];

    const input =
      place === "First" || place === "Last"
        ? "{v: [Blob, ...Blob[]]}"
        : expected;

    const method = `files.${id}`;
    checks.push(
      `type Input${id} = Assert<Equal<Body<typeof client.${method}>, ${input}>>;`,
      `type Output${id} = Assert<Equal<Reply<typeof client.${method}>, ${expected}>>;`,
      call(method, `{body: ${valid}}`),
      call(method, `{body: ${invalid}}`, [2322, targets[place]])
    );
  }

  return checks.join("\n");
}

type Payload<T = Blob> = T | { v: T | T[] };

function payload<T extends Blob | string>(
  { bound, place }: Operation,
  file: T
): Payload<T | Blob> {
  if (place === "Body") {
    return file;
  }

  if (place === "Part") {
    return { v: file };
  }

  // The two valid files may together exceed the individual upper bound.
  const other = new Blob([bound === "Zero" ? samples.Empty : samples.Byte], {
    type: octets,
  });

  return { v: place === "First" ? [file, other] : [other, file] };
}

function response(body: Payload) {
  if (body instanceof Blob) {
    return new Response(body);
  }

  const form = new FormData();

  for (const v of [body.v].flat()) {
    form.append("v", v);
  }

  return new Response(form);
}

function checkFile(place: Place, index: number, name?: string, type?: string) {
  const other =
    (place === "First" && index === 1) || (place === "Last" && index === 0);

  assert.strictEqual(name, other ? "blob" : filename);
  assert.strictEqual(type, octets);
}

async function sent({ type, place, id }: Operation, request: Request) {
  assert.strictEqual(request.method, "POST");
  assert.strictEqual(request.url, `https://wire.test/${id}`);
  assert.strictEqual(request.headers.get("X-Auth"), "ok");

  if (place === "Body") {
    assert.strictEqual(request.headers.get("Content-Type"), type);

    return [sample(await request.bytes())];
  }

  const fields = await parts(request);

  return fields.map((part, i) => {
    assert.strictEqual(part.name, "v");
    checkFile(place, i, part.filename, part.headers["content-type"]);

    return sample(part.bytes);
  });
}

type Reply = HttpCase<string, number, Decoded<string, Payload>>;

type CreateClient = (options: ClientOptions) => {
  files: Record<
    string,
    (input: { body: Payload<Blob | string> }) => Promise<Reply>
  >;
};

async function result({ type, place, bytes }: Operation, reply: Reply) {
  assert.strictEqual(reply.match, "200");
  assert.strictEqual(reply.status, 200);
  assert.isTrue(reply.ok);
  const { body } = reply;

  if (body.kind === "invalid") {
    validationIssues(bytes)(body);

    return "Invalid";
  }

  assert(body.kind === "decoded");
  assert.strictEqual(body.contentType, type);
  const { data } = body;

  if (place === "Body") {
    assert.instanceOf(data, Blob);
    assert.strictEqual(data.type, type);

    return { Decoded: [sample(await data.bytes())] };
  }

  assert(!(data instanceof Blob));
  assert.deepEqual(Object.keys(data), ["v"]);
  assert.strictEqual(Array.isArray(data.v), place !== "Part");
  const decoded = [];

  for (const [index, file] of [data.v].flat().entries()) {
    assert.instanceOf(file, File);
    checkFile(place, index, file.name, file.type);
    decoded.push(sample(await file.bytes()));
  }

  return { Decoded: decoded };
}

const initial = { input: "None", auth: false, sent: [], result: "Idle" };

async function exchanges(
  trace: Observation[],
  createClient: CreateClient,
  operation: Operation
) {
  const { id, bound, place } = operation;
  let downloadBody: Payload;
  const hooks: string[] = [];
  const requests: Request[] = [];

  const send = createClient({
    baseUrl: "https://wire.test",
    authorize() {
      hooks.push("authorize");

      return { key: { headers: { "X-Auth": "ok" } } };
    },
    async fetch(request) {
      hooks.push("fetch");
      assert.instanceOf(request, Request);
      requests.push(request);

      return await Promise.resolve(response(downloadBody));
    },
  }).files[id];

  assert.isDefined(send);

  const type = operation.type === multipart ? octets : operation.type;

  const file = (bytes: Uint8Array<ArrayBuffer>) =>
    new File([bytes], filename, { type });

  const files = Object.entries(samples).map(([name, bytes]) => ({
    upload: { Bytes: name },
    value: file(bytes),
  }));

  for (const { upload, value } of [...files, { upload: "Text", value: "é" }]) {
    const body = payload(operation, value);

    for (const [download, reply] of Object.entries(samples)) {
      hooks.length = 0;
      requests.length = 0;
      downloadBody = payload(operation, file(reply));
      const input = { bound, place, upload, download };
      let received: Reply | undefined;

      try {
        received = await send({ body });
        assert.isDefined(received);
      } catch (error) {
        assert.instanceOf(error, TypeError);
        assert.strictEqual(error.message, "Invalid request body");
        const issues = upload === "Text" ? operation.text : [operation.bytes];
        validationIssues(...issues)(error);
        assert.isEmpty(hooks);
      }

      const [request] = requests;
      assert.strictEqual(hooks.join(","), received ? "authorize,fetch" : "");

      const state = {
        input: { Some: input },
        auth: hooks.includes("authorize"),
        sent: request ? await sent(operation, request) : [],
        result: received ? await result(operation, received) : "Rejected",
      };

      trace.push(
        { action: "exchange", args: [input], state },
        { action: "reset", args: [], state: initial }
      );
    }
  }
}

describe.each(schemaVersions)("Binary uploads in %s", (openapi) => {
  async function uploads(type: string, schemas: Raw[]) {
    const text = type === multipart ? '{v: "é"}' : '"é"';
    const file = type === multipart ? "{v: new Blob()}" : "new Blob()";

    const calls = schemas.flatMap((_, index) => [
      call(`wire.op${index}`, `{body: ${text}}`),
      call(`wire.op${index}`, `{body: ${file}}`, [
        2322,
        type === multipart ? "v" : "body",
      ]),
    ]);

    return await transport(
      openapi,
      schemas.map((schema) => ({
        requestBody: { required: true, content: { [type]: { schema } } },
      })),
      calls.join("\n")
    );
  }

  it("counts text in a form predicate before UTF-8 encoding", async () => {
    const text = formSchema({ type: "string" });
    const short = { properties: { v: { maxLength: 1 } } };

    const send = await uploads(multipart, [
      { ...text, if: short, else: false },
      { ...text, not: short },
    ]);

    const cases = [
      { v: "é", rejected: validationIssues({ code: "custom", path: [] }) },
      { v: "ab", rejected: validationIssues(invalidType("never")) },
    ];

    for (const [index, { v, rejected }] of cases.entries()) {
      const { request } = await send(index, { body: { v } });
      assert.isDefined(request);
      const fields = await parts(request);
      expect(fields.map((field) => [field.name, field.text])).toStrictEqual([
        ["v", v],
      ]);
      await expect(
        send(1 - index, { body: { v } }, "Invalid request body", rejected)
      ).resolves.toStrictEqual({ hooks: "" });
    }
  });

  it("preserves declared text uploads through applicators", async () => {
    const text = { type: "string", maxLength: 1 };

    const string = validationIssues(invalidType("string"));

    const literal = validationIssues({
      code: "invalid_value",
      values: ["é"],
      path: [],
    });

    const cases = [
      [{ if: true, ...branch("then", text) }, string],
      [{ if: false, else: text }, string],
      [{ allOf: [{ const: "é" }] }, literal],
      [{ anyOf: [{ enum: ["é"] }] }, literal],
    ] satisfies [Raw, typeof string][];

    const send = await uploads(
      octets,
      cases.map(([schema]) => schema)
    );

    for (const [index, [, check]] of cases.entries()) {
      const { request } = await send(index, { body: "é" });
      assert.isDefined(request);
      expect(request.headers.get("Content-Type")).toBe(octets);
      await expect(request.bytes()).resolves.toStrictEqual(samples.Double);
      await expect(
        send(index, { body: new Blob() }, "Invalid request body", check)
      ).resolves.toStrictEqual({ hooks: "" });
    }
  });
});

describe("OpenAPI raw binary maxLength", () => {
  it.each(["3.0.4", ...schemaVersions])(
    "bounds every request and response value in %s",
    { timeout: 60_000 },
    async (version) => {
      const { source, operations } = api(version);
      const { url, check } = await modelClient(source);
      await check(consumer(operations));

      const { createClient } = await vi.importActual<{
        createClient: CreateClient;
      }>(url);

      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      for (const operation of operations) {
        await exchanges(trace, createClient, operation);
      }

      expect(trace).toHaveLength(version === "3.0.4" ? 1601 : 3361);
      await expect(checkAllTransitions("binary", trace)).resolves.toBe(640);
    }
  );
});
