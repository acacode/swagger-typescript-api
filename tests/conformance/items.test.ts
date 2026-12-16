import { assert, describe, expect, it, vi } from "vitest";

import type { JsonValue } from "../../src/ir.ts";
import { call, partLiteral } from "./client.ts";
import { validationIssues, invalidType } from "./issues.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { parts, transport } from "./transport.ts";

const targets = ["Query", "UrlEncoded", "Multipart"] as const;

type Target = (typeof targets)[number];

type Layout = "Repeated" | "Rows" | "Joined" | "Files";

type Version = Parameters<typeof transport>[0];

const url = "application/x-www-form-urlencoded";
const multipart = "multipart/form-data";
const text = { type: "string" };

function examples(version: Version) {
  return targets.flatMap((target) => {
    const layouts: Layout[] = ["Repeated"];
    const overrides: (JsonValue | undefined)[] = [undefined];

    if (version === "2.0") {
      layouts.push("Rows");
    } else {
      if (target !== "Multipart" || version === "3.1.2") {
        layouts.push("Joined");
      }

      if (target === "Multipart") {
        layouts.push("Files");
      }

      // OAS Parameter Object, Style Examples. Array expansion is the same
      // under unconstrained schemas. Requiring own indices is a client policy.
      if (target === "Query") {
        overrides.push({});

        if (version === "3.1.2") {
          overrides.push(true);
        }
      }
    }

    return layouts.flatMap((layout) =>
      overrides.map((querySchema) => ({ target, layout, querySchema }))
    );
  });
}

function operation(
  version: Version,
  { target, layout, querySchema }: ReturnType<typeof examples>[number]
) {
  const query = target === "Query";
  const media = target === "Multipart" ? multipart : url;

  const parameter = {
    name: "v",
    required: true,
    in: query ? "query" : "formData",
  };

  if (version === "2.0") {
    const row = { type: "array", items: text, collectionFormat: "pipes" };
    const items = layout === "Rows" ? row : text;
    const list = { type: "array", items, collectionFormat: "multi" };
    const parameters = [{ ...parameter, ...list }];

    return { parameters, ...(!query && { consumes: [media] }) };
  }

  const file = version === "3.0.4" ? { ...text, format: "binary" } : {};
  const list = { type: "array", items: layout === "Files" ? file : text };
  const style = { style: "form", explode: false };

  if (query) {
    const options = layout === "Joined" ? style : {};
    const schema = querySchema ?? list;

    return { parameters: [{ ...parameter, schema, ...options }] };
  }

  const schema = { type: "object", required: ["v"], properties: { v: list } };
  const encoding = layout === "Joined" ? { v: style } : {};
  const content = { [media]: { schema, encoding } };

  return { requestBody: { required: true, content } };
}

function dense(files: boolean) {
  // The first text value is present but empty. It must produce its own field.
  const first = files ? new File([Uint8Array.of(0, 255)], "a.bin") : "";
  const second = files ? new File([Uint8Array.of(1, 254)], "b.bin") : "b";

  return [first, second] as const;
}

function samples(files: boolean, validated: boolean) {
  const [first, second] = dense(files);
  const hole: (string | File)[] = [];
  hole[1] = second;
  const inherited: (string | File)[] = [];
  inherited[1] = second;
  Object.setPrototypeOf(inherited, [first]);
  assert.isFalse(Object.hasOwn(inherited, "0"));
  assert.strictEqual(inherited[0], first);

  const get = vi
    .fn<() => string | File | undefined>()
    .mockReturnValueOnce(first);

  const iterate = (...values: (string | File)[]) =>
    Object.assign([first, second], {
      [Symbol.iterator]: () => values.values(),
    });

  return {
    Dense: [first, second],
    Inherited: inherited,
    Hole: hole,
    Undefined: [undefined, second],
    // Only a validated input can lose a value between validation and expansion.
    ...(validated && {
      Lost: Object.defineProperty([first, second], 0, { get }),
    }),
    EmptyIterator: iterate(),
    ReplacementIterator: iterate(second),
  };
}

// A typed list rejects holes and undefined items at validation. Inherited
// and disappearing values pass validation but fail the own-index check.
function rejection(
  target: Target,
  layout: Layout,
  sample: string,
  validated: boolean
) {
  const missing = sample === "Hole" || sample === "Undefined";

  if (validated && missing) {
    const query = target === "Query";
    const indices = layout === "Rows" ? [0, 0] : [0];
    const path = query ? indices : ["v", ...indices];
    const type = layout === "Files" ? "Blob" : "string";

    return {
      reason: query ? "Invalid query parameter v" : "Invalid request body",
      inspect: validationIssues(invalidType(type, ...path)),
    };
  }

  return missing || sample === "Inherited" || sample === "Lost"
    ? { reason: "Missing array item for v" }
    : {};
}

