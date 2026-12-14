import { describe, expect, it } from "vitest";

import { GenerationError } from "../../src/ir.ts";
import type { Raw } from "../../src/ir.ts";
import { document, read } from "../unit/input/helpers.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";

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

const text = { type: "string" };

const schemas = [
  text,
  { type: "array", items: text },
  { type: "object", additionalProperties: text },
];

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

describe("parameter declarations", () => {
  it.each(["3.0.4", "3.1.2"])(
    "checks every parameter style declaration in OpenAPI %s",
    async (openapi) => {
      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      const cases = [...declarations()];
      expect(cases).toHaveLength(288);

      for (const { input, parameter } of cases) {
        const result = await observe(openapi, parameter);
        const state = { input: { Some: input }, result };

        trace.push(
          { action: "run", args: [input], state },
          { action: "reset", args: [], state: initial }
        );
      }

      await expect(checkAllTransitions("styles", trace)).resolves.toBe(576);
    }
  );
});
