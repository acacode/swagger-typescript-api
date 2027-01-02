import { describe, expect, it } from "vitest";

import { consumerDiagnostics } from "../consumer.ts";
import { schemaDocument, validators } from "../schema.ts";
import { fetchModes, generateForMode } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const count = { type: "integer" };
const fallback = { unevaluatedProperties: count, unevaluatedItems: false };
const flag = { properties: { x: { const: 1 } } };
const rows = ref("Rows");

const schemas = {
  Rows: { prefixItems: [ref("Choice")] },
  Left: { ...rows, ...flag },
  Right: { allOf: [rows, { not: { type: "string" } }] },
  Choice: { ...fallback, anyOf: [ref("Left"), ref("Right")] },
  Exclusive: {
    ...fallback,
    oneOf: [ref("Left"), { allOf: [rows, { required: ["x"] }] }],
  },
  Conditional: {
    ...fallback,
    anyOf: [flag, { if: { required: ["n"] }, else: { required: ["x"] } }],
  },
  Pattern: {
    ...fallback,
    anyOf: [
      { patternProperties: { "^tag": { type: "string" } } },
      { not: { type: "string" } },
    ],
  },
  Entry: { properties: { n: ref("Tree") } },
  Tree: {
    ...fallback,
    allOf: [ref("Entry"), { contains: count, minContains: 0 }],
  },
};

function save(operationId: string, name: string) {
  const content = { "application/json": { schema: ref(name) } };

  return {
    post: {
      operationId,
      tags: ["items"],
      requestBody: { required: true, content },
      responses: { 200: { description: "Saved", content } },
    },
  };
}

function recursiveChoice() {
  const shared = ref("Shared");
  const left = ref("Left");
  const right = ref("Right");

  const source = schemaDocument("3.1.2", {
    Choice: { ...fallback, oneOf: [left, right] },
    Left: { ...shared, ...flag },
    Right: { allOf: [shared, { required: ["x"] }] },
    Shared: {
      prefixItems: [ref("Choice")],
      patternProperties: { "^n": left, e$: right },
    },
  });

  source.value.paths = { "/save": save("save", "Choice") };

  return source;
}

