import { describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument, validators } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const optional = { properties: { x: { const: 1 } } };
const required = { required: ["x"] };
const ref = (name: string) => ({ $ref: `#/$defs/${name}` });

function choice(name: string, left: Raw, right: Raw, reverse = false) {
  const arms = [ref("Left"), ref("Right")];

  return {
    $id: `https://schemas.example.invalid/${name}`,
    ...ref("Root"),
    $defs: {
      Root: { oneOf: reverse ? arms.toReversed() : arms },
      Left: { ...ref("Shared"), ...left },
      Right: { allOf: [ref("Shared"), right] },
      Shared: {
        properties: { n: ref("Root") },
        patternProperties: { "^n": ref("Left"), e$: ref("Right") },
      },
    },
  };
}

describe("A pattern requiring one alternative of a declared property", () => {
  it.each([...fetchModes, "standalone"] as const)(
    "retains only the matching alternative and its guard in %s",
    async (mode) => {
      const source = schemaDocument("3.1.2", {
        Forward: choice("forward", optional, { minimum: 1 }),
        Reversed: choice("reversed", optional, { minimum: 1 }, true),
        Tuple: choice("tuple", optional, {
          prefixItems: [{ type: "integer" }],
        }),
        Text: choice("text", optional, { not: { type: "string" } }),
        NoChild: choice("absent", required, {}),
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        declare const a: api.Forward, b: api.Reversed;
        const forward: api.Forward & api.Reversed = a;
        const reversed: api.Reversed & api.Forward = b;
        const number: api.Forward = { x: 0, n: 0 };
        const text: api.Text = { x: 0, n: "yes" };
        const tuple: api.Tuple = { x: 0, n: ["no"] };
        const absent: api.NoChild = {};
        declare const wrong: { x: 0, n: { x: 1 } };
        const /*TS2322*/child/*end*/: api.Forward = wrong;
        const /*TS2322*/object/*end*/: api.Text = wrong;
        const /*TS2322*/other/*end*/: api.Tuple = wrong;
        const present = { n: {} };
        const /*TS2322*/missing/*end*/: api.NoChild = present;
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it("keeps the rival guard and compares scoped targets before projection", async () => {
    const source = schemaDocument("3.1.2", {
      Forward: choice("guard", optional, required),
      Reversed: choice("reverse-guard", optional, required, true),
      Similar: {
        $id: "https://schemas.example.invalid/similar",
        ...ref("Shared"),
        $defs: {
          Root: { oneOf: [ref("Whole"), ref("Other")] },
          Whole: { ...ref("Shared"), properties: { x: { type: "integer" } } },
          Numeric: { ...ref("Shared"), properties: { x: { type: "number" } } },
          Other: { allOf: [ref("Shared"), { minimum: 1 }] },
          Shared: {
            properties: { n: ref("Root") },
            patternProperties: { "^n": ref("Numeric") },
          },
        },
      },
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
      declare const a: api.Forward, b: api.Reversed;
      const forward: api.Forward & api.Reversed = a;
      const reversed: api.Reversed & api.Forward = b;
      const row: api.Forward = { n: { n: {} } };
      const overlap = { n: { x: 1 } };
      const /*TS2322*/both/*end*/: api.Reversed = overlap;
      const other: api.Similar = { n: { x: 0.5 } };
    `
    );

    expect(issues).toStrictEqual([]);

    const accepts = await validators("3.1.2", source.value.components.schemas);
    expect(accepts("Forward", { n: { n: {} } })).toBeTruthy();
    expect(accepts("Reversed", { n: { x: 1 } })).toBeFalsy();
    expect(accepts("Similar", { n: { x: 0.5 } })).toBeTruthy();
  });
});
