import { assert, describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, pets, schemaVersions } from "../support.ts";
import { call as clientCall } from "./client.ts";
import { validationIssues } from "./issues.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { parts, transport } from "./transport.ts";

const declarations = {
  Global: "*/*",
  Group: "application/*",
  Profile: "application/*;profile=A",
  Exact: "application/json",
  Versioned: "application/json;v=2",
  Combined: "application/json;profile=A;v=2",
};

const families = {
  Foreign: "text/json",
  Vendor: "application/report+json",
  Json: "Application/JSON",
  Wildcard: "application/*",
};

// The last two columns give the selected tag for profile=a and profile=A.
const selections = [
  ["Foreign", "Other", "Global", "Global"],
  ["Foreign", "Two", "Global", "Global"],
  ["Vendor", "Other", "Group", "Profile"],
  ["Vendor", "Two", "Group", "Profile"],
  ["Json", "Other", "Exact", "Exact"],
  ["Json", "Two", "Versioned", "Combined"],
] as const;

interface Challenge {
  family: string;
  version: string;
  profile: boolean;
  body: string;
}

function selectionRejection({ family, version, profile, body }: Challenge) {
  if (family === "Wildcard") {
    return { reason: "Expected a concrete request content type" };
  }

  if (version === "Duplicate") {
    return { reason: "Duplicate content type parameter v" };
  }

  const match = selections.find(([f, v]) => f === family && v === version);
  assert.isDefined(match);
  const tag = profile ? match[3] : match[2];

  if (body === tag) {
    return {};
  }

  return {
    reason: "Invalid request body",
    inspect: validationIssues({
      code: "invalid_value",
      path: [],
      values: [tag],
    }),
  };
}

function* challenges(reverse: boolean) {
  const versions = {
    Other: reverse ? ";v=3" : "",
    Two: '; V="2"',
    Duplicate: reverse ? ";v=2;V=2" : ";V=3;v=2",
  };

  for (const [family, type] of Object.entries(families)) {
    for (const [version, suffix] of Object.entries(versions)) {
      for (const profile of [true, false]) {
        const parameter = profile ? "; PROFILE=A" : ";profile=a";

        const contentType = reverse
          ? type + parameter + suffix
          : `${type + suffix}; note=";profile=A;v=2"${parameter}`;

        for (const body of Object.keys(declarations)) {
          const input = { Select: { family, profile, version, body } };
          yield { input, contentType, call: { contentType, body } };
        }
      }
    }
  }
}

// Disjoint schemas make the selected declaration observable. Try every tag,
// including tags accepted only by a less specific match, in both map orders.
function challengeOperation(reverse: boolean) {
  const entries = Object.entries(declarations);
  const content: Raw = {};

  for (const [tag, type] of reverse ? entries.toReversed() : entries) {
    content[type] = { schema: { type: "string", enum: [tag] } };
  }

  return {
    requestBody: { required: true, content },
    calls: [...challenges(false), ...challenges(true)],
  };
}

const charsets = {
  Absent: "",
  Utf8: '; CHARSET="UtF-8"',
  Latin: "; charset=iso-8859-1",
  Unknown: '; CHARSET="x-unknown"',
};

function* uploads(legacy: boolean) {
  const value = "é水";
  const text = { type: "string" };
  const plain = { schema: text };

  const form = {
    schema: { type: "object", properties: { v: text }, required: ["v"] },
  };

  const url = "application/x-www-form-urlencoded";
  const file = { schema: legacy ? { ...text, format: "binary" } : {} };
  const bytes = new Uint8Array([0, 233, 255]);

  const cases = {
    Plain: { type: "text/plain", media: plain, body: value },
    Document: { type: "application/json", media: plain, body: value },
    Suffix: { type: families.Vendor, media: plain, body: value },
    Multipart: { type: "multipart/form-data", media: form, body: { v: value } },
    Form: { type: url, media: form, body: { v: value } },
    Params: { type: url, media: {}, body: new URLSearchParams({ v: value }) },
    Binary: {
      type: "application/octet-stream",
      media: file,
      body: new Blob([bytes]),
    },
    RawRange: { type: families.Vendor, media: {}, body: new Blob([bytes]) },
  };

  for (const [codec, { type, media, body }] of Object.entries(cases)) {
    for (const [charset, label] of Object.entries(charsets)) {
      const input = { Encode: { codec, charset } };
      const contentType = `${type}; note=";charset=bad"${label}`;
      const selected = { input, contentType, call: { body, contentType } };

      if (codec === "RawRange") {
        const blob = new Blob([bytes], { type: contentType });
        yield {
          requestBody: { required: true, content: { "application/*": {} } },
          calls: [
            selected,
            { input, contentType: blob.type, call: { body: blob } },
          ],
        };
        continue;
      }

      for (const [content, call] of [
        [{ [contentType]: media }, { body }],
        [{ [contentType]: media, "text/csv": {} }, selected.call],
        [{ [type]: media, "*/*": {} }, selected.call],
      ] as const) {
        yield {
          requestBody: { required: true, content },
          calls: [{ input, contentType, call }],
        };
      }
    }
  }
}

