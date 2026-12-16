import { assert, describe, expect, it } from "vitest";

import * as Sta from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import { doc, schemaVersions } from "../support.ts";
import { call } from "./client.ts";
import { validationIssues, objectUnion } from "./issues.ts";
import type { Observation } from "./trace.ts";
import { checkAllTransitions } from "./trace.ts";
import { modelTransport, parts, transport } from "./transport.ts";

const multipart = "multipart/form-data";
const url = "application/x-www-form-urlencoded";
const text = { type: "string" };
const transfer = { contentEncoding: "base64" };
const encoding = { x: { contentType: "application/json" } };
const branches = { Then: "then", Else: "else" };
const property = (x: Raw) => ({ properties: { x } });
const form = (x: Raw) => ({ type: "object", ...property(x) });

const constant = (test: boolean) => ({
  onForm: { if: test },
  onField: { if: test },
});

const matching = (pattern: string) => ({
  onForm: { if: property({ pattern }) },
  onField: { if: { pattern } },
});

const guards = {
  Absent: { onForm: {}, onField: {} },
  Always: constant(true),
  Never: constant(false),
  Match: matching("^h"),
  Miss: matching("^z"),
};

function* samples() {
  for (const [branch, key] of Object.entries(branches)) {
    for (const [guard, { onForm, onField }] of Object.entries(guards)) {
      const apply = (schema: Raw) => ({ ...onForm, [key]: schema });
      const named = { type: "object", ...apply(property(text)) };
      const field = { ...text, ...onField, [key]: transfer };

      const cases = {
        UrlName: { schema: named, encoding },
        PartName: { schema: named, encoding },
        FormTransfer: {
          schema: { ...form(text), ...apply(property(transfer)) },
        },
        PartTransfer: { schema: form(field) },
        ItemTransfer: { schema: form({ type: "array", items: field }) },
        Constraint: {
          schema: { ...form(text), ...apply(property({ const: "no" })) },
        },
      };

      for (const [probe, entry] of Object.entries(cases)) {
        const media = probe === "UrlName" ? url : multipart;
        const requestBody = { required: true, content: { [media]: entry } };
        const body = { x: probe === "ItemTransfer" ? ["hi", "ok"] : "hi" };
        yield {
          input: { guard, branch, probe },
          media,
          key,
          requestBody,
          body,
        };
      }
    }
  }
}

const operations = [...samples()];

type Sample = (typeof operations)[number];

async function generate(
  openapi: string,
  { input, media, key, requestBody }: Sample
) {
  const post = { requestBody, responses: { 204: { description: "Sent" } } };
  const source = doc({ openapi, paths: { "/send": { post } } });
  const result = await Sta.generate({ source });

  if (result.ok) {
    return null;
  }

  const locations = new Map([
    ["FormTransfer", `schema/${key}/properties/x`],
    ["PartTransfer", `schema/properties/x/${key}`],
    ["ItemTransfer", `schema/properties/x/items/${key}`],
  ]);

  const path = locations.get(input.probe) ?? "encoding/x";
  const pointer = `/paths/~1send/post/requestBody/content/${media.replace("/", "~1")}/${path}`;
  expect(result.diagnostics).toMatchObject([
    { severity: "error", source: { pointer } },
  ]);
  const [diagnostic] = result.diagnostics;
  assert.isDefined(diagnostic);

  return diagnostic.code;
}

const plain = [undefined, "hi"];

const wire = new Map([
  ["x=%22hi%22", "EscapedJson"],
  [JSON.stringify([plain]), "PlainPart"],
  [JSON.stringify([plain, [undefined, "ok"]]), "PlainPair"],
  [JSON.stringify([["application/json", '"hi"']]), "JsonPart"],
]);

async function observe(request: Request) {
  const encoded = request.headers.get("content-type") === url;
  const fields = encoded ? [] : await parts(request);

  const values = fields.map(({ headers, bytes }) => {
    assert.strictEqual(headers["content-disposition"], 'form-data; name="x"');

    return [headers["content-type"], Buffer.from(bytes).toString("latin1")];
  });

  const body = encoded
    ? Buffer.from(await request.arrayBuffer()).toString("latin1")
    : JSON.stringify(values);

  const outcome = wire.get(body);
  assert.isDefined(outcome, body);

  return outcome;
}

const initial = { input: "None", outcome: "Idle" };

describe.each(schemaVersions)("Conditional forms in %s", (openapi) => {
  it("distinguishes applicable declarations from per-request validation", async () => {
    const trace: Observation[] = [{ action: "init", args: [], state: initial }];
    const accepted: Sample[] = [];

    function record(input: Sample["input"], outcome: string) {
      const state = { input: { Some: input }, outcome };
      trace.push(
        { action: "run", args: [input], state },
        { action: "reset", args: [], state: initial }
      );
    }

    for (const sample of operations) {
      const code = await generate(openapi, sample);

      if (code === null) {
        accepted.push(sample);
      } else {
        record(sample.input, code);
      }
    }

    const { send, check } = await modelTransport(openapi, accepted);
    const calls = [];

    const constraint = validationIssues(
      objectUnion({ code: "invalid_value", values: ["no"], path: ["x"] })
    );

    for (const [index, { input, body }] of accepted.entries()) {
      const { hooks, request } = await send(
        index,
        { body },
        input.probe === "Constraint" ? "Invalid request body" : undefined,
        constraint
      );

      expect(hooks).toBe(request ? "authorize,fetch" : "");
      record(input, request ? await observe(request) : "Rejected");

      const fixed = input.guard === "Always" || input.guard === "Never";

      if (request || fixed) {
        calls.push(
          call(
            `wire.op${index}`,
            JSON.stringify({ body }),
            request ? undefined : [2322, '"x"']
          )
        );
      }

      if (input.probe === "Constraint") {
        calls.push(call(`wire.op${index}`, '{body: {x: "no"}}'));
      }
    }

    await expect(checkAllTransitions("conditions", trace)).resolves.toBe(120);
    await check(calls.join("\n"));
  });

  it("ignores conflicting field types through references and nested conditions", async () => {
    const conflict = property({ type: "integer" });
    const consequent = { [branches.Then]: conflict };
    const never = { $anchor: "Never", not: { description: "Always" } };

    const schemas = [
      { $defs: { never }, ...form(text), ...consequent },
      { ...form(text), if: false, ...consequent },
      { ...form(text), allOf: [{ if: true }, consequent] },
      { ...form(text), if: true, else: conflict },
      { ...form(text), if: { allOf: [{ $ref: "#Never" }] }, ...consequent },
      { ...form(text), if: { if: false, else: {} }, else: conflict },
    ];

    const send = await transport(
      openapi,
      schemas.map((schema) => ({
        requestBody: { required: true, content: { [multipart]: { schema } } },
      })),
      schemas
        .flatMap((_, index) => [
          call(`wire.op${index}`, '{body: {x: "hi"}}'),
          call(`wire.op${index}`, "{body: {x: 1}}", [2322, "x"]),
        ])
        .join("\n")
    );

    for (const index of schemas.keys()) {
      const { request } = await send(index, { body: { x: "hi" } });
      assert.isDefined(request);
      await expect(observe(request)).resolves.toBe("PlainPart");
    }
  });
});
