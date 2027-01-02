import { join } from "node:path";

import { assert, describe, expect, it } from "vitest";

import * as Sta from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import { consumerDiagnostics, writeClient } from "../consumer.ts";
import { checkSource } from "../diagnostics.ts";
import { schemaDocument, validators } from "../schema.ts";
import {
  contents,
  doc,
  generateForMode,
  pets,
  schemaVersions,
} from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

function alternatives(index: number, typed = true) {
  return ["a", "b"].map((key) => ({
    ...(typed && { type: "object" }),
    properties: { [key + index]: { type: "integer" } },
    required: [key + index],
  }));
}

const choices = Array.from({ length: 17 }, (_, index) => ({
  anyOf: alternatives(index),
}));

const product = { type: "object", allOf: choices };

const failure = (result: Sta.Generation) =>
  result.ok ? undefined : result.diagnostics.at(-1);

const expansion = (pointer: string) => ({
  code: "SCHEMA_EXPANSION",
  severity: "error",
  source: { uri: "memory:/openapi", pointer },
});

function rows(exact: boolean) {
  const oneOf = Array.from({ length: 256 }, (_, index) => ({
    type: "array",
    items: {
      type: "object",
      required: ["tag", "id"],
      properties: {
        tag: { const: index },
        id: {
          type: "integer",
          ...(exact && index % 2 === 0 && { format: "int64" }),
          ...(!exact && { description: "Record identifier" }),
        },
      },
    },
  }));

  return { oneOf: exact ? oneOf.toReversed() : oneOf };
}