// Invert complete wire fields, keeping the two file identities distinct.
const fields = new Map([
  ["v=", "Blank"],
  ["v=b", "B"],
  ["v=c", "C"],
  ["v=,b", "JoinedAB"],
  ["v=|b", "RowAB"],
  ["v=%7Cb", "EscapedRowAB"],
  ["a.bin:00ff", "FirstFile"],
  ["b.bin:01fe", "SecondFile"],
]);

function token(field: string) {
  const value = fields.get(field);
  assert.isDefined(value, field);

  return value;
}

async function observe(request: Request, target: Target, index: number) {
  const base = `https://wire.test/op${index}`;
  const type = request.headers.get("Content-Type");

  if (target === "Query") {
    assert.isNull(request.body);
    assert.isNull(type);
    assert.isTrue(request.url.startsWith(`${base}?`));

    return request.url
      .slice(base.length + 1)
      .split("&")
      .map(token);
  }

  expect(request.url).toBe(base);

  if (target === "UrlEncoded") {
    assert.strictEqual(type, url);

    return Buffer.from(await request.arrayBuffer())
      .toString("latin1")
      .split("&")
      .map(token);
  }

  const entries = await parts(request);

  return entries.map(({ bytes, headers, filename }) => {
    const disposition = 'form-data; name="v"';
    const data = Buffer.from(bytes);

    if (filename === undefined) {
      assert.deepStrictEqual(
        { ...headers },
        { "content-disposition": disposition }
      );

      return token(`v=${data.toString("latin1")}`);
    }

    expect({ ...headers }).toStrictEqual({
      "content-disposition": `${disposition}; filename="${filename}"`,
      "content-type": "application/octet-stream",
    });

    return token(`${filename}:${data.toString("hex")}`);
  });
}

const initial = { input: "None", hooks: "Idle", fields: [] };

function consumer(cases: ReturnType<typeof examples>) {
  const calls = [];

  for (const [index, { target, layout, querySchema }] of cases.entries()) {
    const method = `wire.op${index}`;
    const group = target === "Query" ? "query" : "body";
    const values = dense(layout === "Files");

    const input = (items: string) => {
      const v = layout === "Rows" ? `[${items}, ["c"]]` : items;

      return `{${group}: {v: ${v}}}`;
    };

    calls.push(
      call(method, input(partLiteral([...values]))),
      call(method, input("[undefined]"), [
        2322,
        querySchema === undefined ? "undefined" : "v",
      ]),
      call(method, input("[,]"), [2322, layout === "Rows" ? "[,]" : "v"]),
      call(method, `{${group}: {v: []}}`, [2322, "v"])
    );
  }

  return calls.join("\n");
}

async function record(version: Version, trace: Observation[]) {
  const cases = examples(version);

  const send = await transport(
    version,
    cases.map((example) => operation(version, example)),
    consumer(cases)
  );

  for (const [index, { target, layout, querySchema }] of cases.entries()) {
    const validated = querySchema === undefined;
    const arrays = samples(layout === "Files", validated);

    for (const [sample, values] of Object.entries(arrays)) {
      const v = layout === "Rows" ? [values, ["c"]] : values;
      const { reason, inspect } = rejection(target, layout, sample, validated);

      const { hooks, request } = await send(
        index,
        target === "Query" ? { query: { v } } : { body: { v } },
        reason,
        inspect
      );

      const input = { target, layout, sample };

      const state = {
        input: { Some: input },
        hooks: hooks === "authorize,fetch" ? "AuthorizeFetch" : "Rejected",
        fields: request ? await observe(request, target, index) : [],
      };

      trace.push(
        { action: "run", args: [input], state },
        { action: "reset", args: [], state: initial }
      );
    }
  }
}

describe("Array item projection", () => {
  it(
    "serialises own indexed values and rejects missing members before authorisation",
    { timeout: 60_000 },
    async () => {
      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      for (const version of ["2.0", "3.0.4", "3.1.2"] as const) {
        await record(version, trace);
      }

      expect(trace).toHaveLength(339);
      await expect(checkAllTransitions("items", trace)).resolves.toBe(140);
    }
  );
});