describe("Typed annotations across JSON kinds", () => {
  it.each([...fetchModes, "standalone"] as const)(
    "bounds unevaluated keys while retaining recursive values in %s",
    async (mode) => {
      const source = schemaDocument("3.1.2", schemas);
      source.value.paths = {
        "/tree": save("save", "Tree"),
        "/tags": save("tags", "Pattern"),
      };

      const calls =
        mode === "standalone"
          ? ""
          : `
            declare const items: api.Client["items"];
            type Data = Extract<api.SaveResult["body"], { kind: "decoded" }>["data"];
            type Read = Assert<Equal<Data, api.Tree>>;
            type Write = Assert<Equal<api.SaveInput["body"], api.Tree>>;
            items.tags({ body: { tagName: "ok", n: 2 } });
            items.tags({ /*TS2322*/body/*end*/: { tagName: "ok", n: 1.5 } });
            items.tags({ /*TS2322*/body/*end*/: { tagName: "ok", n: "bad" } });
            items.save({ body: optional });
            items.save({ body: { n: 1.5, x: 2 } });
            items.save({ /*TS2322*/body/*end*/: { n: "ok", x: 1.5 } });
            items.save({ /*TS2322*/body/*end*/: { n: "ok", x: "bad" } });
          `;

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
          const nested: api.Choice = [[{ x: 2, n: 3 }]];
          const text: api.Choice = "kept";
          const valid: api.Exclusive = { x: 2, n: 1 };
          const empty: api.Exclusive = {};
          const other: api.Conditional = { x: 2, n: 1 };
          const tree: api.Tree = { n: { n: "ok", x: 1 }, x: 2 };
          declare const optional: { n?: api.Tree; x: number };
          const saved: api.Tree = optional;
          const child: api.Tree | undefined = tree.n;
          declare const row: api.Conditional;
          if (row && typeof row === "object" && !Array.isArray(row)) {
            const trigger: number | undefined = row.n;
            const key: number | undefined = row.x;
          }
          const wrong = { n: "bad" };
          const extra = { x: "bad" };
          const /*TS2322*/choice/*end*/: api.Choice = wrong;
          const /*TS2322*/exclusive/*end*/: api.Exclusive = wrong;
          const /*TS2322*/conditional/*end*/: api.Conditional = wrong;
          const /*TS2322*/root/*end*/: api.Tree = extra;
          const /*TS2322*/wide/*end*/: api.Choice = { n: 1n };
          declare const pair: [1, 2];
          const /*TS2322*/overflow/*end*/: api.Choice = pair;
          ${calls}
        `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it("checks integer fallbacks when forwarding a recursive choice", async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(recursiveChoice(), "default"),
      `
        declare const save: api.Client["items"]["save"];
        function forward<T extends { n: 1 } | { n: 2 }>(body: T) {
          save({ body: { ...body } });
        }
        function count<T extends number>(n: T) {
          save({ body: { n, total: 1 } });
          save({ /*TS2322*/body/*end*/: { n, total: 1.5 } });
        }
        const request: Parameters<typeof save>[0] = { body: { n: 1.5, total: 1 } };
        save(request);
        save({ body: { n: 1.5, constructor: 2 } });
        save({ /*TS2322*/body/*end*/: { n: 1.5, constructor: 2.5 } });
        const invalid = { body: { n: 1.5, total: 1.5 } } as const;
        save(/*TS2345*/invalid/*end*/);
      `
    );

    expect(issues).toStrictEqual([]);
  });

  const genericRequestTitle =
    "checks integer fallbacks on every member of a generic request";

  it(genericRequestTitle, { timeout: 10_000 }, async () => {
    const issues = await consumerDiagnostics(
      await generateForMode(recursiveChoice(), "default"),
      `
        declare const save: api.Client["items"]["save"];
        type Row<N> = { n: 1; total: N };
        type Other = { n: 2; total: 2 };
        function valid<T extends Row<1> | Other>(body: T) {
          save({ body: { ...body } });
        }
        function annotated<T extends { n: 1.5; next: { a: 1 }; total: 2 }>(body: T) {
          save({ body });
        }
        function inherited<T extends { n: 1.5; total: 1 } | { n: 2; constructor: 1 }>(body: T) {
          save({ body });
        }
        function invalid<T extends Row<1.5> | Other>(body: T) {
          save({ /*TS2322*/body/*end*/: { ...body } });
        }
        function reversed<T extends Other | Row<1.5>>(body: T) {
          save({ /*TS2322*/body/*end*/: { ...body } });
        }
        function forward<T extends { body: Row<number> }>(request: T) {
          save(request);
        }
        function fractional<T extends { body: Row<1.5> }>(request: T) {
          save(/*TS2345*/request/*end*/);
        }
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("intersects equivalent recursive dictionaries in either order", async () => {
    const shared = { $ref: "#/$defs/Shared" };
    const arms = [{ $ref: "#/$defs/Left" }, { $ref: "#/$defs/Right" }];

    function model(name: string, reverse: boolean) {
      return {
        $id: `https://schemas.example.invalid/${name}`,
        $ref: "#/$defs/Root",
        $defs: {
          Root: { ...fallback, allOf: reverse ? arms.toReversed() : arms },
          Left: shared,
          Right: {
            allOf: [
              shared,
              { if: { required: ["n"] }, else: { required: ["x"] } },
            ],
          },
          Shared: {
            properties: { n: { $ref: "#/$defs/Root" } },
            contains: shared,
            minContains: 0,
            maxContains: 1,
          },
        },
      };
    }

    const source = schemaDocument("3.1.2", {
      Forward: model("forward", false),
      Reversed: model("reversed", true),
    });

    const issues = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
        declare const a: api.Forward, b: api.Reversed;
        const forward: api.Forward & api.Reversed = a;
        const reversed: api.Reversed & api.Forward = b;
        const child: api.Forward = { n: { x: 1 } };
        const own: api.Reversed = { x: 1, valueOf: 2 };
        const /*TS2322*/method/*end*/: api.Forward = { x: 1, valueOf: "bad" };
        const scalar: api.Reversed = false;
        const bad = { x: "bad" };
        const /*TS2322*/extra/*end*/: api.Forward = bad;
        const /*TS2322*/nested/*end*/: api.Reversed = { n: bad };
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("checks only keys outside successful annotations", async () => {
    const accepts = await validators("3.1.2", schemas);
    expect(accepts("Tree", { n: "ok", x: 1 })).toBeTruthy();
    expect(accepts("Tree", { n: "ok", x: "bad" })).toBeFalsy();
    expect(accepts("Choice", [[{ n: 1 }]])).toBeTruthy();
    expect(accepts("Choice", [[{ n: "bad" }]])).toBeFalsy();
  });
});
