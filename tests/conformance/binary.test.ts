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
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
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
  id: string;
  bound: string;
  place: Place;
  type: string;
}

const formSchema = (v: Raw) => ({
  type: "object",
  required: ["v"],
  properties: { v },
});

function api(openapi: string) {
  const modern = openapi === "3.1.2";
  const raw = modern ? {} : { type: "string", format: "binary" };
  const empty = { ...raw, maxLength: 0 };
  const limited = { ...raw, maxLength: 2 };
  const ref = { $ref: "#/components/schemas/Limited" };
  const paths: Raw = {};
  const operations: Operation[] = [];

  function operation(
    bound: string,
    place: Place,
    schema: Raw | boolean | undefined,
    type = multipart
  ) {
    const id = `op${operations.length}`;
    const content = { [type]: schema === undefined ? {} : { schema } };
    operations.push({ id, bound, place, type });
    paths[`/${id}`] = {
      post: {
        operationId: id,
        tags: ["files"],
        requestBody: { required: true, content },
        responses: { 200: { description: "File", content } },
      },
    };
  }

  function add(bound: string, value: Raw, mime = octets) {
    const repeated = formSchema({ type: "array", items: value });
    operation(bound, "Body", value, mime);
    operation(bound, "Part", formSchema(value));
    operation(bound, "First", repeated);
    operation(bound, "Last", repeated);
  }

  add("Unbounded", raw);
  add("Zero", empty);
  add("Two", limited);
  add("Two", ref, image);
  add("Two", { allOf: [raw, { maxLength: 2 }] });
  add("Two", { allOf: [ref, { maxLength: 3 }] }, image);
  add("Two", { allOf: [raw, { $ref: "#/components/schemas/Bound" }] });
  add("Two", { allOf: [raw, { not: { not: ref } }] });
  add("Nonempty", { allOf: [raw, { not: empty }] });
  add("Nonempty", { oneOf: [raw, empty] });

  if (modern) {
    operation("Unbounded", "Body", undefined, octets);
    operation("Unbounded", "Body", true, image);
    operation("Unbounded", "Body", { description: "File" }, octets);
    operation("Unbounded", "Body", { $ref: "#/components/schemas/Raw" }, image);
    add("Two", { $ref: "#/components/schemas/Raw", maxLength: 2 }, image);
    add("Two", { if: { maxLength: 1 }, else: ref });
    add("Zero", { if: false, ...branch("then", ref), else: empty });
    add("Nonempty", { if: empty, ...branch("then", false) });

    // OAS 3.1 raw data is outside the JSON type system.
    const text = { type: "string" };
    add("Two", { allOf: [{ not: text }, ref] });
    add("Two", { if: text, ...branch("then", false), else: ref }, image);
    add("Two", { ...limited, minimum: 3, minItems: 3, pattern: "^x" });
    const compound = { ...limited, maxItems: 2 };
    add("Two", compound);
    add("Two", {
      if: { required: ["key"] },
      ...branch("then", ref),
      else: false,
    });

    // The form declares a file once. Predicates only constrain its size.
    const file = formSchema(raw);
    const blank = { properties: { v: empty } };
    const guard = { $ref: "#/components/schemas/Guard" };
    // Collecting evaluated properties for this form must leave the Blob
    // intact for the shared validator's size check in every operation.
    operation("Two", "Part", {
      ...file,
      if: { required: ["v"] },
      ...branch("then", { properties: { v: compound } }),
    });
    operation("Nonempty", "Part", { ...file, not: blank });
    operation("Nonempty", "Part", {
      ...file,
      if: blank,
      ...branch("then", false),
    });
    operation("Two", "Part", {
      ...file,
      if: { properties: { v: guard } },
      else: false,
    });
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

async function result({ type, place }: Operation, reply: Reply) {
  assert.strictEqual(reply.match, "200");
  assert.strictEqual(reply.status, 200);
  assert.isTrue(reply.ok);
  const { body } = reply;

  if (body.kind === "invalid") {
    assert.nestedProperty(body, "cause.issues[0].code");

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
        assert.nestedProperty(error, "cause.issues[0].code");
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

async function uploads(type: string, schemas: Raw[]) {
  return await transport(
    "3.1.2",
    schemas.map((schema) => ({
      requestBody: { required: true, content: { [type]: { schema } } },
    }))
  );
}

describe("OpenAPI raw binary maxLength", () => {
  it("counts text in a form predicate before UTF-8 encoding", async () => {
    const text = formSchema({ type: "string" });
    const short = { properties: { v: { maxLength: 1 } } };

    const send = await uploads(multipart, [
      { ...text, if: short, else: false },
      { ...text, not: short },
    ]);

    for (const [index, v] of ["é", "ab"].entries()) {
      const { request } = await send(index, { body: { v } });
      assert.isDefined(request);
      const fields = await parts(request);
      expect(fields.map((field) => [field.name, field.text])).toStrictEqual([
        ["v", v],
      ]);
      await expect(
        send(1 - index, { body: { v } }, "Invalid request body")
      ).resolves.toStrictEqual({ hooks: "" });
    }
  });

  it("preserves declared text uploads through applicators", async () => {
    const text = { type: "string", maxLength: 1 };

    const schemas = [
      { if: true, ...branch("then", text) },
      { if: false, else: text },
      { allOf: [{ const: "é" }] },
      { anyOf: [{ enum: ["é"] }] },
    ];

    const send = await uploads(octets, schemas);

    for (const index of schemas.keys()) {
      const { request } = await send(index, { body: "é" });
      assert.isDefined(request);
      expect(request.headers.get("Content-Type")).toBe(octets);
      await expect(request.bytes()).resolves.toStrictEqual(samples.Double);
      await expect(
        send(index, { body: new Blob() }, "Invalid request body")
      ).resolves.toStrictEqual({ hooks: "" });
    }
  });

  it.each(["3.0.4", "3.1.2"])(
    "bounds every request and response value in %s",
    { timeout: 20_000 },
    async (version) => {
      const { source, operations } = api(version);
      const directory = await temporaryClientDirectory();
      await writeFiles(await pets({ source }), { directory });

      const { createClient } = await vi.importActual<{
        createClient: CreateClient;
      }>(pathToFileURL(join(directory, "index.ts")).href);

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
