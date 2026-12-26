import type { MultipartPart } from "@remix-run/multipart-parser";
import { assert, describe, expect, it } from "vitest";

import { schemaVersions } from "../support.ts";
import { call } from "./client.ts";
import { validationIssues, invalidType, objectUnion } from "./issues.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { parts, transport } from "./transport.ts";

const plain = "text/plain";
const json = "application/json";

const encodings = {
  Plain: { encoding: { x: { contentType: plain } } },
  Json: { encoding: { x: { contentType: json } } },
  Default: {},
};

const flags = { Off: { flag: false }, On: { flag: true }, Missing: {} };

function examples() {
  return Object.entries(encodings).flatMap(([encoding, options]) =>
    [true, false].flatMap((rawThen) =>
      [false, true].map((repeated) => ({
        encoding,
        options,
        rawThen,
        repeated,
      }))
    )
  );
}

type Pattern = "neither" | "then" | "else";

function operation(
  { rawThen, repeated, options }: ReturnType<typeof examples>[number],
  pattern: Pattern
) {
  function branch(key: "then" | "else", raw: boolean) {
    const items = raw ? {} : { type: "string" };
    const x = repeated ? { type: "array", items } : items;

    const declaration =
      key === pattern
        ? { patternProperties: { "^x$": x } }
        : { properties: { x } };

    return { [key]: declaration };
  }

  const schema = {
    type: "object",
    properties: { flag: { type: "boolean" } },
    required: ["x", "flag"],
    if: { properties: { flag: { const: true } } },
    ...branch("then", rawThen),
    ...branch("else", !rawThen),
  };

  const media = { schema, ...options };

  return {
    requestBody: { required: true, content: { "multipart/form-data": media } },
  };
}

// Both uploads contain valid JSON. Spaces in the File and the trailing
// newline in the Blob distinguish their original octets from re-encoding.
const first = new File(["[ 2 ]"], "x.bin");
const second = new Blob(["false\n"]);

function samples(repeated: boolean) {
  return {
    Text: { x: repeated ? ["hi", "bye"] : "hi" },
    Bytes: { x: repeated ? [first, second] : first },
    Omitted: {},
  };
}

function consumer(cases: ReturnType<typeof examples>, pattern: Pattern) {
  const missing = pattern === "neither" ? 2741 : 2322;
  const calls = [];

  for (const [index, { rawThen, repeated }] of cases.entries()) {
    const method = `wire.op${index}`;

    const file = repeated
      ? "[new File([], 'x'), new Blob()]"
      : "new File([], 'x')";

    const text = repeated ? '["hi", "bye"]' : '"hi"';
    calls.push(
      call(method, `{body: {flag: ${rawThen}, x: ${file}}}`),
      call(method, `{body: {flag: ${!rawThen}, x: ${text}}}`),
      call(method, `{body: {flag: ${rawThen}}}`, [missing, "body"]),
      call(method, `{body: {x: ${rawThen ? file : text}}}`, [missing, "body"]),
      call(method, `{body: {flag: 1, x: ${text}}}`, [2322, "flag"])
    );
  }

  return calls.join("\n");
}

function inspect(
  flag: string,
  value: string,
  rawThen: boolean,
  repeated: boolean
) {
  const issues = flag === "Missing" ? [invalidType("boolean", "flag")] : [];

  // The guard uses properties without required, so a missing flag matches.
  const raw = flag === "Off" ? !rawThen : rawThen;

  if (value === "Omitted") {
    issues.push(invalidType("nonoptional", "x"));
  } else if (raw !== (value === "Bytes")) {
    const expected = raw ? "Blob" : "string";

    const fields = repeated
      ? [invalidType(expected, "x", 0), invalidType(expected, "x", 1)]
      : [invalidType(expected, "x")];

    issues.push(objectUnion(...fields));
  }

  return validationIssues(...issues);
}

const mediaTypes = new Map([
  [undefined, "Absent"],
  [plain, "TextPlain"],
  [json, "ApplicationJson"],
  ["application/octet-stream", "Octets"],
]);

const payloads = new Map([
  ["true", "Enabled"],
  ["false", "Disabled"],
  ["hi", "Hi"],
  ["bye", "Bye"],
  ['"hi"', "QuotedHi"],
  ['"bye"', "QuotedBye"],
  ["[ 2 ]", "File"],
  ["false\n", "Blob"],
]);

function disposition(payload: string) {
  switch (payload) {
    case "Enabled":
    case "Disabled": {
      return 'form-data; name="flag"';
    }

    case "File": {
      return 'form-data; name="x"; filename="x.bin"';
    }

    case "Blob": {
      return 'form-data; name="x"; filename="blob"';
    }

    default: {
      return 'form-data; name="x"';
    }
  }
}

function observe({ headers, bytes }: MultipartPart) {
  // Latin-1 is a one-to-one view of the raw bytes in these ASCII samples.
  const value = Buffer.from(bytes).toString("latin1");
  const payload = payloads.get(value);
  const header = headers["content-type"];
  const media = mediaTypes.get(header);
  assert.isDefined(payload, value);
  assert.isDefined(media, header);

  expect({ ...headers }).toStrictEqual({
    "content-disposition": disposition(payload),
    ...(header !== undefined && { "content-type": header }),
  });

  return [payload, media];
}

const initial = { input: "None", sent: false, parts: [] };

describe.each(schemaVersions)("Multipart alternatives in %s", (openapi) => {
  it.each(["neither", "else", "then"] as const)(
    "preserves the active field representation (pattern branch = %s)",
    { timeout: 60_000 },
    async (pattern) => {
      const cases = examples();

      const send = await transport(
        openapi,
        cases.map((entry) => operation(entry, pattern)),
        consumer(cases, pattern)
      );

      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      for (const [index, { rawThen, encoding, repeated }] of cases.entries()) {
        for (const [flag, guard] of Object.entries(flags)) {
          for (const [value, field] of Object.entries(samples(repeated))) {
            const input = { rawThen, encoding, repeated, flag, value };

            const body = { ...guard, ...field };

            const { request, hooks } = await send(
              index,
              { body },
              "Invalid request body",
              inspect(flag, value, rawThen, repeated)
            );

            expect(hooks).toBe(request ? "authorize,fetch" : "");
            const fields = request ? await parts(request) : [];

            const state = {
              input: { Some: input },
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

      expect(trace).toHaveLength(217);
      await expect(checkAllTransitions("variants", trace)).resolves.toBe(216);
    }
  );
});
