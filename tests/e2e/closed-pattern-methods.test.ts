import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/$defs/${name}` });

function choice(name: string, reverse = false, matched = false) {
  const left = ref("Left");
  const right = ref("Right");
  const shared = ref("Shared");

  const patterns = matched
    ? { "^constructor": left, "^to": right }
    : { "^n": left, e$: right };

  return {
    $id: `https://schemas.example.invalid/${name}`,
    ...ref("Root"),
    $defs: {
      Root: {
        anyOf: reverse ? [right, left] : [left, right],
        unevaluatedProperties: false,
      },
      Left: shared,
      Right: { allOf: [shared, {}] },
      Shared: {
        properties: { n: ref("Root") },
        patternProperties: patterns,
      },
    },
  };
}

const source = schemaDocument("3.1.2", {
  Forward: choice("forward"),
  Reversed: choice("reversed", true),
  Matched: choice("matched", false, true),
  Open: { $ref: "https://schemas.example.invalid/forward#/$defs/Shared" },
});

describe("Closed pattern choices", () => {
  it.each([...fetchModes, "standalone"] as const)(
    "checks own methods against the evaluated keys in %s",
    async (mode) => {
      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
          const empty: api.Forward = {};
          const valid: api.Reversed = { n: 2, propertyIsEnumerable: 1 };
          const matched: api.Matched = { constructor: 2, toString: 1 };
          const open: api.Open = { constructor: 2, toString: 1 };
          const /*TS2322*/first/*end*/: api.Forward = { constructor: 2 };
          const /*TS2322*/second/*end*/: api.Reversed = { toString: 1 };
          const saved = { constructor: 2 };
          const /*TS2322*/invalid/*end*/: api.Forward = saved;
          const allowed: api.Open = saved;
        `
      );

      expect(issues).toStrictEqual([]);
    }
  );
});
