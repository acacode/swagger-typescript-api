import { describe, expect, it } from "vitest";

import openapi30 from "../../vendor/openapi/3.0.json" with { type: "json" };
import openapi31 from "../../vendor/openapi/3.1.json" with { type: "json" };
import { compileConsumer } from "../consumer.ts";
import { pets } from "../support.ts";
import { call } from "./client.ts";
import { checkAllTransitions, traceKey } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { transport, wireDocument } from "./transport.ts";

const text = { type: "string" };
const list = { type: "array", items: text };
const rgb = { type: "object", additionalProperties: { type: "integer" } };

function samples(legacy: boolean) {
  const nullable = legacy
    ? { ...text, nullable: true }
    : { type: ["string", "null"] };

  return {
    Blue: { schema: text, value: "blue" },
    Blank: { schema: nullable, value: "" },
    Colours: { schema: list, value: ["blue", "black", "brown"] },
    RGB: { schema: rgb, value: { R: 100, G: 200, B: 150 } },
    Missing: { schema: nullable },
    NullValue: { schema: nullable, value: null },
    EmptyList: { schema: list, value: [] },
    EmptyMap: { schema: rgb, value: {} },
    // Pre-escape form delimiters before reserved expansion (Appendix C).
    Special: { schema: text, value: '/?%2F%2b%23%26%3D%zz ^"' },
  };
}

const defaults = ["Path", "Header", "Query", "Cookie"] as const;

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
} as const;

const options = {
  Auto: {},
  Compact: { explode: false },
  Exploded: { explode: true },
  AllowEmpty: { allowEmptyValue: true },
  ForbidEmpty: { allowEmptyValue: false },
};

const media = {
  Json: "application/json",
  Vendor: "application/vnd.colour+json",
  Plain: "text/plain",
};

const inputs = {
  path: "path",
  header: "headers",
  query: "query",
  cookie: "cookies",
};

function row(
  rule: keyof typeof rules,
  mode: keyof typeof options | keyof typeof media,
  sample: keyof ReturnType<typeof samples>,
  required = true
) {
  return { rule, mode, sample, required };
}

function example(
  data: ReturnType<typeof row>,
  values: ReturnType<typeof samples>
) {
  const { rule, mode, sample, required } = data;
  const item = values[sample];
  const { schema } = item;
  const parameter = rules[rule];

  const body =
    mode === "Json" || mode === "Vendor" || mode === "Plain"
      ? { content: { [media[mode]]: { schema } } }
      : { schema, ...options[mode] };

  const field = inputs[parameter.in];

  return {
    data,
    operation: {
      suffix: parameter.in === "path" ? "{color}/end" : "",
      parameters: [{ ...parameter, name: "color", required, ...body }],
    },
    input: "value" in item ? { [field]: { color: item.value } } : {},
  };
}

const examples = ["Blue", "Blank", "Colours", "RGB"] as const;

function* styleRows() {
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
    for (const mode of ["Auto", "Compact", "Exploded"] as const) {
      for (const sample of examples) {
        yield row(rule, mode, sample);
      }
    }
  }

  for (const rule of ["Pipe", "Space"] as const) {
    for (const mode of ["Auto", "Compact"] as const) {
      yield row(rule, mode, "Colours");
      yield row(rule, mode, "RGB");
    }
  }

  yield row("Deep", "Exploded", "RGB");

  for (const rule of ["Path", "Header", "Query", "Reserved"] as const) {
    yield row(rule, "Auto", "Special");
  }
}