describe("Projected intersection factors", () => {
  it("keeps enum members nominal after removing a duplicate union", async () => {
    const group = { anyOf: [ref("Left"), ref("Right")] };
    const reversed = { anyOf: group.anyOf.toReversed() };

    const source = schemaDocument("3.1.2", {
      Left: { enum: ["left", "both"] },
      Right: { enum: ["right", "both"] },
      Either: { allOf: [group, reversed] },
    });

    const result = await pets({ source, client: false, enumStyle: "enum" });

    const diagnostics = await consumerDiagnostics(
      result,
      `
        type Either = Assert<Equal<api.Either, api.Left | api.Right>>;
        const /*TS2322*/raw/*end*/: api.Either = "both";
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("retains field documentation and exact integers across reordered nested unions", async () => {
    const strings = { type: "array", items: { type: "string" } };

    const left = { anyOf: [strings, { anyOf: [strings, rows(false)] }] };
    const right = { anyOf: [{ anyOf: [rows(true), strings] }, strings] };
    const source = schemaDocument("3.1.2", { Row: { allOf: [left, right] } });
    const result = await generateForMode(source, "standalone");
    expect(contents(result)).toContain("@format int64");
    expect(contents(result)).toContain("Record identifier");

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const exact: api.Row = [{ tag: 0, id: 1n }];
      const ordinary: api.Row = [{ tag: 255, id: 1 }];
      const labels: api.Row = ["first", "second"];
      type Entry = api.Row[number];
      type Exact = Assert<Equal<Extract<Entry, { tag: 0 }>["id"], bigint>>;
      type Ordinary = Assert<Equal<Extract<Entry, { tag: 255 }>["id"], number>>;
      type UnknownTag = Assert<Equal<Extract<Entry, { tag: 256 }>, never>>;
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("counts independent factors that differ only in a required property", async () => {
    const field = {
      type: "object",
      properties: { key: { const: "a" }, value: { type: "integer" } },
    };

    const other = { type: "object", properties: { key: { const: "b" } } };

    const source = schemaDocument("3.1.2", {
      Filter: {
        allOf: [
          ...choices.slice(0, 15),
          { anyOf: [{ ...field, required: ["key"] }, other] },
          { anyOf: [{ ...field, required: ["key", "value"] }, other] },
        ],
      },
    });

    expect(failure(await Sta.generate({ source }))).toMatchObject(
      expansion("/components/schemas/Filter")
    );
  });
});

function taggedArms(
  name: string,
  offset = 0,
  tag: (index: number) => Raw = (index) => ({ const: index })
) {
  return Array.from({ length: 41 }, (_, index) => ({
    type: "object",
    required: ["kind", name],
    properties: {
      kind: tag(index + offset),
      [name]: {
        const: name + (index + offset),
        description: `${name} field`,
      },
    },
  }));
}

const child = (value: Raw) => ({
  type: "object",
  properties: { child: value },
  required: ["child"],
});

const repeatedTag = (i: number) => ({
  const: i < 2 ? null : Math.floor(i / 2),
});

const enumTag = (i: number) =>
  i < 2 ? ref("EmptyKind") : { enum: [Math.floor(i / 2)] };

const namedTag = (i: number) => ({ enum: [`kind${Math.floor(i / 2)}`] });

function dictionary(additionalProperties: Raw | boolean) {
  return { type: "object", additionalProperties };
}

function patternChild(value: Raw) {
  return { type: "object", patternProperties: { "^child$": value } };
}

function requiredRow(properties: Raw) {
  return { type: "object", properties, required: Object.keys(properties) };
}

function nestedChoices(fixed: Raw, arm: Raw, ...others: Raw[]) {
  const groups = choices.map((_, i) => ({
    anyOf: [arm, requiredRow({ [`b${i}`]: { type: "number" } })],
  }));

  return { allOf: [fixed, ...groups, ...others].map(child) };
}

describe("Single-field intersection choices", () => {
  const colours = Array.from({ length: 64 }, (_, index) => ({
    anyOf: ["red", "blue"].map((colour) => ({
      type: "object",
      required: [`x${index}`],
      properties: {
        [`x${index}`]: { const: colour, description: `Choose ${colour}` },
        ...(index === 0 && {
          meta: {
            type: "object",
            properties: {
              id: { type: "integer", description: `${colour} id` },
            },
          },
        }),
      },
    })),
  }));

  it("keeps a shared open index alongside independent fields", async () => {
    const allOf = colours.slice(1, 18).map(({ anyOf }, i) => ({
      anyOf: anyOf.map(({ properties, required }) => ({
        ...dictionary(true),
        properties: {
          ...properties,
          "0": { type: "integer", format: "int64" },
        },
        ...(i > 0 && { required }),
      })),
    }));

    const source = schemaDocument("3.1.2", { Row: { allOf } });
    const result = await generateForMode(source, "standalone");
    expect(contents(result)).toContain("Choose red");
    expect(contents(result)).toContain("Choose blue");

    const diagnostics = await consumerDiagnostics(
      result,
      `
      declare const fields: Record<${colours
        .slice(2, 18)
        .map((_, i) => `"x${i + 2}"`)
        .join(" | ")}, "red">;
      const valid: api.Row = { ...fields, 0: 1n, x17: "blue", extra: true };
      type Optional = Assert<Equal<api.Row["x1"], "red" | "blue" | undefined>>;
      type Index = Assert<Equal<api.Row[string], unknown>>;
      const /*TS2322*/wrong/*end*/: api.Row["x17"] = "yellow";
      const /*TS2322*/integer/*end*/: api.Row[0] = 42;
      const /*TS2322*/missing/*end*/: api.Row = { x1: "red" };
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("keeps different indexes tied to their own fields", async () => {
    const allOf = colours.slice(1, 18).map(({ anyOf }) => ({
      anyOf: anyOf.map((arm, i) => ({
        ...arm,
        additionalProperties: i ? true : { type: "string" },
      })),
    }));

    const schemas = { Row: { allOf } };
    const source = schemaDocument("3.1.2", schemas);
    const blue = Object.fromEntries(allOf.map((_, i) => [`x${i + 1}`, "blue"]));

    const diagnostics = await consumerDiagnostics(
      await generateForMode(source, "default"),
      `
      const blue = ${JSON.stringify(blue)} as const;
      const open: api.Row = { ...blue, extra: 1 };
      const mixed: api.Row = { ...blue, x1: "red", extra: "text" };
      const stored = { ...blue, x17: "red", extra: 1 } as const;
      const /*TS2322*/invalid/*end*/: api.Row = stored;
      const /*TS2322*/other/*end*/: api.Row = { ...blue, x1: "red", extra: 1 };
      type Extra = Assert<Equal<api.Row[string], unknown>>;
      `
    );

    expect(diagnostics).toStrictEqual([]);

    const accepts = await validators("3.1.2", schemas);
    expect(accepts("Row", { ...blue, extra: 1 })).toBeTruthy();
    expect(accepts("Row", { ...blue, x17: "red", extra: 1 })).toBeFalsy();
  });

  it("shares non-object cases only where the choice accepts them", async () => {
    const arms = colours
      .slice(1, 18)
      .map(({ anyOf }) =>
        anyOf.map(({ required, properties }) => ({ required, properties }))
      );

    const schemas = {
      Any: { allOf: arms.map((anyOf) => ({ anyOf })) },
      One: { allOf: arms.map((oneOf) => ({ oneOf })) },
    };

    const source = schemaDocument("3.1.2", schemas);
    const result = await generateForMode(source, "standalone");

    const diagnostics = await consumerDiagnostics(
      result,
      `
      declare const fields: Record<${arms
        .map((_, i) => `"x${i + 1}"`)
        .join(" | ")}, "red">;
      const valid: api.One & api.Any = { ...fields, x1: "blue" };
      const scalar: api.Any = 42;
      const array: api.Any = [false];
      type Exclusive = Assert<Equal<Extract<null | false | 42 | "s" | [], api.One>, never>>;
      const /*TS2322*/wrong/*end*/: api.One["x17"] = "yellow";
      const /*TS2322*/missing/*end*/: api.Any = { x1: "red" };
      `
    );

    expect(diagnostics).toStrictEqual([]);

    const accepts = await validators("3.1.2", schemas);
    const row = Object.fromEntries(arms.map((_, i) => [`x${i + 1}`, "red"]));

    for (const name of ["Any", "One"]) {
      expect(accepts(name, row)).toBeTruthy();
      expect(accepts(name, { ...row, x17: "yellow" })).toBeFalsy();
      expect(accepts(name, 42)).toBe(name === "Any");
      expect(accepts(name, [])).toBe(name === "Any");
    }
  });

  it("uses the original constraints to count non-object matches through aliases", async () => {
    const red = { properties: { "0": { const: "red" } } };
    const blue = { properties: { "0": { const: "blue" } } };

    const schemas = {
      Blue: blue,
      Alias: ref("Blue"),
      Restricted: { ...blue, not: { type: "number" } },
      Guarded: { oneOf: [red, ref("Restricted")] },
      Other: { required: ["other"], not: { type: "number" } },
      Closed: {
        properties: { "0": { type: "string" } },
        additionalProperties: false,
        oneOf: [red, ref("Other")],
      },
      Short: { oneOf: [red, { ...blue, minLength: 3 }] },
      Exclusive: { oneOf: [red, ref("Alias")] },
    };

    const source = schemaDocument("3.1.2", schemas);

    const diagnostics = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
      const accepted: api.Guarded = 42;
      const closed: api.Closed = 42;
      const short: api.Short = "x";
      const blue: api.Exclusive = { 0: "blue" };
      const /*TS2322*/scalar/*end*/: api.Exclusive = 42;
      const /*TS2322*/array/*end*/: api.Exclusive = [];
      `
    );

    expect(diagnostics).toStrictEqual([]);

    const accepts = await validators("3.1.2", schemas);

    for (const name of ["Guarded", "Closed"]) {
      expect(accepts(name, 42)).toBeTruthy();
    }

    expect(accepts("Short", "x")).toBeTruthy();
    expect(accepts("Exclusive", 42)).toBeFalsy();
    expect(accepts("Exclusive", [])).toBeFalsy();
  });

  it("preserves nested descriptions alongside named alternatives", async () => {
    const [first] = colours;
    assert.isDefined(first);

    const [red, blue] = first.anyOf;
    assert.isDefined(red);
    assert.isDefined(blue);

    const source = schemaDocument("3.1.2", {
      Row: {
        allOf: [{ anyOf: [red, ref("Blue")] }, ...colours.slice(1, 17)],
      },
      Blue: blue,
    });

    const result = await generateForMode(source, "standalone");
    expect(contents(result)).toContain("red id");
    expect(contents(result)).toContain("blue id");
  });

  it("counts the product of unions in a shared field", async () => {
    const allOf = choices.map(({ anyOf }, i) => ({
      anyOf: anyOf.map((value, index) => ({
        type: "object",
        required: i === 0 ? ["x"] : ["x", `field${i}`],
        properties: {
          x: i === 0 ? value : { anyOf },
          ...(i > 0 && { [`field${i}`]: { const: index } }),
        },
      })),
    }));

    const source = schemaDocument("3.1.2", { Row: { allOf } });
    expect(failure(await Sta.generate({ source }))).toMatchObject(
      expansion("/components/schemas/Row")
    );
  });

  it("checks independent aliases of the same intersection on indexed reads", async () => {
    const integer = { type: "integer" };
    const pair = { allOf: [ref("A"), ref("B")] };
    const last = ref("Last");

    const column = (prefix: string) => ({
      anyOf: Array.from({ length: 18 }, (_, index) =>
        requiredRow({ [prefix + index]: integer })
      ),
    });

    const row = (first: Raw) => ({
      allOf: [first, last].map((value, index) => ({
        anyOf: [0, 1].map((tag) =>
          requiredRow({ child: value, [`tag${index}`]: { const: tag } })
        ),
      })),
    });

    const source = schemaDocument("3.1.2", {
      A: column("a"),
      B: column("b"),
      First: pair,
      Last: pair,
      Named: row(ref("First")),
      Mixed: row(pair),
    });

    const result = await generateForMode(source, "standalone");

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const named: api.Named["child"] = { a0: 1, b0: 2 };
      const mixed: api.Mixed["child"] = { a0: 1, b0: 2 };
      const /*TS2322*/missing/*end*/: api.Named["child"] = { a0: 1 };
      const /*TS2322*/wrong/*end*/: api.Mixed["child"] = { b0: 1 };
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("shares repeated inline choices inside overlapping fields", async () => {
    const source = schemaDocument("3.1.2", {
      Row: {
        allOf: colours.slice(1, 18).map(({ anyOf }) => ({
          anyOf: anyOf.map(({ required, properties }) => ({
            type: "object",
            required: [...required, "choice", "answer"],
            properties: {
              ...properties,
              answer: { type: ["string", "null"] },
              choice: { anyOf: alternatives(0) },
            },
          })),
        })),
      },
    });

    const result = await generateForMode(source, "standalone");

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const good: api.Row["choice"] = { b0: 1 };
      const /*TS2322*/wrong/*end*/: api.Row["choice"] = {};
      type Text = Assert<Equal<api.Row["answer"], string | null>>;
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("compacts independent choices in a repeated field", async () => {
    const allOf = colours.slice(1, 18).map((colour) => child(colour));
    const source = schemaDocument("3.1.2", { Row: { allOf } });
    const result = await generateForMode(source, "standalone");

    const diagnostics = await consumerDiagnostics(
      result,
      `
      type Value = Assert<Equal<api.Row["child"]["x17"], "red" | "blue">>;
      const /*TS2322*/wrong/*end*/: api.Row["child"] = { x1: "red" };
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("keeps independent options at a second level of shared fields", async () => {
    const allOf = colours.slice(1, 18).map(({ anyOf }) => ({
      anyOf: anyOf.map((item) => child(child(item))),
    }));

    const source = schemaDocument("3.1.2", { Row: { allOf } });
    const result = await generateForMode(source, "standalone");

    const diagnostics = await consumerDiagnostics(
      result,
      `
      type Fields = api.Row["child"]["child"];
      declare const values: Record<${colours
        .slice(1, 18)
        .map((_, i) => `"x${i + 1}"`)
        .join(" | ")},"red" | "blue">;
      const valid:api.Row = {child:{child:values}};
      const /*TS2322*/invalid/*end*/: Fields["x1"] = "green";
      const /*TS2322*/missing/*end*/: Fields = {x1:"red"};
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it.each(["const", "union"] as const)(
    "recognises equivalent nullable %s aliases in fixed columns",
    async (enumStyle) => {
      const allOf = colours.slice(1, 18).map(({ anyOf }, index) => ({
        anyOf: anyOf.map(({ required, properties }) => ({
          type: "object",
          required: [...required, "state"],
          properties: {
            ...properties,
            state: { enum: ["common", `state${index}`, null] },
          },
        })),
      }));

      const source = schemaDocument("3.1.2", { Row: { allOf } });
      const result = await pets({ source, client: false, enumStyle });

      const diagnostics = await consumerDiagnostics(
        result,
        `
      const valid: api.Row["state"] = "common";
      const empty: api.Row["state"] = null;
      const /*TS2322*/invalid/*end*/: api.Row["state"] = "state0";
      const /*TS2322*/wrong/*end*/: api.Row["x17"] = "green";
    `
      );

      expect(diagnostics).toStrictEqual([]);
    }
  );

  it("factors independent fields sharing a fixed tag", async () => {
    const allOf = ["name", "sku", "key"].map((name) => ({
      anyOf: taggedArms(name, 0, () => ({ const: 0 })),
    }));

    const source = schemaDocument("3.1.2", { Row: { allOf } });
    const result = await generateForMode(source, "standalone");

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const row: api.Row = {kind:0,name:"name40",sku:"sku6",key:"key2"};
      const /*TS2322*/wrong/*end*/: api.Row["sku"] = "invalid";
      const /*TS2322*/other/*end*/: api.Row["kind"] = 1;
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  const dictionaryField = (value: Raw, i: number) =>
    i < 8 ? dictionary(value) : requiredRow({ x: value });

  const layers = [
    { name: "objects", wrap: child, index: '["child"]' },
    {
      name: "intersections",
      wrap: (value: Raw, i: number) => ({
        allOf: [
          child(value),
          { type: "object", properties: { [`extra${i}`]: { type: "string" } } },
        ],
      }),
      index: '["child"]',
    },
    {
      name: "arrays",
      wrap: (items: Raw) => ({ type: "array", items }),
      index: "[number]",
    },
    {
      name: "tuples",
      wrap: (item: Raw) => ({
        type: "array",
        prefixItems: [item],
        items: false,
        minItems: 1,
      }),
      index: "[0]",
    },
    {
      name: "dictionaries",
      wrap: dictionary,
      index: "[string]",
    },
    {
      name: "dictionary values with named keys",
      wrap: dictionaryField,
      index: '["x"]',
    },
  ];

  it("accepts a projected field through the dictionary index", async () => {
    const allOf = colours
      .slice(1, 18)
      .map((value, i) => child(dictionaryField(value, i)));

    const source = schemaDocument("3.1.2", { Row: { allOf } });

    const diagnostics = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
      type Entry = api.Row["child"];
      declare const x: Entry["x"];
      const other: Entry[string] = {
        x1:"red", x2:"blue", x3:"red", x4:"blue",
        x5:"red", x6:"blue", x7:"red", x8:"blue"
      };
      const valid: Entry = {x, other};
      const /*TS2322*/incomplete/*end*/: Entry["x"] = other;
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("retains the declared union for a projected child, its sibling and the index", async () => {
    const Group = {
      anyOf: ["string", "number"].map((type) => requiredRow({ x0: { type } })),
    };

    const group = ref("Group");

    const first = {
      ...requiredRow({ child: group, other: group }),
      additionalProperties: group,
    };

    const allOf = [first, ...colours.slice(1, 17).map(child)];
    const source = schemaDocument("3.1.2", { Group, Row: { allOf } });

    const diagnostics = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
      declare const row: api.Row;
      declare const entry: api.Row[string];
      const childGroup: api.Group = row.child;
      const otherGroup: api.Group = row.other;
      const indexGroup: api.Group = entry;
      const copy: api.Row = { child: row.child, other: row.child, extra: row.child };
      const other: Extract<api.Row["other"], { x0: string }> = { x0: "ok" };
      const indexed: Extract<api.Row[string], { x0: number }> = { x0: 1 };
      type Text = Extract<api.Row["child"], { x0: string }>;
      type Choice = Assert<Equal<Text["x16"], "red" | "blue">>;
      const /*TS2322*/incomplete/*end*/: api.Row["child"] = row.other;
      const wrong: api.Row["other"] = { /*TS2322*/x0/*end*/: false };
      const invalid: api.Row[string] = { /*TS2322*/x0/*end*/: false };
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("applies each dictionary only to keys declared by other factors", async () => {
    const numeric = { type: "integer" };
    const entry = requiredRow({ a: numeric });
    const field = requiredRow({ b: numeric });
    const same = { ...dictionary(entry), properties: { own: field } };

    const source = schemaDocument("3.1.2", {
      Dictionary: same,
      Tree: {
        ...entry,
        properties: { a: numeric, next: ref("Tree") },
      },
      Nested: { allOf: [dictionary(ref("Tree")), child(field)] },
      Row: {
        allOf: [
          child(ref("Dictionary")),
          child({
            type: "object",
            properties: { x: field, "0": field, own: {} },
            required: ["x"],
          }),
        ],
      },
      Empty: {
        allOf: [
          child(dictionary(false)),
          child({ type: "object", properties: { x: field } }),
        ],
      },
      Zero: {
        allOf: [
          child({ ...dictionary(numeric), maxProperties: 0 }),
          child({ type: "object", properties: { x: {} } }),
        ],
      },
      Loose: { allOf: [dictionary(true), child(field)] },
      Conflict: {
        allOf: [dictionary(numeric), child({ type: "string" })],
      },
    });

    const result = await generateForMode(source, "standalone");

    const diagnostics = await consumerDiagnostics(
      result,
      `
      type Row = api.Row["child"];
      const full: Row["x"] = {a:1,b:2};
      const nested: api.Nested["child"] = {a:1,b:2,next:{a:3}};
      const /*TS2322*/incomplete/*end*/: api.Nested["child"] = {b:2};
      const ok: Row = {x:full, own:{b:3}};
      const optional: Row[0] = full;
      const omitted: Row[0] = undefined;
      const /*TS2322*/missingIndex/*end*/: Row["x"] = {b:1};
      const /*TS2322*/missingOptional/*end*/: Row[0] = {b:1};
      const /*TS2322*/missingNamed/*end*/: Row[0] = {a:1};
      const unmodified: api.Dictionary = {own:{b:1}, other:{a:1}};
      const loose: api.Loose["child"] = {b:1};
      type Conflict = Assert<Equal<api.Conflict["child"], never>>;
      type Absent = Assert<Equal<api.Empty["child"]["x"], undefined>>;
      type Zero = Assert<Equal<api.Zero["child"]["x"], undefined>>;
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("retains indexed and optional reads across 512 integer dictionaries", async () => {
    const integer = { type: "integer" };

    const allOf = Array.from({ length: 512 }, (_, i) => ({
      ...dictionary(integer),
      properties: { [`x${i}`]: integer },
    }));

    const source = schemaDocument("3.1.2", { Row: { allOf } });

    const diagnostics = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
      const empty: api.Row = {};
      const valid: api.Row = { x0: 1, x511: 2, other: 3 };
      type Last = Assert<Equal<api.Row["x511"], number | undefined>>;
      type Index = Assert<Equal<api.Row[string], number>>;
      const /*TS2322*/wrong/*end*/: api.Row["x0"] = "x";
      const /*TS2322*/extra/*end*/: api.Row[string] = 1n;
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("projects the one incompatible key across 512 integer dictionaries", async () => {
    const integer = { type: "integer" };

    const allOf = Array.from({ length: 512 }, (_, i) => ({
      ...dictionary(integer),
      properties: { [`x${i}`]: i === 0 ? { type: "string" } : integer },
    }));

    const schemas = { Row: { allOf } };
    const source = schemaDocument("3.1.2", schemas);
    const result = await generateForMode(source, "standalone");

    expect(result.diagnostics).toMatchObject([
      {
        code: "SCHEMA_APPROXIMATION",
        source: { pointer: "/components/schemas/Row/allOf/0" },
      },
    ]);

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const empty: api.Row = {};
      const valid: api.Row = { x1: 1, x511: 2, other: 3 };
      type Conflict = Assert<Equal<api.Row["x0"], undefined>>;
      type Last = Assert<Equal<api.Row["x511"], number | undefined>>;
      type Index = Assert<Equal<api.Row[string], number>>;
      const bad: api.Row = { /*TS2322*/x0/*end*/: "x" };
      const /*TS2322*/wrong/*end*/: api.Row["x0"] = 1;
      const /*TS2322*/extra/*end*/: api.Row[string] = false;
      `
    );

    expect(diagnostics).toStrictEqual([]);

    const accepts = await validators("3.1.2", schemas);

    expect([
      accepts("Row", { x1: 1, x511: 2, other: 3 }),
      accepts("Row", { x0: "x" }),
      accepts("Row", { x0: 1 }),
      accepts("Row", { other: 1.5 }),
    ]).toStrictEqual([true, false, false, false]);
  });

  it("checks all declarations of a required key against numeric and open indexes", async () => {
    const integer = { type: "integer" };
    const numeric = { type: "number" };

    const anyOf = [{ type: "string" }, integer].map((value) => ({
      ...dictionary(numeric),
      ...requiredRow({ key: value }),
    }));

    const open = [true, {}];

    const fields = Array.from({ length: 512 }, (_, i) => ({
      ...dictionary(open[i] ?? numeric),
      properties: { [`x${i}`]: { ...integer, description: `Count ${i}` } },
    }));

    const source = schemaDocument("3.1.2", {
      Row: { allOf: [{ anyOf }, ...fields] },
    });

    const result = await generateForMode(source, "standalone");
    expect(contents(result)).toContain("Count 511");

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const valid: api.Row = { key: 1, x0: 2, x511: 3, other: 0.5 };
      type Required = Assert<Equal<api.Row["key"], number>>;
      type Optional = Assert<Equal<api.Row["x511"], number | undefined>>;
      const /*TS2322*/missing/*end*/: api.Row = {};
      const /*TS2322*/wrong/*end*/: api.Row["key"] = "x";
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("projects incompatible optional fields across 512 integer dictionaries", async () => {
    const allOf = Array.from({ length: 512 }, (_, i) => ({
      ...dictionary({ type: "integer" }),
      properties: { [`x${i}`]: { type: "string" } },
    }));

    const schemas = { Row: { allOf } };
    const source = schemaDocument("3.1.2", schemas);
    const result = await generateForMode(source, "standalone");

    expect(result.diagnostics).toMatchObject(
      allOf.map((_, i) => ({
        code: "SCHEMA_APPROXIMATION",
        source: { pointer: `/components/schemas/Row/allOf/${i}` },
      }))
    );

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const empty: api.Row = {};
      const valid: api.Row = { other: 3 };
      type First = Assert<Equal<api.Row["x0"], undefined>>;
      type Last = Assert<Equal<api.Row["x511"], undefined>>;
      const text: api.Row = { /*TS2322*/x0/*end*/: "x" };
      const numeric: api.Row = { /*TS2322*/x511/*end*/: 1 };
      const /*TS2322*/extra/*end*/: api.Row[string] = false;
      const wrong: api.Row = { /*TS2322*/other/*end*/: false };
      `
    );

    expect(diagnostics).toStrictEqual([]);

    const accepts = await validators("3.1.2", schemas);

    expect([
      accepts("Row", {}),
      accepts("Row", { other: 3 }),
      accepts("Row", { other: "x" }),
      accepts("Row", { x0: "x" }),
      accepts("Row", { x511: 1 }),
    ]).toStrictEqual([true, true, false, false, false]);
  });

  it("keeps each applicable scalar index when declarations overlap", async () => {
    const text = { type: "string" };
    const integer = { type: "integer" };
    const either = { type: ["string", "integer"] };
    const left = { label: text, first: either };
    const right = { label: text, second: either };

    const allOf = [
      {
        ...dictionary(integer),
        properties: { ...left, both: either },
        required: ["label", "first"],
      },
      { ...dictionary(integer), properties: { ...left, ...right } },
      { ...dictionary(text), properties: { ...right, both: either } },
      { ...dictionary(text), properties: right },
    ];

    const source = schemaDocument("3.1.2", { Row: { allOf } });

    const diagnostics = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
      const valid: api.Row = { label: "x", first: "y", second: 1 };
      type Own = Assert<Equal<api.Row["label"], string>>;
      type First = Assert<Equal<api.Row["first"], string>>;
      type Second = Assert<Equal<api.Row["second"], number | undefined>>;
      type Both = Assert<Equal<api.Row["both"], undefined>>;
      const /*TS2322*/missing/*end*/: api.Row = { label: "x" };
      const /*TS2322*/wrong/*end*/: api.Row["first"] = 1;
      const /*TS2322*/extra/*end*/: api.Row["second"] = "x";
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it(
    "keeps the graph limit for 512 formatted dictionary indexes",
    { timeout: 30_000 },
    async () => {
      const allOf = Array.from({ length: 512 }, (_, i) => ({
        ...dictionary({ type: "integer", format: "int64" }),
        properties: { [`x${i}`]: { type: "string" } },
      }));

      const source = schemaDocument("3.1.2", { Row: { allOf } });
      const result = await Sta.generate({ source, client: false });

      const issue = failure(result);
      expect(issue?.code).toBe("SCHEMA_EXPANSION");
      expect(issue?.message).toContain("1000000 graph operations");
      expect(issue?.source?.pointer).toMatch(
        /^\/components\/schemas\/Row\/allOf\/\d+\/additionalProperties$/u
      );
    }
  );

  it.each([
    { choice: "anyOf", count: 17, nullable: false },
    { choice: "oneOf", count: 65, nullable: true },
  ])(
    "keeps independent $choice literals under a shared string index",
    async ({ choice, count, nullable }) => {
      const index = dictionary({
        type: nullable ? ["string", "null"] : "string",
      });

      const keys = Array.from({ length: count }, (_, i) => `x${i}`);

      const allOf = keys.map((name) => ({
        [choice]: ["a", "b"].map((value) => ({
          ...index,
          ...requiredRow({ [name]: { const: value } }),
        })),
      }));

      const source = schemaDocument("3.1.2", {
        Row: { type: "object", allOf },
      });

      const diagnostics = await consumerDiagnostics(
        await generateForMode(source, "standalone"),
        `
      declare const fields: Record<${keys.map((name) => `"${name}"`).join(" | ")}, "a">;
      const valid: api.Row = { ...fields, x0: "b", other: "text" };
      type Last = Assert<Equal<api.Row["x${count - 1}"], "a" | "b">>;
      type Index = Assert<Equal<api.Row[string], ${nullable ? "string | null" : "string"}>>;
      const /*TS2322*/wrong/*end*/: api.Row["x0"] = "text";
      const /*TS2322*/missing/*end*/: api.Row = { x0: "a" };
      const /*TS2322*/extra/*end*/: api.Row[string] = false;
      `
      );

      expect(diagnostics).toStrictEqual([]);
    }
  );

  it("retains dictionary constraints when a plugin changes a scalar", async () => {
    const text = { type: "string" };

    const allOf = ["x", "y"].map((name) => ({
      ...dictionary(text),
      properties: { [name]: text },
    }));

    const source = schemaDocument("3.1.2", { Row: { allOf } });

    const result = await pets({
      source,
      client: false,
      plugins: [
        {
          name: "counter",
          mapScalar: ({ source: location }) =>
            location.pointer.endsWith("/0/additionalProperties")
              ? "number"
              : undefined,
        },
      ],
    });

    const diagnostics = await consumerDiagnostics(
      result,
      `
      type Own = Assert<Equal<api.Row["x"], string | undefined>>;
      type Other = Assert<Equal<api.Row["y"], undefined>>;
      const /*TS2322*/invalid/*end*/: api.Row["y"] = "text";
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it(
    "keeps distinct field constraints across many dictionaries",
    { timeout: 30_000 },
    async () => {
      const integer = { type: "integer" };

      const allOf = Array.from({ length: 257 }, (_, i) => ({
        ...dictionary(integer),
        properties: { [`x${i}`]: integer },
      }));

      const source = schemaDocument("3.1.2", {
        Row: {
          allOf: [
            ...allOf,
            requiredRow({ x0: { const: 7, description: "Fixed count" } }),
            patternChild({ type: ["integer", "string"] }),
          ],
        },
        Wide: {
          allOf: allOf.map((part, i) => ({
            ...part,
            ...(i % 3 === 0 && dictionary({ ...integer, format: "int64" })),
          })),
        },
      });

      const result = await generateForMode(source, "standalone");
      expect(contents(result)).toContain("Fixed count");

      const diagnostics = await consumerDiagnostics(
        result,
        `
      const full: api.Row = { x0: 7, x256: 2, child: 1, other: 3 };
      const /*TS2322*/missing/*end*/: api.Row = {};
      type Fixed = Assert<Equal<api.Row["x0"], 7>>;
      type Optional = Assert<Equal<api.Row["x256"], number | undefined>>;
      type Pattern = Assert<Equal<api.Row["child"], number | undefined>>;
      const /*TS2322*/bad/*end*/: api.Row[string] = "x";
      const wide: api.Wide = { x0: 1n, x256: 2n, other: 3n };
      const /*TS2322*/lossy/*end*/: api.Wide["x256"] = 1;
      `
      );

      expect(diagnostics).toStrictEqual([]);
    }
  );

  it("keeps nested pattern constraints when identical fields use different indexes", async () => {
    const x = {
      type: "object",
      patternProperties: { "^s": { type: "string" } },
    };

    const source = schemaDocument("3.1.2", {
      Row: {
        allOf: [
          { ...dictionary({ type: "integer" }), properties: { x } },
          { ...dictionary(true), properties: { x } },
        ],
      },
    });

    const diagnostics = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
      type Entry = NonNullable<api.Row["x"]>;
      const valid: Entry = { score: "3", other: 4 };
      const /*TS2322*/invalid/*end*/: Entry["score"] = 3;
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("applies dictionary values to literal pattern keys on indexed reads", async () => {
    const integer = { type: "integer" };
    const counts = dictionary(integer);
    const key = patternChild({ type: ["integer", "string"] });

    const schemas = {
      Labels: patternChild(requiredRow({ label: { type: "string" } })),
      Records: dictionary(requiredRow({ id: integer })),
      Combined: { allOf: [ref("Records"), ref("Labels")] },
      Quantity: { allOf: [counts, key] },
      Closed: { allOf: [counts, { ...key, additionalProperties: false }] },
      RequiredKey: { allOf: [counts, { ...key, required: ["child"] }] },
      Loose: { allOf: [dictionary(true), key] },
      Forbidden: { allOf: [dictionary(false), key] },
      Prefix: {
        allOf: [{ type: "object", patternProperties: { "^ch": integer } }, key],
      },
      Overlap: {
        allOf: [
          { ...counts, patternProperties: { "^ch": { const: "ok" } } },
          key,
        ],
      },
      Values: {
        allOf: [
          { anyOf: [dictionary({ const: 1 }), dictionary({ const: 2 })] },
          key,
        ],
      },
      Fields: {
        allOf: [counts, { anyOf: [key, patternChild({ const: "other" })] }],
      },
    };

    const source = schemaDocument("3.1.2", schemas);

    const diagnostics = await consumerDiagnostics(
      await generateForMode(source, "zod"),
      `
      const parsed = api.CombinedSchema.parse({child:{id:1,label:"ok"}});
      const id: number = parsed.child!.id;
      const label: string = parsed.child!.label;
      const full: api.Combined["child"] = {id:1,label:"ok"};
      const /*TS2322*/incomplete/*end*/: api.Combined["child"] = {label:"ok"};
      const open: api.Quantity = {child:1, other:2};
      const closed: api.Closed = {};
      const /*TS2322*/badOpen/*end*/: api.Quantity["child"] = "x";
      const /*TS2322*/badClosed/*end*/: api.Closed["child"] = "x";
      type RequiredKey = Assert<Equal<api.RequiredKey["child"], number>>;
      type Loose = Assert<Equal<api.Loose["child"], string | number | undefined>>;
      type Absent = Assert<Equal<api.Forbidden["child"], undefined>>;
      type Prefix = Assert<Equal<api.Prefix["child"], number | undefined>>;
      type Overlap = Assert<Equal<api.Overlap["child"], "ok" | undefined>>;
      type Values = Assert<Equal<api.Values["child"], 1 | 2 | undefined>>;
      type Fields = Assert<Equal<api.Fields["child"], number | undefined>>;
      `
    );

    expect(diagnostics).toStrictEqual([]);
    const accepts = await validators("3.1.2", schemas);
    expect(accepts("Combined", { child: { id: 1, label: "ok" } })).toBeTruthy();
    expect(accepts("Combined", { child: { label: "ok" } })).toBeFalsy();
    expect(accepts("Quantity", { child: "x" })).toBeFalsy();
    expect(accepts("Overlap", { child: "ok", other: 1 })).toBeTruthy();
  });

  it.each(["standalone", "default", "zod"] as const)(
    "preserves nested dictionary choices under a literal pattern in %s",
    async (mode) => {
      const allOf = colours
        .slice(1, 18)
        .map((value, i) => (i < 8 ? dictionary(value) : patternChild(value)));

      const source = schemaDocument("3.1.2", {
        Row: { allOf },
        Mandatory: { allOf, required: ["child"] },
        Typed: {
          allOf: [
            ...allOf,
            {
              ...dictionary({ type: "object" }),
              properties: { other: { type: "object" } },
            },
          ],
        },
      });

      const directory = await writeClient(await generateForMode(source, mode));

      const diagnostics = await checkSource(
        join(directory, "consumer.ts"),
        `
        import type * as api from "./index.ts";
        type Item = NonNullable<api.Row["child"]>;
        declare const item: Item;
        const first: "red" | "blue" = item.x1;
        const last: "red" | "blue" = item.x17;
        const /*TS2322*/wrong/*end*/: Item["x8"] = "green";
        const valid: api.Row = {child:item};
        const empty: api.Row = {};
        const typed: api.Typed = {child:item, other:item};
        const /*TS2322*/badField/*end*/: api.Typed["other"] = {};
        const /*TS2322*/wrongIndex/*end*/: api.Typed[string] = {};
        declare const value: api.Mandatory["child"];
        const required: api.Mandatory = {child:value};
        `,
        {
          noEmit: true,
          strict: true,
          rewriteRelativeImportExtensions: true,
          exactOptionalPropertyTypes: mode !== "standalone",
        }
      );

      expect(diagnostics).toStrictEqual([]);
    }
  );

  it.each(["inline", "aliased"])(
    "compacts repeated %s choices across pattern and dictionary values",
    async (kind) => {
      const schemas: Raw = {};

      const allOf = colours.slice(1, 18).map((value, i) => {
        if (kind === "inline") {
          return i < 8
            ? dictionary(value)
            : { ...dictionary(value), ...patternChild(value) };
        }

        const name = `Colour${i}`;
        schemas[name] = value;
        schemas[`Alias${i}`] = ref(name);

        return { ...dictionary(ref(name)), ...patternChild(ref(`Alias${i}`)) };
      });

      const source = schemaDocument("3.1.2", { ...schemas, Row: { allOf } });

      const diagnostics = await consumerDiagnostics(
        await generateForMode(source, "standalone"),
        `
        type Child = NonNullable<api.Row["child"]>;
        type Entry = api.Row[string];
        type First = Assert<Equal<Child["x1"], "red" | "blue">>;
        type Last = Assert<Equal<Entry["x17"], "red" | "blue">>;
        declare const child: Child;
        declare const other: Entry;
        const valid: api.Row = {child:other, other:child};
        const /*TS2322*/wrong/*end*/: Child["x17"] = "green";
        const /*TS2322*/missing/*end*/: Entry = { x1: "red" };
        `
      );

      expect(diagnostics).toStrictEqual([]);
    }
  );

  it("keeps repeated pattern and index enum choices nominal", async () => {
    const allOf = [ref("Either"), ...colours.slice(1, 17)].map((value) => ({
      ...dictionary(value),
      ...patternChild(value),
    }));

    const source = schemaDocument("3.1.2", {
      Left: { enum: ["left", "both"] },
      Right: { enum: ["right", "both"] },
      Either: {
        anyOf: ["Left", "Right"].map((name) =>
          requiredRow({ state: ref(name) })
        ),
      },
      Row: { allOf },
    });

    const diagnostics = await consumerDiagnostics(
      await pets({ source, client: false, enumStyle: "enum" }),
      `
      type Child = NonNullable<api.Row["child"]>;
      const left: Child["state"] = api.Left.Left;
      const right: api.Row[string]["state"] = api.Right.Right;
      const /*TS2322*/raw/*end*/: Child["state"] = "left";
      const /*TS2322*/both/*end*/: api.Row[string]["state"] = "both";
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("keeps dictionary constraints in their own alternatives", async () => {
    const field = requiredRow({ key: {} });

    const choice = {
      anyOf: [dictionary({ const: 1 }), dictionary({ const: 2 })],
    };

    const source = schemaDocument("3.1.2", {
      Values: {
        allOf: [
          child(choice),
          child({ ...field, additionalProperties: { type: "string" } }),
        ],
      },
      Both: {
        allOf: [
          child(choice),
          child({
            anyOf: [
              requiredRow({ key: { type: "integer" } }),
              requiredRow({ key: { type: "boolean" } }),
            ],
          }),
        ],
      },
      Fields: {
        allOf: [
          child(dictionary({ type: "integer" })),
          child({ anyOf: [field, requiredRow({ key: { const: 2 } })] }),
        ],
      },
      Either: {
        allOf: [
          child({
            anyOf: [
              dictionary({ const: 1 }),
              requiredRow({ key: { const: "free" } }),
            ],
          }),
          child(field),
        ],
      },
    });

    const diagnostics = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
      const valid: api.Values = { child: { key: 1 } };
      const free: api.Either = { child: { key: "free" } };
      type Keys = Assert<Equal<api.Values["child"]["key"], 1 | 2>>;
      type Field = Assert<Equal<api.Fields["child"]["key"], number>>;
      type Both = Assert<Equal<api.Both["child"]["key"], 1 | 2>>;
      const /*TS2322*/invalid/*end*/: api.Either["child"]["key"] = 2;
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it.each(layers)("bounds products inside $name", async ({ wrap }) => {
    const allOf = choices.map((value, i) => child(wrap(value, i)));
    const source = schemaDocument("3.1.2", { Row: { allOf } });
    expect(failure(await Sta.generate({ source }))).toMatchObject(
      expansion("/components/schemas/Row")
    );
  });

  it.each(layers)(
    "preserves independent choices inside $name",
    async ({ wrap, index }) => {
      const allOf = colours
        .slice(1, 18)
        .map((value, i) => child(wrap(value, i)));

      const source = schemaDocument("3.1.2", { Row: { allOf } });
      const result = await generateForMode(source, "standalone");

      const diagnostics = await consumerDiagnostics(
        result,
        `
      type Item = api.Row["child"]${index};
      type Value = Assert<Equal<Item["x17"], "red" | "blue">>;
      const /*TS2322*/wrong/*end*/: Item["x1"] = "green";
      const /*TS2322*/missing/*end*/: Item = { x17: "blue" };
    `
      );

      expect(diagnostics).toStrictEqual([]);
    }
  );

  it.each(["const", "enum", "const-enum", "union"] as const)(
    "intersects literal domains with %s declarations",
    async (enumStyle) => {
      const enums = choices.map((_, i) => ({ enum: ["common", `item${i}`] }));

      const values = choices.map((_, i) => ({
        anyOf: [{ type: "boolean" }, { const: "common" }, { const: i }],
      }));

      const source = schemaDocument("3.1.2", {
        Shared: { allOf: enums },
        Choice: { allOf: values },
        List: { allOf: enums.map((items) => ({ type: "array", items })) },
      });

      const result = await pets({ source, client: false, enumStyle });

      const diagnostics = await consumerDiagnostics(
        result,
        `
        const same: api.Shared = "common";
        const list: api.List = ["common"];
        const flag: api.Choice = false;
        const shared: api.Choice = "common";
        const /*TS2322*/wrong/*end*/: api.Shared = "item1";
        const /*TS2322*/partial/*end*/: api.Choice = 0;
        const /*TS2322*/item/*end*/: api.List[number] = "item2";
      `
      );

      expect(diagnostics).toStrictEqual([]);
    }
  );

  it("keeps a repeated boolean column when aligning tuples", async () => {
    const allOf = colours.slice(1, 18).map((value) =>
      child({
        type: "array",
        prefixItems: [value, { type: "boolean" }],
        items: false,
        minItems: 2,
      })
    );

    const result = await generateForMode(
      schemaDocument("3.1.2", { Row: { allOf } }),
      "standalone"
    );

    const diagnostics = await consumerDiagnostics(
      result,
      `
      type Pair = api.Row["child"];
      type Flag = Assert<Equal<Pair[1], boolean>>;
      const /*TS2322*/wrong/*end*/: Pair[0]["x1"] = "green";
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("aligns tuple positions before reading a union of all items", async () => {
    const allOf = choices.map(({ anyOf }) =>
      child({ type: "array", prefixItems: anyOf, minItems: 2, items: false })
    );

    const source = schemaDocument("3.1.2", { Row: { allOf } });
    const result = await generateForMode(source, "standalone");

    const diagnostics = await consumerDiagnostics(
      result,
      `
      type Pair = api.Row["child"];
      type Item = Pair[number];
      declare const left: Record<${choices.map((_, i) => `"a${i}"`).join(" | ")}, number>;
      declare const right: Record<${choices.map((_, i) => `"b${i}"`).join(" | ")}, number>;
      const pair: Pair = [left, right];
      const first: Item = left;
      const last: Item = right;
      const /*TS2322*/wrong/*end*/: Pair[0] = right;
      const /*TS2322*/missing/*end*/: Item = {};
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("counts array elements alongside tuple rest items", async () => {
    const allOf = choices.map((items, i) =>
      child({
        type: "array",
        items,
        ...(i > 0 && { prefixItems: [{ type: "object" }] }),
      })
    );

    const source = schemaDocument("3.1.2", { Row: { allOf } });
    expect(failure(await Sta.generate({ source }))).toMatchObject(
      expansion("/components/schemas/Row")
    );
  });

  it("keeps the prefix independent when it overlaps an unbounded rest", async () => {
    const allOf = colours.slice(1, 18).map((items, i) =>
      child({
        type: "array",
        items,
        ...(i > 0 && {
          prefixItems: [
            { type: "object", properties: { flag: { type: "boolean" } } },
          ],
          minItems: 1,
        }),
      })
    );

    const source = schemaDocument("3.1.2", { Row: { allOf } });
    const result = await generateForMode(source, "standalone");

    const diagnostics = await consumerDiagnostics(
      result,
      `
      type Sequence = api.Row["child"];
      const first: Sequence[0] = { x1: "blue", flag: true };
      type Tail = Assert<Equal<Sequence[1]["x17"], "red" | "blue">>;
      const /*TS2322*/missing/*end*/: Sequence[1] = { x1: "blue" };
      const /*TS2322*/empty/*end*/: Sequence = [];
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it.each(["correlated", "joined", "nested", "fully joined"])(
    "counts choices below %s union arms",
    async (condition) => {
      const allOf = choices.map((value, i) => {
        const nested = condition === "nested";

        const matched =
          condition === "fully joined" || i < (condition === "joined" ? 2 : 1);

        const anyOf = [0, 1].map((n) => ({
          type: "object",
          properties: {
            child: value,
            [`field${i}`]: { const: n },
            ...(matched && { tag: { const: n } }),
          },
          required: ["child", `field${i}`, ...(matched ? ["tag"] : [])],
        }));

        return nested ? child(i === 0 ? { anyOf } : child(value)) : { anyOf };
      });

      const source = schemaDocument("3.1.2", { Row: { allOf } });
      expect(failure(await Sta.generate({ source }))).toMatchObject(
        expansion("/components/schemas/Row")
      );
    }
  );

  it("retains the field requirements of each alternative while reducing its child", async () => {
    const first = colours.at(1);
    const second = colours.at(18);
    assert.isDefined(first);
    assert.isDefined(second);

    const arms = {
      anyOf: [
        {
          type: "object",
          required: ["kind", "child"],
          properties: { kind: { const: "first" }, child: first },
        },
        {
          type: "object",
          required: ["kind", "child"],
          properties: { kind: { const: "second" }, child: second },
        },
      ],
    };

    const allOf = [ref("Either"), ...colours.slice(2, 18).map(child)];
    const source = schemaDocument("3.1.2", { Row: { allOf }, Either: arms });
    const result = await generateForMode(source, "standalone");

    const diagnostics = await consumerDiagnostics(
      result,
      `
      declare const fields:Record<${colours
        .slice(2, 18)
        .map((_, i) => `"x${i + 2}"`)
        .join(" | ")}, "blue">;
      declare const first:typeof fields & {x1:"red"};
      declare const second:typeof fields & {x18:"red"};
      const left:api.Row = {kind:"first",child:first};
      const right:api.Row = {kind:"second",child:second};
      type Check = Assert<Equal<api.Row["child"]["x11"],"red"|"blue">>;
      const /*TS2322*/bad/*end*/: api.Row = {kind:"second",child:first};
      const /*TS2322*/missing/*end*/:api.Row["child"] = fields;
      const original:api.Either={kind:"first",child:{x1:"blue"}};
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it.each(["root", "nested"])(
    "keeps enum intersections structural after splitting a %s choice",
    async (location) => {
      const anyOf = ["first", "last"].map((kind, i) => {
        const variant = colours.at(i === 0 ? 1 : 18);
        assert.isDefined(variant);

        return {
          type: "object",
          properties: {
            kind: { const: kind },
            state: ref("Left"),
            child: variant,
          },
          required: ["kind", "state", "child"],
        };
      });

      const parts = [
        ref("Either"),
        ...colours.slice(2, 18).map(child),
        {
          type: "object",
          properties: { state: ref("Right") },
          required: ["state"],
        },
      ];

      const source = schemaDocument("3.1.2", {
        Row: { allOf: location === "root" ? parts : parts.map(child) },
        Either: { anyOf },
        Left: { enum: ["left", "both"] },
        Right: { enum: ["right", "both"] },
      });

      const result = await pets({ source, client: false, enumStyle: "enum" });

      const diagnostics = await consumerDiagnostics(
        result,
        `
        type Row = api.Row${location === "root" ? "" : '["child"]'};
        const shared: Row["state"] = "both";
        const value: Row["child"]["x2"] = "blue";
        const /*TS2322*/left/*end*/: Row["state"] = "left";
        const /*TS2322*/right/*end*/: Row["state"] = "right";
        const /*TS2322*/wrong/*end*/: Row["child"]["x2"] = "green";
        const /*TS2322*/raw/*end*/: api.Either["state"] = "both";
      `
      );

      expect(diagnostics).toStrictEqual([]);
    }
  );

  it("compacts nested choices after joining every tag", async () => {
    const allOf = colours.slice(1, 18).map((value, i) => ({
      anyOf: [0, 1].map((n) => ({
        type: "object",
        required: ["tag", "child", `field${i}`],
        properties: {
          tag: { const: n },
          child: value,
          [`field${i}`]: { const: n },
        },
      })),
    }));

    const result = await generateForMode(
      schemaDocument("3.1.2", { Row: { allOf } }),
      "standalone"
    );

    const diagnostics = await consumerDiagnostics(
      result,
      `
      type Item = api.Row["child"];
      const colour: Item["x17"] = "red";
      const /*TS2322*/wrong/*end*/: Item["x17"] = "green";
      const /*TS2322*/missing/*end*/: Item = {};
      type First = Extract<api.Row, {tag:0}>;
      const /*TS2322*/mixed/*end*/: First["field1"] = 1;
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it.each(["direct", "named"])(
    "recognises a %s alternative already required by the intersection",
    async (variant) => {
      const allOf = choices.map((choice) => ({
        anyOf: [
          ref(variant === "direct" ? "Required" : "Optional"),
          ...choice.anyOf,
        ],
      }));

      const source = schemaDocument("3.1.2", {
        Required: {
          allOf: [
            child({ type: "number" }),
            {
              type: "object",
              required: ["flag"],
              properties: { flag: { type: "boolean" } },
            },
          ],
        },
        Optional: { anyOf: [ref("Required"), child({ type: "string" })] },
        Row: { allOf: [...allOf, ref("Required")] },
      });

      const result = await generateForMode(source, "standalone");

      const diagnostics = await consumerDiagnostics(
        result,
        `
        const valid: api.Row = { child: 1, a0: 2, flag: true };
        const /*TS2322*/wrong/*end*/: api.Row["child"] = "one";
        const /*TS2322*/missing/*end*/: api.Row = {};
      `
      );

      expect(diagnostics).toStrictEqual([]);
    }
  );

  it("applies nested reductions inside a generated field alias", async () => {
    const allOf = [
      ...colours.slice(1, 18).map(child),
      child(child({ allOf: colours.slice(18, 35) })),
    ];

    const result = await generateForMode(
      schemaDocument("3.1.2", { Row: { allOf } }),
      "standalone"
    );

    const diagnostics = await consumerDiagnostics(
      result,
      `
      type Nested = api.Row["child"]["child"];
      const valid: Nested["x34"] = "red";
      const /*TS2322*/invalid/*end*/: Nested["x34"] = "green";
      const /*TS2322*/missing/*end*/: Nested = { x18: "blue" };
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("keeps independent values precise alongside matching tags", async () => {
    const source = schemaDocument("3.1.2", {
      Row: {
        type: "object",
        allOf: [
          ...colours,
          { anyOf: taggedArms("name").slice(0, 2) },
          { anyOf: taggedArms("sku").slice(0, 2) },
        ],
      },
    });

    const result = await generateForMode(source, "standalone");
    expect(contents(result)).toContain("Choose red");
    expect(contents(result)).toContain("Choose blue");
    expect(contents(result)).toContain("red id");
    expect(contents(result)).toContain("blue id");

    const diagnostics = await consumerDiagnostics(
      result,
      `
      declare const fields: Record<${colours.map((_, i) => `"x${i}"`).join(" | ")}, "red" | "blue">;
      const row: api.Row = { ...fields, kind: 0, name: "name0", sku: "sku0" };
      type Last = Assert<Equal<api.Row["x63"], "red" | "blue">>;
      const /*TS2322*/wrong/*end*/: api.Row["x0"] = "green";
      const /*TS2322*/missing/*end*/: api.Row = { kind: 0, name: "name0", sku: "sku0" };
      declare const crossed: { kind: 0, name: "name0", sku: "sku1" };
      const /*TS2322*/bad/*end*/: api.Row = { ...fields, ...crossed };
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("preserves optional keys, nulls and object guards", async () => {
    const allOf = colours.slice(0, 17).map(({ anyOf }, i) => ({
      anyOf: [
        ...anyOf.map(({ properties }) => ({ type: "object", properties })),
        { type: "object", properties: { [`x${i}`]: { const: null } } },
      ],
    }));

    const source = schemaDocument("3.1.2", { Row: { allOf } });
    const result = await generateForMode(source, "standalone");

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const empty: api.Row = {};
      const row: api.Row = { x0: "red", x8: null, x16: "blue" };
      type Last = Assert<Equal<api.Row["x16"], "red" | "blue" | null | undefined>>;
      type NoArray = Assert<Equal<Extract<[], api.Row>, never>>;
      type NoUndefined = Assert<Equal<Extract<{ x0: undefined }, api.Row>, never>>;
      const /*TS2322*/wrong/*end*/: api.Row["x0"] = "green";
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("keeps recursive aliases and enum projections local to the product", async () => {
    const arm = (state: Raw) => ({
      type: "object",
      required: ["state"],
      properties: { state, previous: ref("Row") },
    });

    const source = schemaDocument("3.1.2", {
      Row: {
        allOf: [ref("Either"), ...colours.slice(0, 16), arm(ref("Right"))],
      },
      Either: { anyOf: [ref("First"), ref("Second")] },
      First: arm(ref("Left")),
      Second: arm({ const: null }),
      Left: { enum: ["left", "both"] },
      Right: { enum: ["right", "both"] },
    });

    const result = await pets({ source, client: false, enumStyle: "enum" });

    const diagnostics = await consumerDiagnostics(
      result,
      `
      declare const row: api.Row;
      const field: api.Row["state"] = "both";
      const previous: api.Either = { state: api.Left.Left, previous: row };
      const empty: api.Either = { state: null };
      const /*TS2322*/raw/*end*/: api.First["state"] = "both";
      const /*TS2322*/invalid/*end*/: api.Row["state"] = "left";
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  const ownKey = {
    type: "object",
    required: ["toString"],
    properties: { toString: {} },
  };

  it("keeps the names of optional keys when one open anyOf arm covers the others", async () => {
    const common = { id: { type: "string" }, toString: {} };

    const allOf = choices.map((_, i) => ({
      anyOf: [
        requiredRow({ ...common, [`a${i}`]: { type: "number" } }),
        requiredRow(common),
      ],
    }));

    const source = schemaDocument("3.1.2", { Row: { allOf } });
    const result = await generateForMode(source, "standalone");

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const minimal:api.Row={id:"a",toString:1};
      const other:api.Row={id:"b",toString:true,a0:false,a16:3};
      const wrong:api.Row={/*TS2322*/id/*end*/:1,toString:"x"};
      const /*TS2322*/missing/*end*/:api.Row={id:"a"};
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it.each([
    [7, 5],
    [2, 257],
  ])("keeps the keys of %i implied %i-way choices", async (count, width) => {
    const base = requiredRow({ kind: { const: "k" } });

    const groups = Array.from({ length: count }, (_, i) => ({
      anyOf: [
        base,
        ...Array.from({ length: width - 1 }, (_arm, j) =>
          requiredRow({
            ...(j > 0 && { kind: { const: j } }),
            [`b${i}`]: { type: "number" },
          })
        ),
      ],
    }));

    const source = schemaDocument("3.1.2", {
      Row: { allOf: [base, ...groups].map(child) },
    });

    const diagnostics = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
      const minimal: api.Row = { child: { kind: "k" } };
      const fresh: api.Row = { child: { kind: "k", b0: 3 } };
      const stored = { child: { kind: "k", b0: false } } as const;
      const saved: api.Row = stored;
      type Extra = Assert<Equal<api.Row["child"]["b${count - 1}"], unknown>>;
      const /*TS2322*/unsafe/*end*/: number = fresh.child.b0;
      const typo: api.Row = { child: { kind: "k", /*TS2353*/typo/*end*/: 1 } };
      const bad: api.Row = { child: { /*TS2322*/kind/*end*/: 1, b0: 3 } };
      const wrong = { child: { kind: 1, b0: 3 } } as const;
      const /*TS2322*/invalid/*end*/: api.Row = wrong;
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("keeps named and optional keys without weakening surviving choices", async () => {
    const base = requiredRow({ kind: { const: "k" } });

    const groups = choices.map((_, i) => ({
      anyOf: [ref("Base"), requiredRow({ [`b${i}`]: { type: "string" } })],
    }));

    const live = {
      anyOf: [
        requiredRow({ b0: { type: "number" } }),
        requiredRow({ text: { type: "string" } }),
      ],
    };

    const source = schemaDocument("3.1.2", {
      Base: base,
      Colour: { enum: ["blue", "red"] },
      Other: {
        type: "object",
        properties: {
          "extra-key": { type: "number" },
          colour: { type: "string" },
        },
      },
      Inner: { anyOf: [ref("Base"), ref("Other")] },
      Named: {
        anyOf: [ref("Inner"), requiredRow({ outer: { type: "string" } })],
      },
      Row: {
        allOf: [
          base,
          ...groups,
          ref("Named"),
          live,
          { type: "object", properties: { colour: ref("Colour") } },
        ].map(child),
      },
    });

    const result = await pets({ source, client: false, enumStyle: "enum" });

    const diagnostics = await consumerDiagnostics(
      result,
      `
      type Row = api.Row["child"];
      const fresh: Row = { kind: "k", b0: 2, "extra-key": true, colour: api.Colour.Red };
      const other: Row = { kind: "k", text: "ok", b1: false, outer: 3 };
      declare const row: Row;
      if ("b0" in row) { const value: number = row.b0; }
      type Optional = Assert<Equal<Row["colour"], api.Colour | undefined>>;
      const /*TS2322*/raw/*end*/: Row["colour"] = "red";
      const /*TS2322*/missing/*end*/: Row = { kind: "k", b1: "s" };
      const wrong = { kind: "k", b0: "s" } as const;
      const /*TS2322*/bad/*end*/: Row = wrong;
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("keeps implied keys when a sibling has a runtime check", async () => {
    const tag = requiredRow({ kind: { const: "k" } });

    const row = (other: Raw) =>
      nestedChoices(requiredRow({ ...tag.properties, other }), ref("Tag"));

    const source = schemaDocument("3.1.2", {
      Tag: tag,
      Count: row({ type: "integer" }),
      Pattern: row({ type: "string", pattern: "^a+$" }),
      Nested: row(requiredRow({ p: { type: "integer" } })),
    });

    const diagnostics = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
      const count: api.Count = { child: { kind: "k", other: 1, b0: 3 } };
      const text: api.Pattern = { child: { kind: "k", other: "a", b1: false } };
      const nested: api.Nested = { child: { kind: "k", other: { p: 1 }, b16: 3 } };
      type Extra = Assert<Equal<api.Nested["child"]["b0"], unknown>>;
      const bad: api.Count = { child: { kind: "k", /*TS2322*/other/*end*/: "1", b0: 3 } };
      const typo: api.Pattern = { child: { kind: "k", other: "a", /*TS2353*/oops/*end*/: 1 } };
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("retains checks on references used to imply keys", async () => {
    const base = requiredRow({ kind: { const: "k" } });
    const limited = { ...ref("Base"), maxProperties: 1 };
    const fixed = requiredRow({ n: ref("Number"), other: { type: "integer" } });

    const source = schemaDocument("3.1.2", {
      Base: base,
      Limited: limited,
      Direct: nestedChoices(base, limited),
      Named: nestedChoices(base, ref("Limited")),
      Number: { type: "number" },
      Positive: { ...ref("Number"), minimum: 1 },
      Field: nestedChoices(fixed, requiredRow({ n: ref("Positive") })),
      Word: requiredRow({ kind: { type: "string", pattern: "^k$" } }),
      Compound: nestedChoices(
        requiredRow({ kind: { type: "string" }, n: ref("Number") }),
        { allOf: [ref("Word"), requiredRow({ n: ref("Number") })] }
      ),
    });

    const diagnostics = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
      const valid: api.Direct & api.Named = { child: { kind: "k" } };
      const direct: api.Direct = { child: { kind: "k", /*TS2353*/b0/*end*/: 1 } };
      const named: api.Named = { child: { kind: "k", /*TS2353*/b0/*end*/: 1 } };
      const field: api.Field = { child: { n: 0, other: 1, /*TS2353*/b0/*end*/: 1 } };
      const wrong: api.Compound = { child: { kind: "j", n: 1, /*TS2353*/b0/*end*/: 1 } };
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("respects closed, indexed and exclusive constraints on implied choices", async () => {
    const base = requiredRow({ kind: { const: "k" } });

    const source = schemaDocument("3.1.2", {
      Closed: nestedChoices({ ...base, additionalProperties: false }, base),
      Indexed: nestedChoices(
        { ...base, additionalProperties: { type: "number" } },
        base
      ),
      Exclusive: nestedChoices(base, base, {
        oneOf: [base, requiredRow({ b0: { type: "number" } })],
      }),
    });

    const diagnostics = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
      const valid: api.Closed & api.Exclusive = { child: { kind: "k" } };
      const good: api.Indexed = { child: { kind: "k", b0: 3 } };
      type Indexed = Assert<Equal<api.Indexed["child"]["b0"], number | undefined>>;
      const /*TS2322*/closed/*end*/: api.Closed = good;
      const bad: api.Indexed = { child: { kind: "k", /*TS2322*/b0/*end*/: false } };
      const overlap: api.Exclusive = { child: { kind: "k", /*TS2353*/b0/*end*/: 3 } };
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("requires more than a projected type match for constrained choices", async () => {
    const base = requiredRow({ kind: { const: "k" } });

    const source = schemaDocument("3.1.2", {
      Limited: nestedChoices({ ...base, maxProperties: 1 }, base),
      Conditional: nestedChoices(base, base, {
        if: { properties: { kind: { const: "other" } } },
        else: { properties: { b0: { type: "number" } } },
      }),
      Pattern: nestedChoices(
        requiredRow({ kind: { type: "string" } }),
        requiredRow({ kind: { type: "string", pattern: "^k$" } })
      ),
      Count: nestedChoices(
        requiredRow({ kind: { type: "number" } }),
        requiredRow({ kind: { type: "integer" } })
      ),
    });

    const diagnostics = await consumerDiagnostics(
      await generateForMode(source, "standalone"),
      `
      const valid: api.Limited & api.Conditional & api.Pattern = { child: { kind: "k" } };
      const tooMany: api.Limited = { child: { kind: "k", /*TS2353*/b0/*end*/: 1 } };
      const bad: api.Conditional = { child: { kind: "k", /*TS2353*/b0/*end*/: false } };
      const wrong: api.Pattern = { child: { kind: "j", /*TS2353*/b0/*end*/: 2 } };
      const fraction: api.Count = { child: { kind: 0.5, /*TS2353*/b0/*end*/: 2 } };
      `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("retains distinct value constraints on overlapping object alternatives", async () => {
    const object = requiredRow({
      id: { type: "number" },
      extra: { type: "string" },
    });

    const closed = {
      ...requiredRow({ id: { type: "number" } }),
      additionalProperties: false,
    };

    const source = schemaDocument("3.1.2", {
      Row: { anyOf: [requiredRow({ id: { type: "string" } }), object] },
      Closed: { anyOf: [closed, { ...object, additionalProperties: false }] },
    });

    const result = await generateForMode(source, "standalone");

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const valid:api.Row={id:1,extra:"x"};
      const /*TS2322*/missing/*end*/:api.Row={id:1};
      const bad:api.Closed={id:1,/*TS2322*/extra/*end*/:2};
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("shares one required prototype key across object constraints", async () => {
    const schemas: Record<string, Raw> = {};

    const allOf = choices.map((_, i) => {
      const name = `Item${i}`;
      const key = `x${i}`;
      schemas[name] = {
        ...ownKey,
        properties: { toString: {}, [key]: { type: "number" } },
        required: ["toString", key],
      };

      return ref(name);
    });

    const source = schemaDocument("3.1.2", { ...schemas, Row: { allOf } });
    const result = await generateForMode(source, "standalone");

    const diagnostics = await consumerDiagnostics(
      result,
      `
      declare const fields:Record<${choices.map((_, i) => `"x${i}"`).join(" | ")},number>;
      const valid:api.Row={...fields,toString:42};
      const /*TS2322*/missing/*end*/:api.Row=fields;
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("counts the own-key check when compacting sixteen independent fields", async () => {
    const allOf = [ownKey, ...colours.slice(1, 17)];
    const source = schemaDocument("3.1.2", { Row: { allOf } });
    const result = await generateForMode(source, "standalone");

    const diagnostics = await consumerDiagnostics(
      result,
      `
      declare const fields:Record<${colours
        .slice(1, 17)
        .map((_, i) => `"x${i + 1}"`)
        .join(" | ")},"blue">;
      const valid:api.Row = {...fields, toString: null};
      const /*TS2322*/missing/*end*/:api.Row = fields;
      const /*TS2322*/wrong/*end*/:api.Row["x16"]="yellow";
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("locates the excess product of tag pairs and an own-key check", async () => {
    const pairs = [0, 1, 2].map((i) => ({
      anyOf: Array.from({ length: 38 }, (_, k) => ({
        type: "object",
        properties: { [`f${i}`]: { const: k }, [`g${i}`]: { const: `x${k}` } },
        required: [`f${i}`, `g${i}`],
      })),
    }));

    const source = schemaDocument("3.1.2", {
      Row: { allOf: [...pairs, ownKey] },
    });

    expect(
      failure(await Sta.generate({ source, client: false }))
    ).toMatchObject(expansion("/components/schemas/Row"));
  });

  it("bounds alternatives that would still distribute inside the same key", async () => {
    const allOf = choices.map(({ anyOf }) => ({ anyOf: anyOf.map(child) }));
    const source = schemaDocument("3.1.2", { Row: { allOf } });

    expect(failure(await Sta.generate({ source }))).toMatchObject(
      expansion("/components/schemas/Row")
    );
  });

  it.each(["paired", "optional"])(
    "keeps the limit for independent %s differences",
    async (kind) => {
      const allOf = colours.slice(0, 17).map(({ anyOf }, i) => ({
        anyOf: anyOf.map(({ properties }, j) => ({
          type: "object",
          required: kind === "paired" || j ? [`x${i}`, `y${i}`] : [`y${i}`],
          properties: {
            ...properties,
            [`y${i}`]: kind === "paired" ? { const: j } : { type: "integer" },
          },
        })),
      }));

      const source = schemaDocument("3.1.2", { Row: { allOf } });
      expect(failure(await Sta.generate({ source }))).toMatchObject(
        expansion("/components/schemas/Row")
      );
    }
  );
});

function taggedEnum(name: string, state?: string) {
  const arms = [...taggedArms(name), ...taggedArms(name, 41).slice(0, 6)];

  return {
    anyOf: arms.map((arm) =>
      state === undefined
        ? arm
        : {
            ...arm,
            required: [...arm.required, "state"],
            properties: { ...arm.properties, state: ref(state) },
          }
    ),
  };
}

describe("Tagged intersection products", () => {
  it.each(["field", "array"])(
    "reuses the same tagged enum projection in each %s",
    async (container) => {
      const allOf = ["Name", "Sku", "Key"].map((name) =>
        child(
          container === "field"
            ? ref(name)
            : { type: "array", items: ref(name) }
        )
      );

      const source = schemaDocument("3.1.2", {
        Left: { enum: ["left", "both"] },
        Right: { enum: ["right", "both"] },
        Name: taggedEnum("name", "Left"),
        Sku: taggedEnum("sku", "Right"),
        Key: taggedEnum("key"),
        Row: { allOf },
      });

      const result = await pets({ source, client: false, enumStyle: "enum" });

      const diagnostics = await consumerDiagnostics(
        result,
        `
        type Item = api.Row["child"]${container === "field" ? "" : "[number]"};
        const item: Item = { kind: 1, name: "name1", sku: "sku1", key: "key1", state: "both" };
        const /*TS2322*/wrong/*end*/: Item["state"] = "left";
        const /*TS2322*/raw/*end*/: api.Name["state"] = "both";
        declare const crossed: { kind: 1, name: "name1", sku: "sku2", key: "key1", state: "both" };
        const /*TS2322*/mismatch/*end*/: Item = crossed;
        `
      );

      expect(diagnostics).toStrictEqual([]);
    }
  );

  it("keeps a named intersection's enum when removing a shared factor", async () => {
    const tagged = (name: string, state: string) => ({
      anyOf: taggedArms(name)
        .slice(0, 2)
        .map((arm) => ({
          ...arm,
          required: [...arm.required, "state"],
          properties: { ...arm.properties, state: ref(state) },
        })),
    });

    const source = schemaDocument("3.1.2", {
      Left: { enum: ["left", "both"] },
      Right: { enum: ["right", "both"] },
      Flag: { anyOf: alternatives(0) },
      Pair: { allOf: [ref("Flag"), tagged("name", "Left")] },
      Sku: tagged("sku", "Right"),
      Row: { allOf: [ref("Flag"), ref("Pair"), ref("Sku")] },
    });

    const result = await pets({ source, client: false, enumStyle: "enum" });

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const shared: api.Row["state"] = "both";
      const named: api.Pair["state"] = api.Left.Left;
      const /*TS2322*/raw/*end*/: api.Pair["state"] = "both";
      const /*TS2322*/wrong/*end*/: api.Row["state"] = "right";
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("shares recursive named arms without changing the original enum fields", async () => {
    const withState = (name: string, state: string) => ({
      anyOf: taggedArms(name).map((arm) => ({
        ...arm,
        required: [...arm.required, "state"],
        properties: {
          ...arm.properties,
          state: ref(state),
          ...(name === "name" && { previous: ref("Row") }),
        },
      })),
    });

    const source = schemaDocument("3.1.2", {
      Row: { allOf: [ref("Name"), ref("Sku"), ref("Key")] },
      Name: withState("name", "Left"),
      Sku: withState("sku", "Right"),
      Key: { anyOf: taggedArms("key") },
      Left: { enum: ["both", "left"] },
      Right: { enum: ["both", "right"] },
    });

    const result = await pets({ source, client: false, enumStyle: "enum" });

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const row: api.Row = { kind: 1, name: "name1", sku: "sku1", key: "key1", state: "both" };
      const recursive: api.Name = { kind: 1, name: "name1", previous: row, state: api.Left.Both };
      const /*TS2322*/raw/*end*/: api.Name["state"] = "both";
      const /*TS2322*/wrong/*end*/: api.Row["state"] = "right";
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("narrows enum fields only in the enclosing intersection", async () => {
    const source = schemaDocument("3.1.2", {
      Left: { enum: ["left", "both"] },
      Right: { enum: ["right", "both"] },
      Name: {
        anyOf: taggedArms("name").map((arm) => ({
          ...arm,
          required: [...arm.required, "state"],
          properties: { ...arm.properties, state: ref("Left") },
        })),
      },
      Sku: { anyOf: taggedArms("sku") },
      Key: { anyOf: taggedArms("key") },
      Row: { allOf: [ref("Name"), ref("Sku"), ref("Key")] },
      Outer: {
        allOf: [
          child(ref("Row")),
          child({ type: "object", properties: { state: ref("Right") } }),
        ],
      },
    });

    const result = await pets({ source, client: false, enumStyle: "enum" });

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const outer: api.Outer = { child: { kind: 1, name: "name1", sku: "sku1", key: "key1", state: "both" } };
      const row: api.Row = { ...outer.child, state: api.Left.Left };
      const /*TS2322*/raw/*end*/: api.Row["state"] = "both";
      const /*TS2322*/invalid/*end*/: api.Outer["child"]["state"] = "left";
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("keeps only matching payloads across reordered and partially overlapping tags", async () => {
    const left = { anyOf: taggedArms("name") };
    const right = { oneOf: taggedArms("sku", 1).toReversed() };

    const source = schemaDocument("3.1.2", {
      Envelope: { allOf: [...choices.slice(0, 2), ref("Row")] },
      Row: { allOf: [left, right, { anyOf: taggedArms("key") }] },
      Empty: { allOf: [left, right, { anyOf: taggedArms("key", 42) }] },
    });

    const result = await generateForMode(source, "standalone");
    expect(contents(result)).toContain("sku field");

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const row: api.Row = { kind: 1, name: "name1", sku: "sku1", key: "key1" };
      const envelope: api.Envelope = { ...row, a0: 1, b1: 2 };
      declare const mixed: { kind: 1, name: "name1", sku: "sku2", key: "key1" };
      const /*TS2322*/invalid/*end*/: api.Row = mixed;
      type Missing = Assert<Equal<Extract<api.Row, { kind: 0 }>, never>>;
      type Disjoint = Assert<Equal<api.Empty, never>>;
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("keeps every matching arm of a repeated required tag", async () => {
    const source = schemaDocument("3.1.2", {
      EmptyKind: { const: null },
      A: { anyOf: taggedArms("a", 0, enumTag) },
      B: { anyOf: taggedArms("b", 1, repeatedTag).toReversed() },
      C: { anyOf: taggedArms("c", 0, enumTag) },
      Row: { allOf: [ref("A"), ref("B"), ref("C")] },
      Empty: {
        allOf: [
          ref("A"),
          ref("B"),
          { anyOf: taggedArms("c", 42, repeatedTag) },
        ],
      },
    });

    const result = await generateForMode(source, "standalone");

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const row: api.Row = { kind: 1, a: "a2", b: "b3", c: "c2" };
      const other: api.Row = { kind: 1, a: "a3", b: "b2", c: "c3" };
      const emptyTag: api.Row = { kind: null, a: "a0", b: "b1", c: "c1" };
      declare const mixed: { kind: 1, a: "a2", b: "b4", c: "c2" };
      const /*TS2322*/invalid/*end*/: api.Row = mixed;
      type Disjoint = Assert<Equal<api.Empty, never>>;
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("matches singleton enums without changing the public enum fields", async () => {
    const source = schemaDocument("3.1.2", {
      A: { anyOf: taggedArms("a", 0, namedTag) },
      B: { anyOf: taggedArms("b", 0, namedTag) },
      C: { anyOf: taggedArms("c", 0, namedTag) },
      Row: { allOf: [ref("A"), ref("B"), ref("C")] },
    });

    const result = await pets({ source, client: false, enumStyle: "enum" });

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const row: api.Row = { kind: "kind1", a: "a2", b: "b3", c: "c2" };
      type Nominal = Assert<Equal<Extract<"kind1", api.A["kind"]>, never>>;
      declare const mixed: { kind: "kind1", a: "a2", b: "b4", c: "c2" };
      const /*TS2322*/invalid/*end*/: api.Row = mixed;
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("uses all shared required fields to distinguish repeated tags", async () => {
    const groups = ["a", "b", "c"].map((field) => ({
      anyOf: taggedArms(field, 0, repeatedTag).map((arm, index) => ({
        ...arm,
        required: [...arm.required, "wire"],
        properties: { ...arm.properties, wire: { const: index % 2 } },
      })),
    }));

    const source = schemaDocument("3.1.2", {
      Row: { allOf: [...groups, ...choices.slice(0, 9)] },
    });

    const result = await generateForMode(source, "standalone");

    const diagnostics = await consumerDiagnostics(
      result,
      `
      declare const flags: { a0: 1, a1: 1, a2: 1, a3: 1, a4: 1, a5: 1, a6: 1, a7: 1, a8: 1 };
      const row: api.Row = { ...flags, kind: 1, wire: 1, a: "a3", b: "b3", c: "c3" };
      declare const mixed: { kind: 1, wire: 1, a: "a3", b: "b2", c: "c3" };
      const /*TS2322*/invalid/*end*/: api.Row = { ...flags, ...mixed };
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it.each(["optional", "common", "independent"])(
    "still bounds products with %s choices",
    async (kind) => {
      const constant = kind === "common" ? () => ({ const: 0 }) : undefined;

      function options(name: string) {
        return taggedArms(name, 0, constant).map((arm, index) => ({
          ...arm,
          ...(kind === "optional" && name === "name" && { required: [name] }),
          ...(kind === "common" && {
            required: [...arm.required, `${name}Id`],
            properties: { ...arm.properties, [`${name}Id`]: { const: index } },
          }),
        }));
      }

      const source = schemaDocument("3.1.2", {
        Row: {
          allOf: [
            { anyOf: options("name") },
            { anyOf: options("sku") },
            ...choices.slice(0, kind === "independent" ? 11 : 8),
          ],
        },
      });

      expect(failure(await Sta.generate({ source }))).toMatchObject(
        expansion("/components/schemas/Row")
      );
    }
  );
});

describe.each(schemaVersions)("OpenAPI %s intersection products", (openapi) => {
  it.each([true, false])(
    "bounds a product of 17 binary choices with client %s",
    async (client) => {
      const source = schemaDocument(openapi, { Filter: product });

      expect(failure(await Sta.generate({ source, client }))).toMatchObject(
        expansion("/components/schemas/Filter")
      );
    }
  );

  it("allows exactly 65536 combinations after projecting the object alternatives", async () => {
    const allOf = choices.slice(0, 16).map((_, index) => ({
      anyOf: alternatives(index, false),
    }));

    const source = schemaDocument(openapi, {
      Filter: { type: "object", allOf },
      Untyped: { allOf },
    });

    await expect(Sta.generate({ source })).resolves.toMatchObject({ ok: true });
  });

  it("checks the narrowed alternatives inside a nested array item", async () => {
    const allOf = choices.map((_, index) => ({
      anyOf: alternatives(index, false),
    }));

    const items = { type: "object", allOf };
    const properties = { filters: { type: "array", items } };

    const source = schemaDocument(openapi, {
      Query: { type: "object", properties },
    });

    expect(failure(await Sta.generate({ source }))).toMatchObject(
      expansion("/components/schemas/Query")
    );
  });

  it("counts forward aliases of named oneOf and allOf declarations", async () => {
    const schemas: Raw = { Filter: { allOf: [ref("Left"), ref("Right")] } };

    const members = choices.map(({ anyOf }, index) => {
      schemas[`Option${index}`] = { oneOf: anyOf };
      schemas[`Via${index}`] = ref(`Option${index}`);

      return ref(`Via${index}`);
    });

    schemas["Left"] = { allOf: members.slice(0, 8) };
    schemas["Right"] = { allOf: members.slice(8) };
    const source = schemaDocument(openapi, schemas);

    expect(failure(await Sta.generate({ source }))).toMatchObject(
      expansion("/components/schemas/Filter")
    );
  });

  it.each(["named", "reordered"])(
    "counts %s shared alternatives once across nested intersections",
    { timeout: 30_000 },
    async (kind) => {
      const filter = { allOf: [ref("Left"), ref("Right")] };

      const source = schemaDocument(openapi, {
        Filter: filter,
        Left: { allOf: [ref("Shared"), { anyOf: alternatives(8) }] },
        Right: {
          allOf: [
            ...(kind === "named"
              ? [ref("Shared")]
              : choices
                  .slice(0, 8)
                  .map(({ anyOf }) => ({ anyOf: anyOf.toReversed() }))),
            { anyOf: alternatives(9) },
            { type: "object", properties: { next: filter } },
          ],
        },
        Shared: { allOf: choices.slice(0, 8) },
      });

      const result = await pets({ source });

      const diagnostics = await consumerDiagnostics(
        result,
        `
        declare const shared: api.Shared;
        const filter: api.Filter = { ...shared, a8: 1, b9: 2 };
        const nested: api.Filter = { ...filter, next: filter };
        const /*TS2322*/noShared/*end*/: api.Filter = { a8: 1, b9: 2 };
        const /*TS2322*/partial/*end*/: api.Filter = { ...shared, a8: 1 };
      `
      );

      expect(diagnostics).toStrictEqual([]);
    }
  );

  it("still bounds the independent choices after removing a shared factor", async () => {
    const source = schemaDocument(openapi, {
      Filter: { allOf: [ref("Left"), ref("Right")] },
      Left: { allOf: [ref("Shared"), ...choices.slice(8, 12)] },
      Right: { allOf: [ref("Shared"), ...choices.slice(12)] },
      Shared: { allOf: choices.slice(0, 8) },
    });

    expect(failure(await Sta.generate({ source }))).toMatchObject(
      expansion("/components/schemas/Filter")
    );
  });

  it("shares recursive intersections of a property and its pattern", async () => {
    const source = schemaDocument(openapi, {
      Root: {
        anyOf: [ref("Left"), ref("Right")],
        unevaluatedProperties: false,
      },
      Left: { ...ref("Shared"), properties: { x: { const: 1 } } },
      Right: { allOf: [ref("Shared"), { minimum: 1 }] },
      Shared: {
        properties: { n: ref("Root"), x: true },
        patternProperties: { "^n": ref("Left"), e$: ref("Right") },
      },
    });

    const result = await generateForMode(source, "standalone");

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const root: api.Root = { x: 2 };
      const nested: api.Root = { n: { n: { x: 1 } } };
      const invalid = { n: { n: { x: 2 } } };
      const /*TS2322*/wrong/*end*/: api.Root = invalid;
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it.each([{ prefixItems: [ref("Root")] }, { items: ref("Root") }])(
    "keeps recursive tuple positions in separate alternatives with %j",
    async (shared) => {
      const source = schemaDocument(openapi, {
        Root: {
          anyOf: [ref("Left"), ref("Right")],
          unevaluatedProperties: false,
        },
        Left: { ...ref("Shared"), prefixItems: [{ type: "integer" }] },
        Right: {
          allOf: [
            ref("Shared"),
            { if: { required: ["n"] }, else: { required: ["x"] } },
          ],
        },
        Shared: shared,
      });

      const result = await generateForMode(source, "standalone");

      const diagnostics = await consumerDiagnostics(
        result,
        `
        const nested: api.Left = [1, [2, [3]]];
        const other: api.Root = ["first"];
        const text: [string] = ["first"];
        const /*TS2322*/wrong/*end*/: api.Left = text;
      `
      );

      expect(diagnostics).toStrictEqual([]);
    }
  );

  it("keeps the pattern on a recursive oneOf with a conditional sibling", async () => {
    const source = schemaDocument(openapi, {
      Root: { oneOf: [ref("Left"), ref("Right")] },
      Left: { ...ref("Shared"), properties: { x: { const: 1 } } },
      Right: {
        allOf: [
          ref("Shared"),
          { if: { required: ["n"] }, else: { required: ["x"] } },
        ],
      },
      Shared: {
        properties: { n: ref("Root") },
        patternProperties: { "^n": ref("Left"), e$: ref("Right") },
      },
    });

    const result = await generateForMode(source, "standalone");

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const left: api.Root = {};
      const right: api.Root = { n: {}, x: 2 };
      const invalid = { n: { x: 2 }, x: 2 };
      const /*TS2322*/wrong/*end*/: api.Root = invalid;
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("keeps overlapping recursive properties in the projected intersection", async () => {
    const schemas = {
      Root: {
        allOf: [ref("Left"), ref("Shared")],
        unevaluatedProperties: false,
      },
      Left: { ...ref("Shared"), properties: { x: { const: 1 } } },
      Shared: {
        properties: { n: ref("Root") },
        patternProperties: { "^n": ref("Left") },
      },
    };

    const accepts = await validators(openapi, schemas);
    expect(accepts("Root", { n: { x: 1 } })).toBeTruthy();
    expect(accepts("Root", { n: { x: 2 } })).toBeFalsy();
    expect(accepts("Root", { extra: true })).toBeFalsy();
  });

  it("includes null in a named enumeration's alternatives", async () => {
    const source = schemaDocument(openapi, {
      Filter: {
        allOf: [
          { anyOf: [ref("Values"), { type: "object" }] },
          ...choices.slice(0, 14),
        ],
      },
      Values: { enum: ["a", "b", "c", null] },
    });

    expect(failure(await Sta.generate({ source }))).toMatchObject(
      expansion("/components/schemas/Filter")
    );
  });

  it("checks anonymous operation types at their schema location", async () => {
    const content = { "application/json": { schema: product } };
    const get = { responses: { 200: { description: "Filters", content } } };
    const source = doc({ openapi, paths: { "/filters": { get } } });

    expect(failure(await Sta.generate({ source }))).toMatchObject(
      expansion(
        "/paths/~1filters/get/responses/200/content/application~1json/schema"
      )
    );
  });

  it("keeps independent choices, repeated aliases and a small product precise", async () => {
    const schemas: Raw = {
      Option: { anyOf: alternatives(0) },
      Filter: { allOf: choices.slice(0, 3) },
    };

    const allOf = choices.map((_, index) => {
      schemas[`Via${index}`] = ref("Option");

      return ref(`Via${index}`);
    });

    schemas["Shared"] = { allOf };
    schemas["Fields"] = {
      type: "object",
      properties: Object.fromEntries(
        choices.map((choice, i) => [`field${i}`, choice])
      ),
    };
    schemas["Rows"] = { type: "array", prefixItems: choices };
    const result = await pets({ source: schemaDocument(openapi, schemas) });

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const shared: api.Shared = { b0: 1 };
      const fields: api.Fields = { field0: shared, field16: { a16: 4 } };
      const rows: api.Rows = [shared, { b1: 1 }];
      const filter: api.Filter = { a0: 0, b1: 1, a2: 2 };
      // A shared alternative must still match.
      const /*TS2322*/empty/*end*/: api.Shared = {};
      // The third choice is missing.
      const /*TS2322*/partial/*end*/: api.Filter = { a0: 0, b1: 1 };
    `
    );

    expect(diagnostics).toStrictEqual([]);

    const accepts = await validators(openapi, schemas);
    expect(accepts("Filter", { a0: 0, b1: 1, a2: 2 })).toBeTruthy();
    expect(accepts("Filter", { a0: 0, b1: 1 })).toBeFalsy();
  });
});

const tuple = (items: Raw, size: number) => ({
  type: "array",
  items,
  minItems: size,
  maxItems: size,
});

describe("Tagged projection limits", () => {
  const parts = {
    A: { anyOf: taggedArms("a") },
    B: { anyOf: taggedArms("b") },
    C: { anyOf: taggedArms("c") },
  };

  const row = { allOf: [ref("A"), ref("B"), ref("C")] };

  it("shares tagged intersections in the prefix of repeated tuples", async () => {
    const item = {
      type: "array",
      prefixItems: [row],
      minItems: 1,
      items: false,
    };

    const Rows = tuple(tuple(item, 21), 41);
    const source = schemaDocument("3.1.2", { ...parts, Rows });
    const result = await generateForMode(source, "standalone");
    expect(contents(result).match(/&/gu)?.length ?? 0).toBeLessThan(65_536);

    const diagnostics = await consumerDiagnostics(
      result,
      `
      type Row = api.Rows[40][20][0];
      const valid: Row = { kind: 1, a: "a1", b: "b1", c: "c1" };
      declare const mixed: { kind: 1, a: "a1", b: "b2", c: "c1" };
      const /*TS2322*/invalid/*end*/: Row = mixed;
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it.each([0, 41])(
    "charges all 123 candidate arms to the projection before matching offset %i",
    async (offset) => {
      // The tuple consumes 1 + 7 + 7 * 73 + 7 * 73 * 127 expressions.
      const padding = tuple(tuple(tuple({ type: "integer" }, 127), 73), 7);

      const source = schemaDocument("3.1.2", {
        ...parts,
        C: { anyOf: taggedArms("c", offset) },
        Rows: { type: "object", properties: { padding, row } },
      });

      expect(
        failure(await Sta.generate({ source, client: false }))
      ).toMatchObject(expansion("/components/schemas/Rows"));
    }
  );

  it("charges optional keys of implied choices against the last 225 expressions", async () => {
    const padding = tuple(tuple(tuple({ type: "integer" }, 105), 44), 14);
    const base = requiredRow({ kind: { const: "k" } });

    const source = schemaDocument("3.1.2", {
      Row: requiredRow({ padding, nested: nestedChoices(base, base) }),
    });

    expect(
      failure(await Sta.generate({ source, client: false }))
    ).toMatchObject(expansion("/components/schemas/Row"));
  });

  it("charges unions of repeated arms to the owning projection", async () => {
    // The 65,350 tuple expressions leave room for the candidates and
    // matches, but not the 60 unions that retain pairs of repeated arms.
    const padding = tuple(tuple(tuple({ type: "integer" }, 109), 66), 9);

    const source = schemaDocument("3.1.2", {
      A: { anyOf: taggedArms("a", 0, repeatedTag) },
      B: { anyOf: taggedArms("b", 0, repeatedTag) },
      C: { anyOf: taggedArms("c", 0, repeatedTag) },
      Rows: { type: "object", properties: { padding, row } },
    });

    expect(
      failure(await Sta.generate({ source, client: false }))
    ).toMatchObject(expansion("/components/schemas/Rows"));
  });
});

describe("Nested tagged products", () => {
  it("preserves nominal enums that occur on different tags of a shared field", async () => {
    const anyOf = taggedArms("a").map((arm, index) => ({
      ...arm,
      required: [...arm.required, "state"],
      properties: {
        ...arm.properties,
        state: ref(index % 2 === 0 ? "Left" : "Right"),
      },
    }));

    const source = schemaDocument("3.1.2", {
      Left: { enum: ["left", "both"] },
      Right: { enum: ["right", "both"] },
      A: { anyOf },
      B: { anyOf: taggedArms("b") },
      C: { anyOf: taggedArms("c") },
      Row: { allOf: ["A", "B", "C"].map((name) => child(ref(name))) },
    });

    const result = await pets({ source, client: false, enumStyle: "enum" });

    const diagnostics = await consumerDiagnostics(
      result,
      `
      type State = api.Row["child"]["state"];
      const left:State = api.Left.Left;
      const right:State = api.Right.Right;
      const /*TS2322*/shared/*end*/:State = "both";
      const /*TS2322*/raw/*end*/:State = "left";
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it.each(["named", "inline"])(
    "joins %s alternatives across an intermediate intersection alias",
    async (kind) => {
      const withState = (name: string, state: string) => ({
        anyOf: taggedArms(name).map((arm) => ({
          ...arm,
          required: [...arm.required, "state"],
          properties: { ...arm.properties, state: ref(state) },
        })),
      });

      const A = withState("a", "Left");
      const B = { anyOf: taggedArms("b") };

      const source = schemaDocument("3.1.2", {
        Row: { allOf: [ref("Pair"), ref("C")] },
        Pair: { allOf: kind === "named" ? [ref("A"), ref("B")] : [A, B] },
        A,
        B,
        C: withState("c", "Right"),
        Left: { enum: ["both", "left"] },
        Right: { enum: ["both", "right"] },
      });

      const result = await pets({ source, client: false, enumStyle: "enum" });

      const diagnostics = await consumerDiagnostics(
        result,
        `
        const row: api.Row = { kind: 1, a: "a1", b: "b1", c: "c1", state: "both" };
        const pair: api.Pair = { kind: 1, a: "a1", b: "b1", state: api.Left.Left };
        const /*TS2322*/raw/*end*/: api.Pair["state"] = "both";
        const /*TS2322*/wrong/*end*/: api.Row["state"] = "right";
        declare const mixed: { kind: 1, a: "a1", b: "b2", c: "c1", state: "both" };
        const /*TS2322*/invalid/*end*/: api.Row = mixed;
      `
      );

      expect(diagnostics).toStrictEqual([]);
    }
  );
});
