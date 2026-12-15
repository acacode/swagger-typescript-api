import { describe, expect, it } from "vitest";
import * as z from "zod/mini";

import { generateApi } from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import { schemaDocument, validators } from "../schema.ts";
import { schemaVersions } from "../support.ts";
import { leanExamples } from "./lean.ts";

const names = ["A", "B", "C", "D"] as const;
const node = z.enum(names);

const graph = z.record(
  node,
  z.object({
    next: z.nullable(node),
    cycle: z.boolean(),
    destination: node,
  })
);

type Graph = z.infer<typeof graph>;

function declarations(sample: Graph, wrapped: boolean, prefix = "") {
  const schemas: Raw = {};

  for (const key of names) {
    const name = prefix + key;
    const { next } = sample[key];

    if (next === null) {
      schemas[name] = { const: name };
      continue;
    }

    const ref = { $ref: `#/components/schemas/${prefix}${next}` };
    schemas[name] = wrapped ? { allOf: [ref] } : ref;
  }

  return schemas;
}

async function checkCycle(openapi: string, sample: Graph, wrapped: boolean) {
  const schemas = declarations(sample, wrapped);

  const result = await generateApi({
    source: schemaDocument(openapi, schemas),
  });

  const code = wrapped ? "SCHEMA_ALIAS_CYCLE" : "REF_CYCLE";
  expect(result).toMatchObject({
    ok: false,
    diagnostics: [{ code, severity: "error" }],
  });

  // Successors permute cycle members. An alias leading into a cycle must
  // never become an allowed diagnostic location.
  const members = new Set(
    Object.values(sample)
      .filter(({ cycle }) => cycle)
      .map(({ destination }) => destination)
  );

  expect(new Set([...members].map((key) => sample[key].next))).toStrictEqual(
    members
  );

  const pointers = [...members].map((key) => `/components/schemas/${key}`);

  expect(pointers).toContain(result.diagnostics[0]?.source?.pointer);
}

async function checkGraphs(openapi: string, graphs: Graph[], wrapped: boolean) {
  const schemas: Raw = {};
  const targets = [];
  const errors = [];

  for (const [i, sample] of graphs.entries()) {
    if (Object.values(sample).some(({ cycle }) => cycle)) {
      errors.push(checkCycle(openapi, sample, wrapped));
      continue;
    }

    // Keep acyclic components disjoint so one generated client can check all of them.
    const prefix = `Graph${i}`;
    Object.assign(schemas, declarations(sample, wrapped, prefix));

    for (const key of names) {
      targets.push({
        name: prefix + key,
        prefix,
        destination: sample[key].destination,
      });
    }
  }

  await Promise.all(errors);
  const accepts = await validators(openapi, schemas);

  for (const { name, prefix, destination } of targets) {
    const accepted = names.filter((key) => accepts(name, prefix + key));
    expect({ name, accepted }).toStrictEqual({ name, accepted: [destination] });
  }
}

describe.each(schemaVersions)("OpenAPI %s schema aliases", (openapi) => {
  it.runIf(process.env["STA_LEAN"] === "1")(
    "resolves every four-node alias map or reports a reachable cycle",
    { timeout: 60_000 },
    async () => {
      const graphs = await leanExamples("Aliases", z.array(graph));

      const maps = graphs.map((sample) =>
        names.map((key) => sample[key].next ?? "-").join("")
      );

      expect(new Set(maps).size).toBe((names.length + 1) ** names.length);

      await checkGraphs(openapi, graphs, false);
      await checkGraphs(openapi, graphs, true);
    }
  );
});