function* rows() {
  yield* styleRows();

  const empty = ["Missing", "NullValue", "EmptyList", "EmptyMap"] as const;

  for (const rule of defaults) {
    for (const sample of empty) {
      yield row(rule, "Auto", sample);

      if (rule !== "Path") {
        yield row(rule, "Auto", sample, false);
      }
    }

    for (const sample of [...examples, ...empty]) {
      yield row(rule, "Json", sample);
    }

    yield row(rule, "Vendor", "Special");
    yield row(rule, "Plain", "Special");
    yield row(rule, "Plain", "Blank");
    yield row(rule, "Plain", "NullValue");
    yield row(rule, "Plain", "Missing");

    if (rule !== "Path") {
      yield row(rule, "Plain", "NullValue", false);
      yield row(rule, "Plain", "Missing", false);
      yield row(rule, "Json", "NullValue", false);
      yield row(rule, "Json", "Missing", false);
    }
  }

  // Exercise the full +json sample set once, and its escaping at every location.
  for (const sample of [...examples, ...empty]) {
    yield row("Query", "Vendor", sample);
  }

  // The client omits missing values even when allowEmptyValue permits a blank.
  for (const mode of ["AllowEmpty", "ForbidEmpty"] as const) {
    yield row("Query", mode, "Blank", false);
    yield row("Query", mode, "Missing", false);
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
    Encoded: "%2F%3F%252F%252b%2523%2526%253D%25zz%20%5E%22/end",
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
    Encoded: "?color=%2F%3F%252F%252b%2523%2526%253D%25zz%20%5E%22",
    Expanded: "?color=/?%2F%2b%23%26%3D%25zz%20%5E%22",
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
};

const encodedJson = {
  Blank: "%22%22",
  Blue: "%22blue%22",
  Colours: "%5B%22blue%22%2C%22black%22%2C%22brown%22%5D",
  RGB: "%7B%22R%22%3A100%2C%22G%22%3A200%2C%22B%22%3A150%7D",
  EmptyList: "%5B%5D",
  EmptyMap: "%7B%7D",
  NullValue: "null",
  Special: "%22%2F%3F%252F%252b%2523%2526%253D%25zz%20%5E%5C%22%22",
};

const rawJson = {
  Blank: '""',
  Blue: '"blue"',
  Colours: '["blue","black","brown"]',
  RGB: '{"R":100,"G":200,"B":150}',
  EmptyList: "[]",
  EmptyMap: "{}",
  NullValue: "null",
  Special: '"/?%2F%2b%23%26%3D%zz ^\\""',
};

const headers = {
  EmptyText: "",
  Scalar: "blue",
  Joined: "blue,black,brown",
  Fields: "R,100,G,200,B,150",
  Pairs: "R=100,G=200,B=150",
  Raw: '/?%2F%2b%23%26%3D%zz ^"',
};

// The hook receives separate values. The application owns the Cookie header.
const cookies = {
  EmptyText: { color: "" },
  Scalar: { color: "blue" },
  Joined: { color: "blue,black,brown" },
  Fields: { color: "R,100,G,200,B,150" },
  Raw: { color: '/?%2F%2b%23%26%3D%zz ^"' },
  Repeated: { color: ["blue", "black", "brown"] },
  Pairs: { R: "100", G: "200", B: "150" },
};

function dictionary<T>(
  style: string,
  values: Record<string, T>,
  capture: (value: T) => readonly unknown[],
  kind: "Rendered" | "Document" = "Rendered"
) {
  return Object.entries(values).map(
    ([token, value]) =>
      [traceKey(capture(value)), { [kind]: [style, token] }] as const
  );
}

const tokens = new Map<string, object | string>([
  [traceKey(["", {}, {}]), "Absent"],
  ...Object.entries(addresses).flatMap(([style, values]) =>
    dictionary(style, values, (suffix) => [suffix, {}, {}])
  ),
  ...dictionary(
    "Path",
    encodedJson,
    (value) => [`${value}/end`, {}, {}],
    "Document"
  ),
  ...dictionary(
    "Query",
    encodedJson,
    (value) => [`?color=${value}`, {}, {}],
    "Document"
  ),
  ...dictionary("Header", rawJson, (color) => ["", { color }, {}], "Document"),
  ...dictionary("Cookie", rawJson, (color) => ["", {}, { color }], "Document"),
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

const versions = ["3.0.4", "3.1.2"] as const;

function parameterCases(version: (typeof versions)[number]) {
  const fixtures = samples(version === "3.0.4");

  return [...rows()].map((data) => example(data, fixtures));
}

// These concrete inputs have a statically visible shape. JSON carries empty
// collections and null as values, whereas a style must expand to a field.
function rejectsLiteral({ required, mode, sample }: ReturnType<typeof row>) {
  if (mode === "Json" || mode === "Vendor") {
    return required && sample === "Missing";
  }

  return (
    required &&
    ["Missing", "NullValue", "EmptyList", "EmptyMap"].includes(sample)
  );
}

describe("generated parameter serialisation", () => {
  it("covers the styles for every location in both OpenAPI schemas", () => {
    const styles = openapi31.$defs.parameter.dependentSchemas.schema.$defs;

    for (const name of defaults) {
      const location = rules[name].in;
      const v30 = openapi30.definitions[`${name}Parameter`].properties.style;
      const v31 = styles[`styles-for-${location}`].then.properties.style;

      const actual = Object.values(rules)
        .flatMap((rule) =>
          rule.in === location && "style" in rule ? [rule.style] : []
        )
        .toSorted();

      expect(actual).toStrictEqual(v30.enum.toSorted());
      expect(actual).toStrictEqual(
        "enum" in v31 ? v31.enum.toSorted() : [v31.const]
      );
    }
  });

  it.each(versions)(
    "checks every modelled parameter at the call site in OpenAPI %s",
    { timeout: 60_000 },
    async (version) => {
      const cases = parameterCases(version);
      expect(cases).toHaveLength(237);

      const source = wireDocument(
        version,
        cases.map(({ operation }) => operation)
      );

      const calls = ["const client = api.createClient();"];

      for (const [index, { data, input }] of cases.entries()) {
        const rejection =
          data.sample === "Missing"
            ? ([2741, "{}"] as const)
            : ([2322, '"color"'] as const);

        calls.push(
          call(
            `wire.op${index}`,
            JSON.stringify(input),
            rejectsLiteral(data) ? rejection : undefined
          )
        );
      }

      await compileConsumer(await pets({ source }), calls.join("\n"));
    }
  );

  it.each(versions)(
    "checks every modelled expansion and reset in OpenAPI %s",
    { timeout: 60_000 },
    async (version) => {
      const cases = parameterCases(version);
      expect(new Set(cases.map(({ data }) => data.rule)).size).toBe(14);

      const send = await transport(
        version,
        cases.map(({ operation }) => operation)
      );

      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      const unknown: string[] = [];

      for (const [index, { data, input }] of cases.entries()) {
        const {
          request,
          hooks,
          cookies: values,
        } = await send(
          index,
          input,
          `Missing ${rules[data.rule].in} parameter color`
        );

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

        expect(state.hooks === "Rejected").toBe(rejectsLiteral(data));

        trace.push(
          { action: "run", args: [data], state },
          { action: "reset", args: [], state: initial }
        );
      }

      expect(unknown).toStrictEqual([]);
      await expect(checkAllTransitions("parameters", trace)).resolves.toBe(474);
    }
  );
});
