import { assert, describe, expect, it } from "vitest";
import * as z from "zod/mini";

import { call } from "./client.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { modelTransport } from "./transport.ts";

const targets = [
  ["Simple", "path", "simple", "path"],
  ["Matrix", "path", "matrix", "path"],
  ["Label", "path", "label", "path"],
  ["Header", "header", "simple", "headers"],
  ["Query", "query", "form", "query"],
  ["Cookie", "cookie", "form", "cookies"],
] as const;

const sibling = "t&☃";

function members(key: string, text: string) {
  return Object.entries({
    Missing: {},
    NullValue: { [key]: null },
    Blank: { [key]: "" },
    Text: { [key]: text },
  });
}

const pairs = members("a+", "x/y").flatMap(([a, first]) =>
  members("b", "z%2F").map(([b, second]) => ({
    a,
    b,
    v: { ...first, ...second },
  }))
);

function operations(version: string) {
  const nullable =
    version === "3.0.4"
      ? { type: "string", nullable: true }
      : { type: ["string", "null"] };

  const schema = {
    type: "object",
    properties: { "a+": nullable, b: nullable },
  };

  const list = { type: "array", items: { type: "string" } };

  return targets.flatMap(([target, location, style, group]) =>
    [false, true].map((explode) => ({
      target,
      group,
      explode,
      suffix: location === "path" ? "/{v}/p{v}/end" : "",
      parameters: [
        { in: "query", name: "skip", schema },
        {
          in: location,
          name: "v",
          required: location === "path",
          schema,
          style,
          explode,
        },
        { in: "query", name: sibling, schema: list, allowReserved: true },
      ],
    }))
  );
}

function rejection(v: (typeof pairs)[number]["v"], group: string) {
  const member = Object.entries(v).find(([, value]) => value === null);

  if (member) {
    return `Cannot encode null in ${member[0]} without JSON`;
  }

  return group === "path" ? "Missing path parameter v" : undefined;
}

const syntax = new Map([
  ["v", "Variable"],
  ["b", "KeyB"],
  [",", "Comma"],
  [".", "Dot"],
  [";", "Semicolon"],
  ["=", "Equals"],
]);

const uri = new Map([
  ...syntax,
  ["a%2B", "KeyA"],
  ["x%2Fy", "TextA"],
  ["z%252F", "TextB"],
]);

const raw = new Map([
  ...syntax,
  ["a+", "KeyA"],
  ["x/y", "TextA"],
  ["z%2F", "TextB"],
]);

// Keep delimiters separate, including the ones preceding an empty string.
function scan(value: string, alphabet: Map<string, string>) {
  return value
    .split(/(?<delimiter>[,.;=])/u)
    .filter(Boolean)
    .map((piece) => {
      const token = alphabet.get(piece);
      assert.isDefined(token, `Unexpected ${piece} in ${value}`);

      return token;
    });
}

function observe(
  index: number,
  request: Request,
  cookies: [string, unknown][]
) {
  const wire: string[] = [];
  const base = `https://wire.test/op${index}`;
  const suffix = request.url.slice(base.length);
  const start = suffix.indexOf("?");
  const path = suffix.slice(0, start);
  expect(request.url.startsWith(base)).toBeTruthy();
  expect(start).toBeGreaterThanOrEqual(0);
  expect(request.body).toBeNull();

  if (path) {
    const [, segment] = path.split("/");
    assert.isDefined(segment);
    assert.strictEqual(path, `/${segment}/p${segment}/end`);
    wire.push("PathValue", ...scan(segment, uri));
  }

  // An omitted first parameter must leave no field. Keep both repeated siblings.
  const fields = suffix.slice(start + 1).split("&");
  expect(fields.splice(-2)).toStrictEqual([
    "t%26%E2%98%83=/?%2b%25zz%2B%26%3D",
    "t%26%E2%98%83=",
  ]);

  for (const field of fields) {
    wire.push("QueryField", ...scan(field, uri));
  }

  for (const [name, value] of request.headers) {
    if (name !== "x-auth") {
      assert.strictEqual(name, "v");
      wire.push("HeaderValue", ...scan(value, raw));
    }
  }

  for (const [key, value] of cookies) {
    const text = z.string().parse(value);
    wire.push("CookieField", ...scan(key, raw), "Equals", ...scan(text, raw));
  }

  return wire;
}

const initial = { input: "None", hooks: "Idle", wire: [] };

const effects = new Map([
  ["", "Rejected"],
  ["authorize,fetch", "Sent"],
  ["authorize,cookies,fetch", "WithCookies"],
]);

describe("object parameter members", () => {
  it.each(["3.0.4", "3.1.2"] as const)(
    "checks every pair of member values in OpenAPI %s",
    { timeout: 60_000 },
    async (version) => {
      const cases = operations(version);
      const { send, check } = await modelTransport(version, cases);
      const calls = [];

      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      for (const [index, { target, group, explode }] of cases.entries()) {
        for (const { a, b, v } of pairs) {
          const input = { target, explode, a, b };
          const query = { skip: {}, [sibling]: ["/?%2b%zz+&=", ""] };

          const args =
            group === "query"
              ? { query: { ...query, v } }
              : { query, [group]: { v } };

          const { request, hooks, cookies } = await send(
            index,
            args,
            rejection(v, group)
          );

          const wire = request
            ? observe(index, request, Object.entries(cookies ?? {}))
            : [];

          calls.push(
            call(
              `wire.op${index}`,
              JSON.stringify(args),
              a === "NullValue" ? [2322, '"a+"'] : undefined,
              b === "NullValue" ? [2322, '"b"'] : undefined,
              group === "path" && a === "Missing" && b === "Missing"
                ? [2322, '"v"']
                : undefined
            )
          );

          const state = {
            input: { Some: input },
            hooks: effects.get(hooks),
            wire,
          };

          trace.push(
            { action: "run", args: [input], state },
            { action: "reset", args: [], state: initial }
          );
        }
      }

      expect(trace).toHaveLength(1 + 2 * 192);
      await expect(checkAllTransitions("members", trace)).resolves.toBe(384);
      await check(calls.join("\n"));
    }
  );
});
