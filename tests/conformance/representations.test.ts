import type { MultipartPart } from "@remix-run/multipart-parser";
import { assert, describe, expect, it } from "vitest";

import type { JsonValue, Raw } from "../../src/ir.ts";
import { schemaVersions } from "../support.ts";
import { call } from "./client.ts";
import { validationIssues, invalidType, objectUnion } from "./issues.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { parts, transport } from "./transport.ts";

const json = "application/json";
const vendor = "application/vnd.parts+json";
const integer = { type: "integer" };

const record = {
  type: "object",
  properties: { id: integer },
  required: ["id"],
};

const alternatives = {
  Record: { schema: record, value: { id: 2 } },
  Text: { schema: { type: "string" }, value: "ok" },
  Pair: { schema: { type: "array", items: integer }, value: [1, 2] },
};

const encodings = {
  Default: {},
  Json: { x: { contentType: json } },
  Vendor: { x: { contentType: vendor } },
};

const layer = (keyword: "then" | "else", x: Raw) => ({
  [keyword]: { properties: { x } },
});

function operation(other: Raw, encoding: Raw) {
  const meta = { type: "object", properties: { flag: { type: "boolean" } } };

  const schema = {
    type: "object",
    required: ["meta", "x"],
    properties: { meta },
    if: { properties: { meta: { properties: { flag: { const: true } } } } },
    ...layer("then", record),
    ...layer("else", other),
  };

  const content = { "multipart/form-data": { schema, encoding } };

  return { requestBody: { required: true, content } };
}

const bytes = (text: string) => String(new TextEncoder().encode(text));

const tokens = new Map([
  [bytes('{"id":2}'), "ObjectBytes"],
  [bytes("ok"), "Plain"],
  [bytes('"ok"'), "Quoted"],
  [bytes("1"), "First"],
  [bytes("2"), "Second"],
  [bytes("[1,2]"), "Packed"],
]);

const media = new Map([
  [undefined, "Default"],
  [json, "Json"],
  [vendor, "Vendor"],
]);

function observe({ name, bytes: data, headers, filename }: MultipartPart) {
  assert.isUndefined(filename);
  assert.strictEqual(
    headers["content-disposition"],
    `form-data; name="${name}"`
  );
  const type = headers["content-type"];
  const key = String(data);

  if (name === "meta") {
    assert.strictEqual(type, json);
    const flag = key === bytes('{"flag":true}');
    assert.strictEqual(key, bytes(JSON.stringify({ flag })));

    return { Metadata: flag };
  }

  assert.strictEqual(name, "x");
  const token = tokens.get(key);
  const encoding = media.get(type);
  assert.isDefined(token, key);
  assert.isDefined(encoding, type);

  return { Field: [encoding, token] };
}

const initial = { input: "None", auth: false, sent: false, parts: [] };

function samples(flag: boolean, alternative: JsonValue) {
  return [
    { source: "Direct", value: flag ? alternatives.Record.value : alternative },
    { source: "Malformed", value: { id: "invalid" } },
    ...Object.entries(alternatives).map(([name, { value }]) => ({
      source: { Projected: name },
      value,
    })),
  ] as const;
}

function rejection(
  { source }: ReturnType<typeof samples>[number],
  target: string,
  type: string
) {
  if (source === "Direct") {
    return [] as const;
  }

  // A matching projection can still change the media type or part count.
  if (source !== "Malformed" && source.Projected === target) {
    return ["Multipart representation changed for x"] as const;
  }

  const issue =
    target === "Record" && source === "Malformed"
      ? invalidType("number", "x", "id")
      : invalidType(type, "x");

  return [
    "Invalid request body",
    validationIssues(objectUnion(issue)),
  ] as const;
}

function submission(
  flag: boolean,
  { source, value }: ReturnType<typeof samples>[number]
) {
  const reads = { meta: 0, x: 0, flag: 0, value: 0 };
  const direct = source === "Direct";

  const meta = {
    flag: true,
    toJSON() {
      reads.flag += 1;

      return { flag };
    },
  };

  const x = {
    id: 1,
    toJSON() {
      reads.value += 1;

      return value;
    },
  };

  const body = {
    get meta() {
      reads.meta += 1;

      return direct ? { flag } : meta;
    },
    get x() {
      reads.x += 1;

      return direct ? value : x;
    },
  };

  return { body, reads, calls: direct ? 0 : 1 };
}

describe.each(schemaVersions)("JSON multipart parts in %s", (openapi) => {
  it(
    "checks part counts, media types and bytes before authorisation",
    { timeout: 60_000 },
    async () => {
      const operations = Object.entries(alternatives).flatMap(
        ([alternative, { schema, value }]) =>
          Object.entries(encodings).map(([encoding, options]) => ({
            alternative,
            type: schema.type,
            value,
            encoding,
            ...operation(schema, options),
          }))
      );

      expect(operations).toHaveLength(9);

      const examples = operations.flatMap(({ value }, index) => {
        const method = `wire.op${index}`;
        const x = JSON.stringify(value);

        return [
          call(method, `{body:{meta:{flag:false}, x:${x}}}`),
          call(method, "{body:{meta:{flag:true}, x:{id:2}}}"),
          call(method, `{body:{x:${x}}}`, [2741, "body"]),
          call(method, "{body:{meta:{flag:true}}}", [2741, "body"]),
        ];
      });

      const send = await transport(openapi, operations, examples.join("\n"));

      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      for (const [index, op] of operations.entries()) {
        const { alternative, value, encoding } = op;

        for (const flag of [true, false]) {
          for (const sample of samples(flag, value)) {
            const input = {
              alternative,
              encoding,
              flag,
              source: sample.source,
            };

            const { body, reads, calls } = submission(flag, sample);

            const [reason, inspect] = flag
              ? rejection(sample, "Record", record.type)
              : rejection(sample, alternative, op.type);

            const { hooks, request } = await send(
              index,
              { body },
              reason,
              inspect
            );

            expect(reads).toStrictEqual({
              meta: 1,
              x: 1,
              flag: calls,
              value: calls,
            });
            const fields = request ? await parts(request) : [];

            const state = {
              input: { Some: input },
              auth: hooks === "authorize,fetch",
              sent: request !== undefined,
              parts: fields.map(observe),
            };

            trace.push(
              { action: "submit", args: [input], state },
              { action: "reset", args: [], state: initial }
            );
          }
        }
      }

      await expect(checkAllTransitions("representations", trace)).resolves.toBe(
        180
      );
    }
  );
});
