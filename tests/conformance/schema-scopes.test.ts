import { describe, expect, it } from "vitest";
import * as z from "zod/mini";

import type { Raw } from "../../src/ir.ts";
import { validators } from "../schema.ts";
import { schemaVersions } from "../support.ts";
import { leanExamples } from "./lean.ts";

const placements = ["empty", "plain", "a", "b", "both"] as const;
const placement = z.enum(placements);
const providers = ["outer", "middle", "default", "plain", "base"] as const;
const provider = z.enum(providers);

const sample = z.object({
  outer: placement,
  middle: placement,
  a: provider,
  b: provider,
  node: provider,
  fixed: provider,
  pointer: provider,
  plain: provider,
});

const base = "https://example.org/base";
const fallback = "https://example.org/default";
const plain = "https://example.org/plain";

function anchor(name: string, owner: string, dynamic = true) {
  return {
    [dynamic ? "$dynamicAnchor" : "$anchor"]: name,
    type: "object",
    required: [name],
    properties: { [name]: { const: owner } },
  };
}

function layer(
  id: string,
  ref: string,
  owner: string,
  kind: z.infer<typeof placement>
) {
  const $defs: Raw = {};

  if (kind === "plain") {
    $defs["a"] = anchor("a", owner, false);
  }

  for (const name of ["a", "b"]) {
    if (kind === name || kind === "both") {
      $defs[name] = anchor(name, owner);
    }
  }

  return { $id: id, $ref: ref, $defs };
}

function declarations(samples: z.infer<typeof sample>[]) {
  const schemas: Raw = {
    DefaultTarget: {
      $id: fallback,
      $defs: { a: anchor("a", "default"), b: anchor("b", "default") },
    },
    PlainTarget: { $id: plain, ...anchor("a", "plain", false) },
    Base: {
      $id: base,
      $dynamicAnchor: "node",
      type: "object",
      properties: {
        pair: { $ref: `${fallback}#b`, $dynamicRef: `${fallback}#a` },
        other: { $dynamicRef: `${fallback}#b` },
        pointer: { $dynamicRef: `${fallback}#/$defs/a` },
        plain: { $dynamicRef: `${plain}#a` },
        next: { $dynamicRef: "#node" },
      },
    },
  };

  for (const kind of placements) {
    schemas[`Middle${kind}`] = layer(`${base}/${kind}`, base, "middle", kind);
  }

  for (const [i, { outer, middle }] of samples.entries()) {
    schemas[`Root${i}`] = {
      ...layer(`${base}/${i}`, `${base}/${middle}`, "outer", outer),
      $dynamicAnchor: "node",
      properties: { marker: { const: "outer" } },
    };
  }

  return schemas;
}

describe.each(schemaVersions)("OpenAPI %s dynamic scope", (openapi) => {
  it.runIf(process.env["STA_LEAN"] === "1")(
    "inherits each outermost dynamic anchor and preserves static targets across recursion",
    { timeout: 60_000 },
    async () => {
      const samples = await leanExamples("Scopes", z.array(sample));
      const pairs = samples.map(({ outer, middle }) => `${outer}/${middle}`);
      expect(new Set(pairs).size).toBe(placements.length ** 2);

      const accepts = await validators(openapi, declarations(samples));

      for (const [i, expected] of samples.entries()) {
        const root = `Root${i}`;
        const { a, b, fixed, pointer, plain: ordinary, node } = expected;

        const selected = (instance: (value: string) => Raw) =>
          providers.filter((value) => accepts(root, instance(value)));

        const observed = {
          a: selected((value) => ({ pair: { a: value, b: fixed } })),
          b: selected((value) => ({ next: { next: { other: { b: value } } } })),
          fixed: selected((value) => ({ pair: { a, b: value } })),
          pointer: selected((value) => ({ pointer: { a: value } })),
          plain: selected((value) => ({ plain: { a: value } })),
          node: selected((marker) => ({ next: { next: { marker } } })),
        };

        expect(
          observed,
          `${root} recursive markers: ${JSON.stringify(observed.node)}, expected ${node}`
        ).toStrictEqual({
          a: [a],
          b: [b],
          fixed: [fixed],
          pointer: [pointer],
          plain: [ordinary],
          node: [node],
        });
      }
    }
  );
});
