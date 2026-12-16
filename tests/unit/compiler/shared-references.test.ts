import { describe, expect, it } from "vitest";

import { options } from "../../../src/api/options.ts";
import { emit } from "../../../src/emit/index.ts";
import type { Graph } from "../../../src/ir.ts";
import { withCompiler } from "../../../src/typescript.ts";
import { document, read } from "../input/helpers.ts";

const ref = (i: number) => ({ $ref: `#/components/schemas/A${i}` });

async function measure(depth: number, count: number, type = "string") {
  const schemas = Object.fromEntries(
    Array.from({ length: depth + 1 }, (_, i) => [
      `A${i}`,
      i === depth ? { type } : ref(i + 1),
    ])
  );

  const paths = Object.fromEntries(
    Array.from({ length: count }, (_, i) => [
      `/probe/${i}`,
      {
        get: {
          operationId: `read${i}`,
          responses: { 200: { description: "OK" } },
          parameters: [
            { in: "query", name: "q", required: true, schema: ref(0) },
          ],
        },
      },
    ])
  );

  const source = document({
    openapi: "3.2.1",
    info: { title: "Shared references", version: "1" },
    components: { schemas },
    paths,
  });

  const model = await read(source);
  let resolves = 0;

  const graph: Graph = {
    ...model.graph,
    resolve(...args) {
      resolves += 1;

      return model.graph.resolve(...args);
    },
  };

  const { files } = await withCompiler(
    async () =>
      await emit({ ...model, graph }, options(source, {}), (issue) => {
        model.diagnostics.push(issue);
      })
  );

  expect(model.diagnostics).toStrictEqual([]);
  const contracts = files.find((file) => file.path === "contracts.ts");
  expect(contracts).toBeDefined();

  return { resolves, contracts: contracts?.content };
}

async function additionalResolutions(depth: number) {
  const single = await measure(depth, 1);
  const repeated = await measure(depth, 16);

  return repeated.resolves - single.resolves;
}

describe("Shared parameter schemas", () => {
  it("adds the same work per operation regardless of reference depth", async () => {
    const shallow = await additionalResolutions(8);
    const deep = await additionalResolutions(128);

    expect(deep).toBe(shallow);
  });

  it("isolates identical schema pointers across compilations", async () => {
    const scalar = await measure(8, 2);
    const object = await measure(8, 2, "object");
    const repeated = await measure(8, 2);

    expect(scalar.contracts).not.toContain("Supplied0");
    expect(object.contracts).toContain("Supplied0");
    expect(repeated).toStrictEqual(scalar);
  });
});
