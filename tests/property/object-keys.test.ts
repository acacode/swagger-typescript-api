import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { describe, expect, it, vi } from "vitest";
import type * as z from "zod/mini";

import { writeFiles } from "../../src/index.ts";
import { isBoolean, isNumber, isString } from "../../src/input/values.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";

const integer = { type: "integer" };
const text = { type: "string" };
const flag = { type: "boolean" };

describe("Generated object key validation", () => {
  it("checks required and dependent fields against the keys sent in JSON", async () => {
    const schemas = {
      Model: {
        type: "object",
        required: ["id"],
        properties: { id: integer },
        dependentSchemas: { trigger: false },
        dependentRequired: { request: ["constructor"] },
      },
    };

    const source = doc({ openapi: "3.1.0", components: { schemas } });
    const directory = await temporaryClientDirectory();
    await writeFiles(await pets({ source }), { directory });

    const { ModelSchema } = await vi.importActual<{
      ModelSchema: z.ZodMiniType;
    }>(pathToFileURL(join(directory, "index.ts")).href);

    const location = gs.sampledFrom(["own", "hidden", "inherited", "absent"]);

    await new Hegel((tc) => {
      const prototype = {};
      const extra = vi.fn<() => number>(() => 2);

      const input = {
        __proto__: prototype,
        get extra() {
          return extra();
        },
      };

      for (const name of ["id", "trigger", "request", "constructor"]) {
        const kind = tc.draw(location);

        if (kind !== "absent") {
          Object.defineProperty(
            kind === "inherited" ? prototype : input,
            name,
            {
              enumerable: kind !== "hidden",
              value: 1,
            }
          );
        }
      }

      const keys = Object.keys(input);
      expect(ModelSchema.safeParse(input).success).toBe(
        keys.includes("id") &&
          !keys.includes("trigger") &&
          (!keys.includes("request") || keys.includes("constructor"))
      );
      expect(extra).not.toHaveBeenCalled();
    })
      .databaseKey("sta.object-key-presence")
      .run();
  });

  it("ignores invisible constructor getters when negating required keys", async () => {
    const schemas = { Model: { not: { required: ["constructor"] } } };
    const source = doc({ openapi: "3.1.0", components: { schemas } });
    const directory = await temporaryClientDirectory();
    await writeFiles(await pets({ source }), { directory });

    const { ModelSchema } = await vi.importActual<{
      ModelSchema: z.ZodMiniType;
    }>(pathToFileURL(join(directory, "index.ts")).href);

    const get = vi.fn<() => number>(() => 1);

    const prototype = Object.defineProperty({}, "constructor", {
      enumerable: true,
      get,
    });

    const input = { __proto__: prototype };

    expect(ModelSchema.safeParse(input).success).toBeTruthy();
    Object.defineProperty(input, "constructor", { get });
    expect(ModelSchema.safeParse(input).success).toBeTruthy();
    expect(get).not.toHaveBeenCalled();
    expect(ModelSchema.safeParse({ constructor: 1 }).success).toBeFalsy();
  });

  it("keeps required pattern keys and widens dictionary types for other keys", async () => {
    const schemas = {
      Data: {
        type: "object",
        required: ["x-id", "label"],
        properties: { label: text },
        patternProperties: { "^x-": integer },
        additionalProperties: false,
      },
      Extra: { type: "object", unevaluatedProperties: flag },
      Counters: {
        type: "object",
        required: ["countPositive"],
        patternProperties: {
          "^count": { ...integer, format: "int64" },
          Positive$: { ...integer, minimum: 1 },
        },
        additionalProperties: false,
      },
      Nested: {
        type: "object",
        patternProperties: {
          "^child": { $ref: "#/components/schemas/Nested" },
        },
        unevaluatedProperties: false,
      },
    };

    const source = doc({ openapi: "3.1.0", components: { schemas } });
    const result = await pets({ source, client: false });

    const issues = await consumerDiagnostics(
      result,
      `
      type Known = Assert<Equal<api.Data["x-id"], number>>;
      type Index = Assert<Equal<api.Data[string], number | string>>;
      type Required = Assert<{label: string} extends api.Data ? false : true>;
      type Remaining = Assert<Equal<api.Extra[string], boolean>>;
      type Overlap = Assert<Equal<api.Counters["countPositive"], bigint>>;
      const nested: api.Nested = { child: { child1: {} } };
      // @ts-expect-error A nested value must be another object.
      const wrong: api.Nested = { child: 1 };
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("warns about invalid patterns without widening dictionary types", async () => {
    const dictionary = { type: "object", additionalProperties: integer };

    const schemas = {
      Model: {
        type: "object",
        allOf: [
          {
            ...dictionary,
            patternProperties: { "[": { ...integer, format: "int64" } },
          },
          dictionary,
        ],
      },
    };

    const source = doc({ openapi: "3.1.0", components: { schemas } });
    const result = await pets({ source, client: false });

    const warning = result.diagnostics.find(({ message }) =>
      message.includes('patternProperties key "["')
    );

    expect(warning?.severity).toBe("warning");

    const issues = await consumerDiagnostics(
      result,
      `
      declare const value: api.Model[string];
      const count: number = value;
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("combines patterns per name and discards all names from a failed branch", async () => {
    const schemas = {
      Patterns: {
        type: "object",
        properties: { xyz: { minimum: 1 } },
        patternProperties: { x: integer, z$: { ...integer, maximum: 3 } },
        additionalProperties: flag,
      },
      Choices: {
        type: "object",
        anyOf: [
          true,
          { patternProperties: { "^x": integer } },
          { patternProperties: { z$: text } },
        ],
        unevaluatedProperties: flag,
      },
      RequiredKey: {
        type: "object",
        required: ["x"],
        patternProperties: { "^x$": { anyOf: [text, { minimum: 1 }] } },
        unevaluatedProperties: true,
      },
    };

    const source = doc({ openapi: "3.1.0", components: { schemas } });
    const directory = await temporaryClientDirectory();
    await writeFiles(await pets({ source }), { directory });

    const { PatternsSchema, ChoicesSchema, RequiredKeySchema } =
      await vi.importActual<{
        PatternsSchema: z.ZodMiniType;
        ChoicesSchema: z.ZodMiniType;
        RequiredKeySchema: z.ZodMiniType;
      }>(pathToFileURL(join(directory, "index.ts")).href);

    const names = gs.sampledFrom([
      "x",
      "xx",
      "水x",
      "xyz",
      "zz",
      "xz",
      "",
      "constructor",
      "__proto__",
    ]);

    const values = gs.sampledFrom([0, 2, 4, false, "a", null]);

    await new Hegel((tc) => {
      const keys = tc.draw(gs.arrays(names, { minSize: 1, maxSize: 6 }));

      const input = Object.freeze(
        Object.fromEntries(keys.map((key) => [key, tc.draw(values)]))
      );

      const entries = Object.entries(input);

      const patterns = entries.every(([key, item]) => {
        if (!(key.includes("x") || key.endsWith("z"))) {
          return isBoolean(item);
        }

        if (!isNumber(item)) {
          return false;
        }

        return (
          (key !== "xyz" || item >= 1) && (!key.endsWith("z") || item <= 3)
        );
      });

      const prefix = entries.every(
        ([key, item]) => !key.startsWith("x") || isNumber(item)
      );

      const suffix = entries.every(
        ([key, item]) => !key.endsWith("z") || isString(item)
      );

      const choices = entries.every(([key, item]) => {
        const matched =
          (prefix && key.startsWith("x")) || (suffix && key.endsWith("z"));

        return isBoolean(item) || matched;
      });

      expect(PatternsSchema.safeParse(input).success).toBe(patterns);
      expect(ChoicesSchema.safeParse(input).success).toBe(choices);
      expect(RequiredKeySchema.safeParse(input).success).toBe(
        entries.some(
          ([key, item]) => key === "x" && (!isNumber(item) || item >= 1)
        )
      );
    })
      .settings({ testCases: 150 })
      .databaseKey("sta.object-keys")
      .run();
  });
});
