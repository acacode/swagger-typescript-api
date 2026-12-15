import { assert, describe, expect, it } from "vitest";
import * as z from "zod/mini";

import { generateApi } from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import { schemaDocument, validators } from "../schema.ts";
import { schemaVersions } from "../support.ts";
import { leanExamples } from "./lean.ts";

const targets = z.array(z.uint32());

const edges = z
  .array(z.object({ same: targets, child: targets }))
  .check(z.minLength(1));

const suite = z.object({
  values: z.array(z.json()).check(z.minLength(1)),
  graphs: z.array(
    z.union([
      z.object({ edges, accepted: z.array(z.array(z.boolean())) }),
      z.object({ edges, cycles: targets.check(z.minLength(1)) }),
    ])
  ),
});

function declarations(prefix: string, nodes: z.infer<typeof edges>) {
  const schemas: Raw = {};
  const ref = (to: number) => ({ $ref: `#/components/schemas/${prefix}${to}` });

  for (const [node, { same, child }] of nodes.entries()) {
    const properties: Raw = { [`mark${node}`]: { const: true } };

    for (const to of child) {
      properties[`to${to}`] = ref(to);
    }

    const schema: Raw = { type: "object", properties };

    if (same.length) {
      schema["allOf"] = same.map(ref);
    }

    schemas[prefix + node] = schema;
  }

  return schemas;
}

async function checkCycle(openapi: string, schemas: Raw, pointers: string[]) {
  const result = await generateApi({
    source: schemaDocument(openapi, schemas),
  });

  expect(result).toMatchObject({
    ok: false,
    diagnostics: [{ code: "SCHEMA_ALIAS_CYCLE", severity: "error" }],
  });
  expect(pointers).toContain(result.diagnostics[0]?.source?.pointer);
}

describe.each(schemaVersions)("OpenAPI %s recursive references", (openapi) => {
  it.runIf(process.env["STA_LEAN"] === "1")(
    "rejects same-instance cycles and follows guarded references into children",
    { timeout: 60_000 },
    async () => {
      const [pairs, diamonds] = await leanExamples(
        "Progress",
        z.tuple([suite, suite])
      );

      expect(
        new Set(pairs.graphs.map((graph) => JSON.stringify(graph.edges))).size
      ).toBe(4 ** 4);
      expect(diamonds.graphs.map((graph) => "cycles" in graph)).toStrictEqual([
        false,
        true,
      ]);

      const schemas: Raw = {};
      const checks = [];
      const rejections = [];

      for (const { values, graphs } of [pairs, diamonds]) {
        for (const [index, graph] of graphs.entries()) {
          const prefix = `Graph${graph.edges.length}Case${index}Node`;
          const group = declarations(prefix, graph.edges);

          if ("cycles" in graph) {
            const pointers = graph.cycles.map(
              (i) => `/components/schemas/${prefix}${i}`
            );

            rejections.push({ group, pointers });
            continue;
          }

          Object.assign(schemas, group);
          expect(graph.accepted).toHaveLength(graph.edges.length);

          for (const [node, accepted] of graph.accepted.entries()) {
            expect(accepted).toHaveLength(values.length);
            checks.push({ name: prefix + node, accepted, values });
          }
        }
      }

      await Promise.all(
        rejections.map(async ({ group, pointers }) => {
          await checkCycle(openapi, group, pointers);
        })
      );
      const accepts = await validators(openapi, schemas);

      for (const { name, values, accepted } of checks) {
        for (const [i, value] of values.entries()) {
          assert.strictEqual(
            accepts(name, value),
            accepted[i],
            JSON.stringify({ name, value })
          );
        }
      }
    }
  );
});
