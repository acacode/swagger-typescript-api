import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";
import type * as z from "zod/mini";

import { writeFiles } from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
import type { Observation } from "./trace.ts";
import { checkAllStates } from "./trace.ts";

const policies = {
  Implicit: {},
  Open: { additionalProperties: true },
  Closed: { additionalProperties: false },
};

const integer = { type: "integer" };
const patterns = { $ref: "#/components/schemas/Patterns" };
const named = { $ref: "#/components/schemas/Named" };

async function validators(policy: (typeof policies)[keyof typeof policies]) {
  const schemas = {
    Patterns: {
      properties: { xid: { maximum: 1 } },
      patternProperties: { "^x": integer, id$: { minimum: 1 } },
      ...policy,
    },
    Named: {
      properties: {
        tag: { anyOf: [{ const: "ok" }, { minimum: 2 }] },
        x: { type: "string" },
      },
      required: ["tag"],
    },
    Both: { allOf: [patterns, named], unevaluatedProperties: false },
    Either: { anyOf: [named, patterns], unevaluatedProperties: false },
    One: { oneOf: [patterns, named], unevaluatedProperties: false },
    Integers: { anyOf: [patterns, named], unevaluatedProperties: integer },
  };

  const source = doc({ openapi: "3.1.1", components: { schemas } });
  const directory = await temporaryClientDirectory();
  await writeFiles(await pets({ source }), { directory });

  return await vi.importActual<{
    [Name in keyof typeof schemas as `${Name}Schema`]: z.ZodMiniType;
  }>(pathToFileURL(join(directory, "index.ts")).href);
}

const cells = ["Missing", "Integer", "Text"] as const;
const ids = ["Absent", "Below", "Within", "Above", "Word"] as const;

const values = {
  Missing: null,
  Integer: 1,
  Text: "ok",
  Absent: null,
  Below: 0,
  Within: 1,
  Above: 2,
  Word: "id",
};

function* examples() {
  for (const x of cells) {
    for (const xid of ids) {
      for (const tag of cells) {
        for (const extra of cells) {
          yield { x, xid, tag, extra };
        }
      }
    }
  }
}

function accepts(schema: z.ZodMiniType, data: Raw) {
  const parsed = schema.safeParse(data);

  if (!parsed.success) {
    return false;
  }

  expect(parsed.data).toStrictEqual(data);

  return true;
}

describe("Object evaluation", () => {
  it("matches all six generated validators for every input and catchall policy", async () => {
    const events: Observation[] = [];

    for (const [additional, policy] of Object.entries(policies)) {
      const schemas = await validators(policy);

      for (const input of examples()) {
        const entries = Object.entries(input).flatMap(([key, sample]) => {
          const value = values[sample];

          return value === null ? [] : [[key, value] as const];
        });

        const data = Object.freeze(Object.fromEntries(entries));

        const state = {
          input: { ...input, additional },
          patterns: accepts(schemas.PatternsSchema, data),
          named: accepts(schemas.NamedSchema, data),
          both: accepts(schemas.BothSchema, data),
          either: accepts(schemas.EitherSchema, data),
          one: accepts(schemas.OneSchema, data),
          integers: accepts(schemas.IntegersSchema, data),
        };

        events.push(
          events.length === 0
            ? { action: "init", args: [], state }
            : { action: "parse", args: [state.input], state }
        );
      }
    }

    expect(events).toHaveLength(405);
    await checkAllStates("objects", events);
  });
});
