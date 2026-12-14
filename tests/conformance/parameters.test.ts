import { describe, expect, it } from "vitest";

import { checkAllTransitions, traceKey } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { transport } from "./transport.ts";

const text = { type: "string" };
const list = { type: "array", items: text };
const rgb = { type: "object", additionalProperties: { type: "integer" } };

const samples = {
  Blue: { schema: text, value: "blue" },
  Blank: { schema: text, value: "" },
  Colours: { schema: list, value: ["blue", "black", "brown"] },
  RGB: { schema: rgb, value: { R: 100, G: 200, B: 150 } },
  Missing: { schema: text, value: null },
  EmptyList: { schema: list, value: [] },
  EmptyMap: { schema: rgb, value: {} },
  // Pre-escape form delimiters before reserved expansion (Appendix C).
  Special: { schema: text, value: "/?%2F%2b%23%26%3D%zz ^" },
};

const rules = {
  Path: { in: "path" },
  Header: { in: "header" },
  Query: { in: "query" },
  Cookie: { in: "cookie" },
  SimplePath: { in: "path", style: "simple" },
  SimpleHeader: { in: "header", style: "simple" },
  Matrix: { in: "path", style: "matrix" },
  Label: { in: "path", style: "label" },
  FormQuery: { in: "query", style: "form" },
  FormCookie: { in: "cookie", style: "form" },
  Pipe: { in: "query", style: "pipeDelimited" },
  Space: { in: "query", style: "spaceDelimited" },
  Deep: { in: "query", style: "deepObject" },
  Reserved: { in: "query", allowReserved: true },
  Json: { in: "query" },
} as const;

const flags = {
  Auto: {},
  Compact: { explode: false },
  Exploded: { explode: true },
};

const inputs = {
  path: "path",
  header: "headers",
  query: "query",
  cookie: "cookies",
};

function row(
  rule: keyof typeof rules,
  flag: keyof typeof flags,
  sample: keyof typeof samples,
  required = true
) {
  const { schema, value } = samples[sample];
  const parameter = rules[rule];

  const body =
    rule === "Json"
      ? { content: { "application/json": { schema } } }
      : { schema };

  const field = inputs[parameter.in];

  return {
    data: { rule, flag, sample, required },
    operation: {
      suffix: parameter.in === "path" ? "{color}/end" : "",
      parameters: [
        { ...parameter, ...flags[flag], name: "color", required, ...body },
      ],
    },
    input: value === null ? {} : { [field]: { color: value } },
  };
}

function* rows() {
  const examples = ["Blue", "Blank", "Colours", "RGB"] as const;
  const defaults = ["Path", "Header", "Query", "Cookie"] as const;

  const styles = [
    ...defaults,
    "SimplePath",
    "SimpleHeader",
    "Matrix",
    "Label",
    "FormQuery",
    "FormCookie",
  ] as const;

  for (const rule of styles) {
    for (const flag of ["Auto", "Compact", "Exploded"] as const) {
      for (const sample of examples) {
        yield row(rule, flag, sample);
      }
    }
  }

  for (const rule of ["Pipe", "Space"] as const) {
    for (const flag of ["Auto", "Compact"] as const) {
      yield row(rule, flag, "Colours");
      yield row(rule, flag, "RGB");
    }
  }

  yield row("Deep", "Exploded", "RGB");

  for (const rule of defaults) {
    for (const sample of ["Missing", "EmptyList", "EmptyMap"] as const) {
      yield row(rule, "Auto", sample);

      if (rule !== "Path") {
        yield row(rule, "Auto", sample, false);
      }
    }
  }

  for (const rule of ["Path", "Header", "Query", "Reserved"] as const) {
    yield row(rule, "Auto", "Special");
  }

  for (const sample of [...examples, "EmptyList", "EmptyMap"] as const) {
    yield row("Json", "Auto", sample);
  }
}

