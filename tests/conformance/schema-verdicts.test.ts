import { assert, describe, expect, it } from "vitest";
import * as z from "zod/mini";

import { kindAnalysis } from "../../src/dialects/predicate.ts";
import { schemaDocument, validators } from "../schema.ts";
import { schemaVersions } from "../support.ts";
import { read } from "../unit/input/helpers.ts";
import { leanExamples } from "./lean.ts";

const example = z.object({
  schema: z.json(),
  verdict: z.nullable(z.boolean()),
  accepted: z.tuple([z.boolean(), z.boolean()]),
});

describe.each(schemaVersions)("OpenAPI %s abstract verdicts", (openapi) => {
  it.runIf(process.env["STA_LEAN"] === "1")(
    "agrees with every triple of verdicts and both concrete object witnesses",
    { timeout: 60_000 },
    async () => {
      const cases = await leanExamples("Verdicts", z.array(example));
      const unique = new Set(cases.map(({ schema }) => JSON.stringify(schema)));
      expect(unique.size).toBe(3 + 5 * 3 ** 3);
      expect(cases).toHaveLength(unique.size);

      const models = {
        WithId: { type: "object", required: ["id"] },
        ...Object.fromEntries(
          cases.map(({ schema }, i) => [`Rule${i}`, schema])
        ),
      };

      const { graph, schemas } = await read({
        source: schemaDocument(openapi, models),
      });

      const analysis = kindAnalysis(graph, "object");
      const accepts = await validators(openapi, models);

      for (const [i, { schema, verdict, accepted }] of cases.entries()) {
        const name = `Rule${i}`;
        const node = schemas.get(name);
        assert.isDefined(node);
        const label = JSON.stringify(schema);
        assert.strictEqual(analysis.evaluate(node), verdict, label);
        assert.deepStrictEqual(
          [accepts(name, {}), accepts(name, { id: 0 })],
          accepted,
          label
        );
      }
    }
  );
});
