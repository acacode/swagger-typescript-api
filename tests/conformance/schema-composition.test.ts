import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { assert, describe, expect, it, vi } from "vitest";
import * as z from "zod/mini";

import { writeFiles } from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import { execute } from "../e2e/process.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";

const prefix = { patternProperties: { "^x": { type: "integer" } } };

async function validators(schemas: Raw) {
  const source = doc({ openapi: "3.1.1", components: { schemas } });
  const directory = await temporaryClientDirectory();
  await writeFiles(await pets({ source }), { directory });

  const client = await vi.importActual<Record<string, z.ZodMiniType>>(
    pathToFileURL(join(directory, "index.ts")).href
  );

  return (name: string, value: Raw) => {
    const schema = client[`${name}Schema`];
    assert.isDefined(schema);

    return schema.safeParse(value).success;
  };
}

describe("Schema composition", () => {
  it("discards all pattern annotations when one matching property fails", async () => {
    const accepts = await validators({
      Closed: {
        anyOf: [true, prefix],
        properties: { xid: true },
        unevaluatedProperties: false,
      },
    });

    expect(accepts("Closed", { x: "" })).toBeFalsy();
    expect(accepts("Closed", { x: 0 })).toBeTruthy();
    expect(accepts("Closed", { x: 0, xid: "" })).toBeFalsy();
  });

  const example = z.object({
    schema: z.json(),
    cases: z
      .array(
        z.object({
          value: z.record(z.string(), z.json()),
          evaluated: z.nullable(z.array(z.string())),
        })
      )
      .check(z.minLength(1)),
  });

  const replay = z.object({
    keys: z.array(z.string()).check(z.minLength(1)),
    examples: z.array(example).check(z.minLength(1)),
  });

  it.runIf(process.env["STA_LEAN"] === "1")(
    "agrees with Lean on acceptance and each evaluated property",
    { timeout: 60_000 },
    async () => {
      const { stdout } = await execute("lean", [
        "-DwarningAsError=true",
        "--run",
        "verification/schema/Composition.lean",
      ]);

      const { keys, examples } = replay.parse(JSON.parse(stdout));

      const schemas: Raw = {
        Prefix: prefix,
        Suffix: { patternProperties: { id$: { enum: [0, ""] } } },
      };

      for (const [index, { schema }] of examples.entries()) {
        const name = `Sample${index}`;
        schemas[name] = schema;

        // Cover every other key, so closure observes this key's annotation alone.
        for (const [probe, key] of keys.entries()) {
          const others = keys.filter((k) => k !== key);
          schemas[`${name}Probe${probe}`] = {
            allOf: [{ $ref: `#/components/schemas/${name}` }],
            properties: Object.fromEntries(others.map((k) => [k, true])),
            unevaluatedProperties: false,
          };
        }
      }

      const accepts = await validators(schemas);

      for (const [index, { schema, cases }] of examples.entries()) {
        const name = `Sample${index}`;

        for (const { value, evaluated } of cases) {
          const observed = accepts(name, value)
            ? keys.filter(
                (k, probe) =>
                  Object.hasOwn(value, k) &&
                  accepts(`${name}Probe${probe}`, value)
              )
            : null;

          expect({ schema, value, evaluated: observed }).toStrictEqual({
            schema,
            value,
            evaluated,
          });
        }
      }
    }
  );
});