// OAS 3.0.4 and 3.1.2, Parameter Object, Style Examples and Appendices C–E.
// Index whole observations so extra fields and misplaced values also fail.
const addresses = {
  Path: {
    EmptyText: "/end",
    Scalar: "blue/end",
    Joined: "blue,black,brown/end",
    Fields: "R,100,G,200,B,150/end",
    Pairs: "R=100,G=200,B=150/end",
    Encoded: "%2F%3F%252F%252b%2523%2526%253D%25zz%20%5E/end",
  },
  Matrix: {
    EmptyText: ";color/end",
    Scalar: ";color=blue/end",
    Joined: ";color=blue,black,brown/end",
    Fields: ";color=R,100,G,200,B,150/end",
    Repeated: ";color=blue;color=black;color=brown/end",
    Pairs: ";R=100;G=200;B=150/end",
  },
  Label: {
    EmptyText: "./end",
    Scalar: ".blue/end",
    Joined: ".blue,black,brown/end",
    Fields: ".R,100,G,200,B,150/end",
    Repeated: ".blue.black.brown/end",
    Pairs: ".R=100.G=200.B=150/end",
  },
  Query: {
    EmptyText: "?color=",
    Scalar: "?color=blue",
    Joined: "?color=blue,black,brown",
    Fields: "?color=R,100,G,200,B,150",
    Repeated: "?color=blue&color=black&color=brown",
    Pairs: "?R=100&G=200&B=150",
    Encoded: "?color=%2F%3F%252F%252b%2523%2526%253D%25zz%20%5E",
    Expanded: "?color=/?%2F%2b%23%26%3D%25zz%20%5E",
  },
  Space: {
    Joined: "?color=blue%20black%20brown",
    Fields: "?color=R%20100%20G%20200%20B%20150",
  },
  Pipe: {
    Joined: "?color=blue%7Cblack%7Cbrown",
    Fields: "?color=R%7C100%7CG%7C200%7CB%7C150",
  },
  Deep: { Pairs: "?color%5BR%5D=100&color%5BG%5D=200&color%5BB%5D=150" },
  Json: {
    EmptyText: "?color=%22%22",
    Scalar: "?color=%22blue%22",
    Joined: "?color=%5B%22blue%22%2C%22black%22%2C%22brown%22%5D",
    Fields: "?color=%7B%22R%22%3A100%2C%22G%22%3A200%2C%22B%22%3A150%7D",
    NoItems: "?color=%5B%5D",
    NoKeys: "?color=%7B%7D",
  },
};

const headers = {
  EmptyText: "",
  Scalar: "blue",
  Joined: "blue,black,brown",
  Fields: "R,100,G,200,B,150",
  Pairs: "R=100,G=200,B=150",
  Raw: "/?%2F%2b%23%26%3D%zz ^",
};

// The hook receives separate values. The application owns the Cookie header.
const cookies = {
  EmptyText: { color: "" },
  Scalar: { color: "blue" },
  Joined: { color: "blue,black,brown" },
  Fields: { color: "R,100,G,200,B,150" },
  Repeated: { color: ["blue", "black", "brown"] },
  Pairs: { R: "100", G: "200", B: "150" },
};

function dictionary<T>(
  style: string,
  values: Record<string, T>,
  capture: (value: T) => object
) {
  return Object.entries(values).map(
    ([token, value]) =>
      [traceKey(capture(value)), { Rendered: [style, token] }] as const
  );
}

const tokens = new Map<string, object | string>([
  [traceKey(["", {}, {}]), "Absent"],
  ...Object.entries(addresses).flatMap(([style, values]) =>
    dictionary(style, values, (suffix) => [suffix, {}, {}])
  ),
  ...dictionary("Header", headers, (color) => ["", { color }, {}]),
  ...dictionary("Cookie", cookies, (values) => ["", {}, values]),
]);

function requestFields(index: number, request: Request) {
  const prefix = `https://wire.test/op${index}`;
  expect(request.url.slice(0, prefix.length)).toBe(prefix);

  const fields = Object.fromEntries(request.headers);
  delete fields["x-auth"];

  return [request.url.slice(prefix.length), fields] as const;
}

const initial = { input: "None", hooks: "Idle", wire: "Absent" };

const effects = new Map([
  ["", "Rejected"],
  ["authorize,fetch", "Sent"],
  ["authorize,cookies,fetch", "WithCookies"],
]);

describe("generated parameter serialisation", () => {
  it.each(["3.0.4", "3.1.2"] as const)(
    "checks every modelled expansion and reset in OpenAPI %s",
    async (version) => {
      const cases = [...rows()];
      expect(new Set(cases.map(({ data }) => data.rule)).size).toBe(15);
      expect(cases).toHaveLength(160);

      const send = await transport(
        version,
        cases.map(({ operation }) => operation)
      );

      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      const unknown: string[] = [];

      for (const [index, { data, input }] of cases.entries()) {
        const { request, hooks, cookies: values } = await send(index, input);

        const key =
          request && traceKey([...requestFields(index, request), values ?? {}]);

        const wire = key === undefined ? "Absent" : tokens.get(key);

        if (wire === undefined) {
          unknown.push(`${JSON.stringify(data)} => ${key}`);
        }

        const state = {
          input: { Some: data },
          hooks: effects.get(hooks),
          wire,
        };

        trace.push(
          { action: "run", args: [data], state },
          { action: "reset", args: [], state: initial }
        );
      }

      expect(unknown).toStrictEqual([]);
      await expect(checkAllTransitions("parameters", trace)).resolves.toBe(320);
    }
  );
});
