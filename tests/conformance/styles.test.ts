import { describe, expect, it } from "vitest";

import { GenerationError } from "../../src/ir.ts";
import type { Raw } from "../../src/ir.ts";
import { document, read } from "../unit/input/helpers.ts";
import { call, modelClient } from "./client.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { wireDocument } from "./transport.ts";

const styles = [
  "Default",
  "simple",
  "matrix",
  "label",
  "form",
  "pipeDelimited",
  "spaceDelimited",
  "deepObject",
];

const modes = {
  Auto: {},
  Compact: { explode: false },
  Exploded: { explode: true },
};

const text = { type: "string" } as const;

const schemas = [
  text,
  { type: "array", items: text },
  { type: "object", additionalProperties: text },
] as const;

const samples = { string: "red", array: ["red"], object: { r: "red" } };

function* declarations() {
  for (const location of ["path", "header", "query", "cookie"]) {
    for (const style of styles) {
      for (const [explode, options] of Object.entries(modes)) {
        for (const schema of schemas) {
          yield {
            input: { location, style, explode, kind: schema.type },
            parameter: {
              in: location,
              name: "color",
              required: true,
              schema,
              ...(style !== "Default" && { style }),
              ...options,
            },
          };
        }
      }
    }
  }
}

async function observe(openapi: string, parameter: Raw) {
  const path = parameter["in"] === "path" ? "/items/{color}" : "/items";
  const responses = { "204": { description: "Done" } };

  const source = document({
    openapi,
    info: { title: "Colours", version: "1" },
    paths: { [path]: { get: { parameters: [parameter], responses } } },
  });

  try {
    const { operations, diagnostics } = await read(source);
    expect(diagnostics).toStrictEqual([]);
    expect(operations[0]?.parameters).toMatchObject([
      { name: "color", in: parameter["in"] },
    ]);

    return "Accepted";
  } catch (error) {
    const pointer = `/paths/${path.replaceAll("/", "~1")}/get/parameters/0`;

    if (
      error instanceof GenerationError &&
      error.code === "INPUT_PARAMETER" &&
      (error.source?.pointer === pointer ||
        error.source?.pointer === `${pointer}/style`)
    ) {
      return "InputParameter";
    }

    throw error;
  }
}

const initial = { input: "None", result: "Idle" };

function parameterTypes(
  location: string,
  kind: keyof typeof samples,
  index: number
) {
  const slot =
    location === "cookie" || location === "header" ? `${location}s` : location;

  const color = samples[kind];
  const method = `wire.op${index}`;

  return [
    call(method, JSON.stringify({ [slot]: { color } })),
    call(method, JSON.stringify({ [slot]: { color: 0 } }), [2322, '"color"']),
    call(method, "{}", [2741, "{}"]),
  ];
}

describe("parameter declarations", () => {
  it.each(["3.0.4", "3.1.2"] as const)(
    "checks every parameter style declaration in OpenAPI %s",
    async (openapi) => {
      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      const cases = [...declarations()];
      expect(cases).toHaveLength(288);
      const accepted = [];
      const calls = [];

      for (const { input, parameter } of cases) {
        const result = await observe(openapi, parameter);
        const state = { input: { Some: input }, result };

        if (result === "Accepted") {
          calls.push(
            ...parameterTypes(input.location, input.kind, accepted.length)
          );
          accepted.push({
            suffix: input.location === "path" ? "/{color}" : "",
            parameters: [parameter],
          });
        }

        trace.push(
          { action: "run", args: [input], state },
          { action: "reset", args: [], state: initial }
        );
      }

      await expect(checkAllTransitions("styles", trace)).resolves.toBe(576);
      const client = await modelClient(wireDocument(openapi, accepted));
      await client.check(calls.join("\n"));
    }
  );
});