const payloads = new Map<string, string | { Tag: string }>([
  ["c3a9e6b0b4", "Text"],
  ["22c3a9e6b0b422", "Quoted"],
  [Buffer.from("v=%C3%A9%E6%B0%B4").toString("hex"), "Escaped"],
  ["00e9ff", "Octets"],
]);

for (const tag of Object.keys(declarations)) {
  payloads.set(Buffer.from(`"${tag}"`).toString("hex"), { Tag: tag });
}

async function observe(request: Request, index: number, contentType: string) {
  expect(request.url).toBe(`https://wire.test/op${index}`);
  const header = request.headers.get("Content-Type");
  assert(header !== null);

  if (header.startsWith("multipart/form-data;")) {
    assert.strictEqual(header.replace(/; boundary=[^;]+/u, ""), contentType);
    const list = await parts(request);
    assert.lengthOf(list, 1);
    const [part] = list;
    assert.isDefined(part);
    assert.deepStrictEqual(
      { ...part.headers },
      {
        "content-disposition": 'form-data; name="v"',
      }
    );
    assert.deepStrictEqual([...part.bytes], [195, 169, 230, 176, 180]);

    return "Field";
  }

  expect(header).toBe(contentType);
  const bytes = Buffer.from(await request.arrayBuffer()).toString("hex");
  const token = payloads.get(bytes);
  assert.isDefined(token, bytes);

  return token;
}

const initial = { input: "None", auth: false, sent: "None" };

describe("Request media selection", () => {
  it("checks literal content types against the same cases as Fetch in either declaration order", async () => {
    const paths: Raw = {};
    const calls: string[] = [];

    for (const reverse of [false, true]) {
      const operationId = reverse ? "reverse" : "forward";
      const { requestBody, calls: cases } = challengeOperation(reverse);

      paths[`/items/${operationId}`] = {
        post: {
          operationId,
          requestBody,
          responses: { 204: { description: "OK" } },
        },
      };

      for (const { input, call: argument } of cases) {
        const { reason, inspect } = selectionRejection(input.Select);
        const literal = JSON.stringify(argument);

        // An invalid content type makes the entire argument inadmissible.
        const rejection = inspect
          ? ([2322, '"body"'] as const)
          : ([2345, literal] as const);

        calls.push(
          clientCall(
            `items.${operationId}`,
            literal,
            reason === undefined ? undefined : rejection
          )
        );
      }
    }

    const result = await pets({ source: doc({ openapi: "3.2.1", paths }) });

    const issues = await consumerDiagnostics(
      result,
      `const client = api.createClient();\n${calls.join("\n")}`
    );

    expect(issues).toStrictEqual([]);
  });

  it.each(["3.0.4", ...schemaVersions] as const)(
    "uses only the most specific schema and preserves the representation in %s",
    async (version) => {
      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      const operations = [
        challengeOperation(false),
        challengeOperation(true),
        ...uploads(version === "3.0.4"),
      ];

      const send = await transport(version, operations);

      for (const [index, { calls }] of operations.entries()) {
        for (const { input, contentType, call } of calls) {
          const { reason, inspect } =
            "Select" in input
              ? selectionRejection(input.Select)
              : { reason: `Unsupported request charset for ${contentType}` };

          const { hooks, request } = await send(index, call, reason, inspect);

          const state = {
            input: { Some: input },
            auth: hooks === "authorize,fetch",
            sent: request
              ? { Some: await observe(request, index, contentType) }
              : "None",
          };

          trace.push(
            { action: "run", args: [input], state },
            { action: "reset", args: [], state: initial }
          );
        }
      }

      expect(trace).toHaveLength(1 + 2 * 668);
      await expect(checkAllTransitions("media", trace)).resolves.toBe(352);
    }
  );
});
