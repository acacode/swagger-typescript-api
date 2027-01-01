import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import * as Sta from "../../../src/index.ts";
import type { Raw } from "../../../src/ir.ts";
import { compileConsumer, consumerDiagnostics } from "../../consumer.ts";
import { annotate } from "../../diagnostics.ts";
import { listen } from "../../http.ts";
import { schemaDocument } from "../../schema.ts";
import {
  contents,
  doc,
  fetchModes,
  generateForMode,
  success,
} from "../../support.ts";
import { temporaryDirectory } from "../../temporary.ts";

async function contracts(
  schemas: Raw,
  settings: Partial<Pick<Sta.GenerateOptions, "source" | "plugins">> = {},
  openapi = "3.1.0"
) {
  return success(
    await Sta.generate({
      source: doc({ openapi, components: { schemas }, paths: {} }),
      client: false,
      ...settings,
    })
  );
}

const responseTypes = `
  type Data<T extends { body: unknown }> =
    Extract<T["body"], { kind: "decoded" }> extends { data: infer D } ? D : never;
  // Optional fields alone can make different models mutually assignable.
  type SameModel<A, B> = Equal<A, B> extends true ? Equal<keyof A, keyof B> : false;
`;

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

const requiredField = (name: string, type: Raw) => ({
  type: "object",
  properties: { [name]: type },
  required: [name],
});

const select = (keyword: "then" | "else", schema: Raw) => ({
  [keyword]: schema,
});

const pair = (name: string) => ({
  properties: { left: ref(name), right: ref(name) },
});

const branch = (key: string) => ({
  type: "object",
  required: ["kind", key],
  properties: { kind: { type: "string" }, [key]: { type: "integer" } },
});

describe("Schema types", () => {
  it("keeps non-nullable interfaces under nullable object constraints", async () => {
    const result = await contracts({
      User: {
        type: "object",
        properties: { id: { type: "integer" } },
        required: ["id"],
      },
      Direct: { allOf: [{ type: ["object", "null"] }, ref("User")] },
      Choice: {
        anyOf: [{ type: "null" }, { type: "object" }],
        allOf: [ref("User")],
      },
    });

    const issues = await consumerDiagnostics(
      result,
      `
      interface User { id: number }
      declare const user: User;
      const direct: api.Direct = user, choice: api.Choice = user;
      type RequiredId = Assert<Equal<(api.Direct | api.Choice)["id"], number>>;
      type Present = Assert<null extends api.Direct | api.Choice ? false : true>;
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it.each(fetchModes)(
    "keeps named nullable objects under implicit object constraints (%s)",
    async (mode) => {
      const nullable = { type: "object", nullable: true };
      const owner = { ...nullable, allOf: [ref("User")] };

      const source = schemaDocument("3.0.4", {
        User: {
          ...nullable,
          properties: { id: { type: "integer" } },
          required: ["id"],
        },
        Repository: {
          type: "object",
          properties: { owner },
          required: ["owner"],
        },
        Dictionary: { ...owner, additionalProperties: true },
        RecordWithMap: {
          ...nullable,
          properties: { map: {} },
          required: ["map"],
        },
        WithMap: { ...nullable, allOf: [ref("RecordWithMap")] },
      });

      const result = await generateForMode(source, mode);

      await compileConsumer(
        result,
        `
        interface User { id: number }
        declare const user: User;
        type Owner = api.Repository["owner"];
        const owners: Owner[] = [user, null];
        type Missing = Assert<{} extends Owner ? false : true>;
        type List = Assert<number[] extends Owner ? false : true>;
        type NoMethods = Assert<number[] extends api.WithMap ? false : true>;
        type Index = Assert<User extends api.Dictionary ? false : true>;
        const data: api.Dictionary[] = [{ id: 1 }, null];
        `
      );

      expect(contents(result, "contracts.ts")).toContain("owner: User;");
    }
  );

  it("keeps conditional names separate from evaluated properties and unconditional types", async () => {
    const flag = { type: "boolean" };
    const known = { type: "integer" };

    const base = {
      type: "object",
      properties: { flag, known },
      required: ["known"],
    };

    const condition = {
      required: ["flag"],
      properties: { flag: { const: true } },
    };

    const extra = {
      properties: { label: { type: "string" } },
      required: ["label"],
    };

    const guarded = { ...base, if: condition, ...select("then", ref("Extra")) };

    const result = await contracts({
      Extra: extra,
      Guarded: { ...guarded, unevaluatedProperties: false },
      Dependency: { ...base, dependentSchemas: { flag: ref("Extra") } },
      Trigger: { ...base, dependentRequired: { flag: ["reason"] } },
      Presence: {
        ...base,
        dependentSchemas: { flag: { required: ["reason"] } },
      },
      Pattern: {
        ...base,
        dependentSchemas: {
          flag: { patternProperties: { "^x": { type: "integer" } } },
        },
      },
      Selected: { ...base, if: false, ...select("else", ref("Extra")) },
      Closed: { ...guarded, additionalProperties: false },
      Choice: {
        ...base,
        oneOf: [
          { ...condition, allOf: [extra] },
          { properties: { flag: { const: false } }, required: ["flag"] },
        ],
      },
    });

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const active: api.Guarded = {known: 1, flag: true, label: "ok"};
      const inactive: api.Guarded = {known: 1};
      const dependency: api.Dependency = {known: 1, flag: false, label: "ok"};
      const required: api.Trigger = {known: 1, flag: false, reason: "ok"};
      const presence: api.Presence = {known: 1, flag: true, reason: "ok"};
      const selected: api.Selected = {known: 1, label: "ok"};
      const choice: api.Choice = {known: 1, flag: false, label: 3};
      interface Entry { known: number; flag: boolean; x: number }
      declare const entry: Entry;
      const declared: api.Pattern = entry;
      const inline: api.Pattern = {known: 1, flag: true, x: 2};
      // A pattern leaves the unconditional constraint in place.
      const invalidPattern: api.Pattern = {known: 1, /*TS2322*/flag/*end*/: 0, x: 2};
      // A known key cannot change type.
      const invalid: api.Dependency = {/*TS2322*/known/*end*/: "bad", flag: true, label: "ok"};
      // The unconditional key is still required.
      const /*TS2322*/missing/*end*/: api.Guarded = {label: "ok"};
      const /*TS2322*/badLabel/*end*/: api.Guarded = {known: 1, flag: true, label: 3};
      // A conditional property does not open every key.
      const unknown: api.Guarded = {known: 1, /*TS2353*/typo/*end*/: "bad"};
      // A literal condition keeps the selected branch required.
      const /*TS2322*/skipped/*end*/: api.Selected = {known: 1};
      // An outer closed schema still rules out label.
      const closed: api.Closed = {known: 1, /*TS2353*/label/*end*/: "bad"};
      // The selected alternative constrains label.
      const /*TS2322*/wrong/*end*/: api.Choice = {known: 1, flag: true, label: 3};
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("projects conditional names across references and allOf in each direction", async () => {
    const flag = { type: "boolean" };
    const base = { type: "object", properties: { flag }, required: ["flag"] };
    const text = { type: "string" };

    const properties = {
      label: text,
      id: ref("Id"),
      token: { ...text, writeOnly: true },
    };

    const condition = {
      if: { properties: { flag: { const: true } } },
      ...select("then", { properties, required: ["id", "token"] }),
    };

    const dependency = { dependentRequired: { flag: ["reason"] } };

    const result = await contracts({
      Id: { ...text, readOnly: true },
      Base: base,
      Condition: condition,
      Direct: { ...base, ...condition },
      Directional: { properties },
      Combined: {
        ...base,
        ...condition,
        ...select("then", {
          allOf: [
            ref("Directional"),
            { properties: { id: text, token: text } },
          ],
        }),
      },
      Inner: { ...base, allOf: [{ allOf: [ref("Condition")] }] },
      Split: { allOf: [ref("Base"), condition] },
      Reverse: { allOf: [ref("Condition"), base] },
      Typed: {
        allOf: [{ properties: { flag } }, { type: "object", ...condition }],
      },
      Dependent: { ...base, allOf: [dependency] },
      SplitDependent: { allOf: [ref("Base"), dependency] },
      Patterned: {
        ...base,
        allOf: [
          {
            dependentSchemas: {
              flag: { patternProperties: { "^x": text } },
            },
          },
        ],
      },
      Visible: {
        ...base,
        ...condition,
        else: { properties: { id: text, token: text } },
      },
    });

    const diagnostics = await consumerDiagnostics(
      result,
      `
      const direct: api.DirectInput = {flag: true, token: "ok", label: "value"};
      const result: api.Direct = {flag: true, id: "ok"};
      const request: api.DirectInput = {flag: true, /*TS2322*/id/*end*/: "hidden"};
      const response: api.Direct = {flag: true, /*TS2322*/token/*end*/: "hidden"};
      const combined: api.CombinedInput = {flag: true, token: "ok"};
      const wrongInput: api.CombinedInput = {flag: true, /*TS2353*/id/*end*/: "hidden"};
      const wrongOutput: api.Combined = {flag: true, /*TS2353*/token/*end*/: "hidden"};
      const inner: api.InnerInput = {flag: true, token: "ok"};
      const nested: api.Inner = {flag: true, id: "ok"};
      const split: api.SplitInput = {flag: true, token: "ok"};
      const reverse: api.Reverse = {flag: true, id: "ok"};
      const typed: api.TypedInput = {flag: true, token: "ok"};
      const hidden: api.InnerInput = {flag: true, /*TS2322*/id/*end*/: "hidden"};
      const typo: api.Split = {flag: false, /*TS2353*/typo/*end*/: "other"};
      const dependent: api.Dependent = {flag: false, reason: "ok"};
      const viaRef: api.SplitDependent = {flag: false, reason: "ok"};
      const invalidDependency: api.SplitDependent = {flag: true, /*TS2353*/typo/*end*/: "bad"};
      const patterned: api.Patterned = {flag: true, x: "ok"};
      const alternate: api.VisibleInput = {flag: false, id: "visible"};
      const visible: api.Visible = {flag: false, token: "visible"};
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("reports errors from every failing declaration in one consumer", async () => {
    const result = await contracts({
      Id: { type: "integer", format: "int64" },
    });

    const compilation = compileConsumer(
      result,
      `
      const first: api.Id = 7;
      const second: api.Id = "8";
    `
    );

    await expect(compilation).rejects.toThrow("TS2322 in const first");
    await expect(compilation).rejects.toThrow("TS2322 in const second");
  });

  it("quotes property names outside the TypeScript identifier tables", async () => {
    const key = "A\u1C89";

    const result = await contracts({
      [key]: {
        type: "object",
        required: [key],
        properties: { [key]: { type: "string" } },
      },
    });

    const issues = await consumerDiagnostics(
      result,
      `const value: api.A = { "${key}": "ok" };
       const field: string = value["${key}"];`
    );

    expect(issues).toStrictEqual([]);
  });

  it("keeps recursive references bound when names collide with reserved names and suffixes", async () => {
    const result = await contracts({
      Foo_Bar: { properties: { a: ref("Foo_Bar") } },
      FooBar: { properties: { b: { type: "integer" } } },
      FooBar1: { properties: { c: { type: "boolean" } } },
      Blob: true,
      Client: true,
    });

    const issues = await consumerDiagnostics(
      result,
      `
      const recursive: api.FooBar2 = {a:{a:{}}};
      // The recursive field cannot point to FooBar.
      const other: api.FooBar2 = {a:{/*TS2353*/b/*end*/:1}};
      type Reserved = [api.Blob1, api.Client1];
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("returns the right model for each operation after a name collision", async () => {
    const result = await contracts(
      {},
      {
        source: {
          kind: "file",
          path: "tests/spec/name-collision/schema-prenumbered.json",
        },
      }
    );

    const issues = await consumerDiagnostics(
      result,
      `
      ${responseTypes}
      type First = Assert<Equal<Data<api.GetAResult>, {a:string}>>;
      type Second = Assert<Equal<Data<api.GetBResult>, {b:string}>>;
      type Third = Assert<Equal<Data<api.GetCResult>, {c:string}>>;
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("keeps numbered models and their responses when a fourth name collides", async () => {
    const result = await contracts(
      {},
      {
        source: {
          kind: "file",
          path: "tests/spec/name-collision/schema-multiple-canonicals.json",
        },
      }
    );

    const issues = await consumerDiagnostics(
      result,
      `
      ${responseTypes}
      type Base = Assert<Equal<api.FooBar, {fromFooBar:string}>>;
      type First = Assert<Equal<api.FooBar1, {fromFooBar1:string}>>;
      type Second = Assert<Equal<api.FooBar2, {fromFooBar2:string}>>;
      type Renamed = Assert<Equal<api.FooBar3, {fromFooUnderscoreBar:string}>>;
      type Extra = api./*TS2724*/FooBar4/*end*/;

      type BaseReply = Assert<Equal<Data<api.GetFoobarResult>, api.FooBar>>;
      type FirstReply = Assert<Equal<Data<api.GetFoobar1Result>, api.FooBar1>>;
      type SecondReply = Assert<Equal<Data<api.GetFoobar2Result>, api.FooBar2>>;
      type RenamedReply = Assert<Equal<Data<api.GetFooBarResult>, api.FooBar3>>;
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("separates input and output transitively without duplicating shared models", async () => {
    const result = await contracts({
      Account: {
        type: "object",
        required: ["id", "password", "name"],
        properties: {
          id: { type: "integer", readOnly: true },
          password: { type: "string", writeOnly: true },
          name: ref("Name"),
          children: { type: "array", items: ref("Account") },
        },
      },
      Tree: { properties: { root: ref("Account") } },
      Name: { type: "string" },
    });

    const issues = await consumerDiagnostics(
      result,
      `
      type Hidden = Assert<Equal<api.AccountInput["id"], undefined>>;
      type Secret = Assert<Equal<api.Account["password"], undefined>>;
      const both = {name: "Joe", id: 2, password: "pass"};
      // A variable carrying a read-only ID cannot be sent.
      const /*TS2322*/invalidInput/*end*/: api.AccountInput = both;
      // A nested response cannot carry a write-only password.
      const /*TS2322*/invalidOutput/*end*/: api.Tree = {root: {name: "Joe", id: 2, children: [both]}};
      const output: api.Tree = {root: {name:"Joe", id:2}};
      const input: api.TreeInput = {root: {name:"Joe", password:"pass", children:[{name:"Pat",password:"x"}]}};
      // A schema shared by both directions has no input variant.
      type Duplicate = api./*TS2694*/NameInput/*end*/;
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("shares int64 across overlapping fields without changing the referenced models", async () => {
    const result = await contracts({
      Id: { type: "integer", format: "int64" },
      Positive: { type: "integer", minimum: 1 },
      Entity: { type: "object", properties: { id: ref("Id") } },
      Limits: {
        type: "object",
        properties: { id: ref("Positive"), count: ref("Positive") },
      },
      RecordItem: { allOf: [ref("Limits"), ref("Entity")] },
      Sibling: {
        ...ref("Entity"),
        properties: { id: { type: "integer", maximum: 10 } },
        required: ["id"],
      },
      Nested: {
        allOf: [
          { properties: { item: ref("Entity") } },
          { properties: { item: ref("Limits") } },
        ],
      },
      Items: { allOf: [{ items: ref("Entity") }, { items: ref("Limits") }] },
      Codes: {
        allOf: [
          { additionalProperties: ref("Id") },
          { additionalProperties: ref("Positive") },
        ],
      },
      Split: {
        allOf: [ref("Limits"), { properties: { id: { format: "int64" } } }],
      },
    });

    const issues = await consumerDiagnostics(
      result,
      `
      type Composed = Assert<Equal<api.RecordItem["id"], bigint | undefined>>;
      type Sibling = Assert<Equal<api.Sibling["id"], bigint>>;
      type Original = Assert<Equal<api.Limits["id"], number | undefined>>;
      const item: api.RecordItem = {id: 1n, count: 2};
      const nested: api.Nested = {item};
      const items: api.Items = [item];
      const codes: api.Codes = {sku: 1n};
      const split: api.Split = item;
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("projects reordered tagged choices within the schema expansion budget", async () => {
    const integer = { type: "integer" };
    const format = { format: "int64" };

    const variants = (conditional: boolean) =>
      Array.from({ length: 240 }, (_, index) => {
        const wide = conditional && index % 2 === 0;

        return {
          type: "object",
          required: ["tag", "id", "count"],
          properties: {
            tag: { const: `v${index}` },
            id: wide ? { ...integer, ...format } : integer,
            count: wide ? format : integer,
          },
        };
      });

    const result = await contracts({
      Envelope: {
        type: "object",
        required: ["row"],
        properties: { row: { oneOf: variants(false) } },
        if: { required: ["flag"] },
        ...select("then", {
          properties: { row: { anyOf: variants(true).toReversed() } },
        }),
      },
    });

    const issues = await consumerDiagnostics(
      result,
      `
      type Row = api.Envelope["row"];
      type Wide = Extract<Row, { tag: "v0" }>;
      type Ordinary = Extract<Row, { tag: "v239" }>;
      type Id = Assert<Equal<Wide["id"], number | bigint>>;
      type Count = Assert<Equal<Wide["count"], number | bigint>>;
      type Plain = Assert<Equal<Ordinary["id" | "count"], number>>;
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("projects nested choices of tagged arrays within the schema budget", async () => {
    const integer = { type: "integer" };
    const strings = { type: "array", items: { type: "string" } };

    function choice(id: Raw) {
      const oneOf = Array.from({ length: 128 }, (_, tag) => ({
        type: "array",
        items: {
          type: "object",
          required: ["tag", "id"],
          properties: {
            tag: { const: `v${tag}` },
            id: tag % 2 === 0 ? id : integer,
          },
        },
      }));

      let rows: Raw = { oneOf };

      for (let level = 0; level < 12; level += 1) {
        rows = { anyOf: [strings, rows] };
      }

      return rows;
    }

    const rows = {
      allOf: [choice(integer), choice({ ...integer, format: "int64" })],
    };

    const result = await contracts({ A: rows, B: rows, C: rows, D: rows });

    expect(contents(result).match(/id: bigint/gu)).toHaveLength(256);
    expect(contents(result).match(/id: number/gu)).toHaveLength(256);

    const issues = await consumerDiagnostics(
      result,
      `
      type Elements = (api.A | api.B | api.C | api.D)[number];
      type Wide = Extract<Elements, { tag: "v0" }>;
      type Ordinary = Extract<Elements, { tag: "v127" }>;
      type Exact = Assert<Equal<Wide["id"], bigint>>;
      type Plain = Assert<Equal<Ordinary["id"], number>>;
      const a: api.A = [{ tag: "v0", id: 1n }];
      const b: api.B = [{ tag: "v127", id: 1 }];
      const c: api.C = [{ tag: "v126", id: 1n }];
      const d: api.D = ["text"];
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("emits a shared int64 projection once per model in a branching reference graph", async () => {
    const result = await contracts({
      Entity: { properties: { id: { type: "integer", format: "int64" } } },
      Limits: { properties: { id: { type: "integer", minimum: 0 } } },
      Entities: pair("Entity"),
      Ranges: pair("Limits"),
      Merged: { allOf: [pair("Entities"), pair("Ranges")] },
    });

    const issues = await consumerDiagnostics(
      result,
      `
      const merged: api.Merged = {left: {left: {id: 1n}}, right: {right: {id: 2n}}};
      const separate: api.Ranges = {left: {id: 1}, right: {id: 2}};
      `
    );

    expect(issues).toStrictEqual([]);
    // Entity declares the field once, as do EntityProjected and LimitsProjected.
    expect(contents(result).match(/id\?: bigint/gu) ?? []).toHaveLength(3);
  });

  it.each([
    {
      model: { type: "object" },
      sibling: {},
      allOf: false,
      copies: 1,
      span: "note",
    },
    { model: {}, sibling: {}, allOf: false, copies: 1, span: "wrong" },
    {
      model: {},
      sibling: { type: "object" },
      allOf: false,
      copies: 2,
      span: "wrong",
    },
    { model: {}, sibling: {}, allOf: true, copies: 1, span: "wrong" },
  ])(
    "shares referenced models across branches with distinct sibling properties in %j",
    async ({ model, sibling, allOf, copies, span }) => {
      const link = (name: string) =>
        allOf ? { allOf: [ref(name)] } : ref(name);

      const child = (name: string) => ({
        ...model,
        properties: {
          left: {
            ...link(name),
            ...sibling,
            properties: { note: { type: "string" } },
          },
          right: {
            ...link(name),
            ...sibling,
            properties: { note: { type: "boolean" } },
          },
        },
      });

      const result = await contracts({
        Root: child("Branch"),
        Branch: child("Leaf"),
        Leaf: {
          ...model,
          properties: { id: { type: "integer", format: "int64" } },
        },
      });

      const issues = await consumerDiagnostics(
        result,
        `
        const root: api.Root = {left: {note: "cat", right: {note: true, id: 1n}}};
        // The left child requires a string note. TypeScript can flag the field or the assignment.
        ${annotate("const wrong: api.Root = {left: {note: true}};", [2322, span])}
      `
      );

      expect(issues).toStrictEqual([]);
      expect(contents(result).match(/id\?: bigint/gu) ?? []).toHaveLength(
        copies
      );
    }
  );

  it("shares an allOf ancestor across distinct parents and removes duplicate intersections", async () => {
    const result = await contracts({
      Leaf: { properties: { label: { type: "string" } } },
      Left: { allOf: [ref("Leaf")], properties: { left: { type: "string" } } },
      Right: {
        allOf: [ref("Leaf")],
        properties: { right: { type: "string" } },
      },
      Pair: { allOf: [ref("Left"), ref("Right")], required: ["label"] },
      Twice: { allOf: [ref("Leaf"), ref("Leaf")] },
    });

    const issues = await consumerDiagnostics(
      result,
      `
      const pair: api.Pair = {label: "sample", left: "x", right: "y"};
      // The shared field remains required on the composed model.
      const /*TS2322*/withoutLabel/*end*/: api.Pair = {left: "x", right: "y"};
      const separate: api.Twice = {};
      `
    );

    expect(issues).toStrictEqual([]);
    expect(contents(result).match(/label: string/gu) ?? []).toHaveLength(1);
    expect(contents(result)).not.toContain("Leaf & Leaf");
  });

  it("keeps directional keys on shared references without numeric fields", async () => {
    const result = await contracts({
      Profile: {
        properties: {
          name: { type: "string" },
          token: { type: "string", writeOnly: true },
        },
      },
      Credentials: { properties: { token: { type: "string" } } },
      Profiles: pair("Profile"),
      Secrets: pair("Credentials"),
      Merged: { allOf: [pair("Profiles"), pair("Secrets")] },
    });

    const issues = await consumerDiagnostics(
      result,
      `
      const input: api.MergedInput = {left: {right: {name: "Jo", token: "secret"}}};
      // The credential is write-only in both branches of the output.
      const /*TS2322*/output/*end*/: api.Merged = {right: {left: {name: "Jo", token: "secret"}}};
      const separate: api.Secrets = {left: {token: "secret"}};
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("shares multipart alternatives across unrelated enclosing field declarations", async () => {
    const schemas: Raw = {
      Level0: { type: "object", properties: { x: { maxLength: 2 } } },
    };

    for (let layer = 1; layer <= 6; layer += 1) {
      const link = ref(`Level${layer - 1}`);
      const properties = { [`flag${layer}`]: { type: "boolean" } };
      schemas[`Level${layer}`] = {
        type: "object",
        anyOf: [{ ...link, properties }, link],
      };
    }

    const content = { "multipart/form-data": { schema: ref("Level6") } };

    const post = {
      requestBody: { required: true, content },
      responses: { 204: { description: "Sent" } },
    };

    const source = doc({
      openapi: "3.1.2",
      components: { schemas },
      paths: { "/form": { post } },
    });

    const result = success(await Sta.generate({ source }));
    const types = contents(result, "contracts.ts");

    // Level1, Level1MultipartInput and Level1Multipart each declare flag1 once.
    expect(types.match(/flag1\?: boolean/gu) ?? []).toHaveLength(3);
    expect(types).not.toContain("flag1?: unknown");
    expect(types.match(/x\?: Blob/gu) ?? []).toHaveLength(1);
  });

  it("keeps shared int64 fields and visibility through recursive references", async () => {
    const result = await contracts({
      Entity: {
        properties: {
          id: { type: "integer", format: "int64" },
          child: ref("Entity"),
          token: { type: "string", writeOnly: true },
        },
      },
      Limits: {
        properties: {
          id: { type: "integer", minimum: 0 },
          child: ref("Limits"),
          token: { type: "string" },
        },
      },
      Tree: {
        allOf: [ref("Entity"), ref("Limits")],
        properties: { once: { type: "string" } },
        required: ["once"],
      },
    });

    const issues = await consumerDiagnostics(
      result,
      `
      const tree: api.Tree = {once: "root", id: 1n, child: {id: 2n, child: {id: 3n}}};
      const input: api.TreeInput = {once: "root", child: {child: {id: 3n, token: "secret"}}};
      // The write-only field is hidden in both output branches.
      const /*TS2322*/output/*end*/: api.Tree = {once: "root", child: {child: {id: 3n, token: "secret"}}};
      const original: api.Limits = {id: 1, child: {id: 2}};
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("keeps sibling allOf fields when a base has only readOnly or writeOnly properties", async () => {
    const result = await contracts({
      Identity: { properties: { id: { type: "integer", readOnly: true } } },
      Credentials: {
        properties: { secret: { type: "string", writeOnly: true } },
      },
      Account: {
        allOf: [
          ref("Identity"),
          ref("Credentials"),
          { required: ["name"], properties: { name: { type: "string" } } },
        ],
      },
    });

    const issues = await consumerDiagnostics(
      result,
      `
      const input: api.AccountInput = {name:"Joe", secret:"key"};
      const output: api.Account = {name:"Joe", id:1};
      // A read-only value cannot be sent.
      const /*TS2322*/badInput/*end*/: api.AccountInput = {name:"Joe", id:1};
      // A write-only value cannot be returned.
      const /*TS2322*/badOutput/*end*/: api.Account = {name:"Joe", secret:"key"};
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it.each([false, true])(
    "keeps branch-specific requirements distinct when an int64 field is repeated = %s",
    async (repeat) => {
      const fields = repeat ? { properties: { id: { type: "integer" } } } : {};

      const result = await contracts({
        Row: {
          type: "object",
          properties: {
            image: { type: "string" },
            id: { type: "integer", format: "int64" },
          },
        },
        Choice: {
          allOf: [
            ref("Row"),
            {
              anyOf: [
                { ...fields, required: ["image"] },
                { ...fields, required: ["other"] },
              ],
            },
          ],
        },
      });

      const issues = await consumerDiagnostics(
        result,
        `
      const second: api.Choice = { id: 2n, other: true };
      const first: api.Choice = { id: 1n, image: "photo" };
      // An alternative cannot loosen the exact integer type.
      const plain: api.Choice = { /*TS2322*/id/*end*/: 1, image: "photo" };
      // One of the two fields must be present.
      const /*TS2322*/missing/*end*/: api.Choice = { id: 2n };
    `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it("applies inherited requirements only to the composed object and direction (#275)", async () => {
    const result = await contracts({
      Identity: { type: "integer", readOnly: true },
      UserCreate: {
        type: "object",
        properties: {
          image: { type: "string" },
          id: { allOf: [ref("Identity")] },
          secret: { type: "string", writeOnly: true },
          parent: ref("UserCreate"),
        },
      },
      RequiredFields: { required: ["secret", "id", "image"] },
      UserResponse: {
        allOf: [ref("RequiredFields"), { allOf: [ref("UserCreate")] }],
      },
      WithImage: { ...ref("UserCreate"), required: ["image"] },
      Closed: {
        type: "object",
        additionalProperties: false,
        properties: { name: { type: "string" } },
      },
      Impossible: { allOf: [ref("Closed"), { required: ["image"] }] },
      Choice: {
        allOf: [
          ref("UserCreate"),
          { anyOf: [{ required: ["image"] }, { required: ["other"] }] },
        ],
      },
    });

    const issues = await consumerDiagnostics(
      result,
      `
      const optional: api.UserCreate = {};
      const output: api.UserResponse = { id: 1, image: "photo", parent: {} };
      const input: api.UserResponseInput = { secret: "token", image: "photo" };
      type Image = Assert<Equal<api.UserResponse["image"], string>>;
      type Sibling = Assert<Equal<api.WithImage["image"], string>>;
      type Secret = Assert<Equal<api.UserResponse["secret"], undefined>>;
      type Identity = Assert<Equal<api.UserResponseInput["id"], undefined>>;
      type Impossible = Assert<Equal<api.Impossible, never>>;
      const alternative: api.Choice = { other: true };
      // The response must include the image.
      const /*TS2741*/missing/*end*/: api.UserResponse = { id: 1 };
      // The input must include the secret.
      const /*TS2741*/missingSecret/*end*/: api.UserResponseInput = { image: "photo" };
      // A required image must be a string.
      const invalid: api.WithImage = { /*TS2322*/image/*end*/: undefined };
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("warns once at each incompatible enum and preserves nullable and false schemas (#524, #668)", async () => {
    const values = ["RESOURCE", "ROUTE"];
    const items = { type: "string", enum: values };
    const parameter = { name: "kind", in: "query", type: "array", items };

    const source = doc({
      swagger: "2.0",
      definitions: {
        Impossible: { type: "object", enum: [false] },
        Nullable: { type: "object", enum: [false], "x-nullable": true },
        Flag: { type: "boolean", enum: [false] },
        No: false,
        Closed: { type: "object", additionalProperties: false },
      },
      paths: {
        "/items": {
          get: {
            parameters: [
              { ...parameter, enum: values },
              {
                ...parameter,
                name: "bare",
                items: { type: "string" },
                enum: values,
              },
              { ...parameter, name: "valid" },
            ],
            responses: { 200: { description: "OK" } },
          },
        },
      },
    });

    const result = await contracts({}, { source });
    expect(result.diagnostics).toMatchObject([
      {
        code: "SCHEMA_NEVER",
        severity: "warning",
        source: { pointer: "/paths/~1items/get/parameters/0" },
      },
      {
        code: "SCHEMA_NEVER",
        severity: "warning",
        source: { pointer: "/paths/~1items/get/parameters/1" },
      },
      {
        code: "SCHEMA_NEVER",
        severity: "warning",
        source: { pointer: "/definitions/Impossible" },
      },
    ]);

    const issues = await consumerDiagnostics(
      result,
      `
      type Query = NonNullable<api.GetItemsInput["query"]>;
      const allowed: Query = { valid: ["ROUTE"] };
      // No array equals either enum member.
      const invalid: Query = { /*TS2322*/kind/*end*/: ["RESOURCE"] };
      type Empty = Assert<Equal<api.Impossible, never>>;
      type Nullable = Assert<Equal<api.Nullable, null>>;
      type Flag = Assert<Equal<api.Flag, false>>;
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("resolves a remote path and its response relative to their own documents", async () => {
    const files = new Map<string, string>();

    for (const name of [
      "schema.yaml",
      "parts/repro.yaml",
      "parts/third.yaml",
    ]) {
      files.set(
        `/api/${name}`,
        await readFile(join("tests/spec/paths-by-url", name), "utf-8")
      );
    }

    const origin = await listen(({ pathname }) => {
      const file = files.get(pathname);

      return file === undefined
        ? new Response(null, { status: 404 })
        : new Response(file);
    });

    const url = new URL("/api/schema.yaml", origin).href;

    const result = success(
      await Sta.generate({ source: { kind: "url", url } })
    );

    const issues = await consumerDiagnostics(
      result,
      `
      ${responseTypes}
      type Reply = Awaited<ReturnType<api.Client["hello"]["getHello"]>>;
      type Body = Data<Reply>;
      type Response = Assert<SameModel<Body, api.Repository>>;
      type Alias = Assert<SameModel<api.RootRepository, Body>>;
      type Slug = Assert<Equal<Body["slug"], string | undefined>>;
      type Owner = Assert<Equal<Body["owner"], api.User | undefined>>;
      type Username = Assert<Equal<NonNullable<Body["owner"]>["username"], string | undefined>>;
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("preserves models across recursive references in separate files", async () => {
    const result = success(
      await Sta.generate({
        source: { kind: "file", path: "tests/spec/paths/schema-local.yaml" },
      })
    );

    const issues = await consumerDiagnostics(
      result,
      `
      ${responseTypes}
      type Repository = Data<api.GetRepositoryResult>;
      type User = Data<api.GetExternalUserResult>;
      type Container = Data<api.GetExternalContainerResult>;
      type Bridge = Data<api.GetExternalBridgeResult>;
      type RepositoryReply = Assert<SameModel<Repository, api.Repository>>;
      type UserReply = Assert<SameModel<User, api.User>>;
      type ContainerReply = Assert<SameModel<Container, api.CrossFileMixed>>;
      type BridgeReply = Assert<SameModel<Bridge, api.CrossBridge>>;
      type RootBridge = Assert<SameModel<api.BridgeViaRepro, Bridge>>;
      type RootUser = Assert<SameModel<api.UserViaRepro, User>>;
      type RootRepository = Assert<SameModel<api.RepositoryViaRepro, Repository>>;

      type Slug = Assert<Equal<Repository["slug"], string | undefined>>;
      type Username = Assert<Equal<User["username"], string | undefined>>;
      type Alias = NonNullable<Container["externalRepositoryAlias"]>;
      type Owner = Assert<SameModel<NonNullable<Alias["owner"]>, User>>;
      type Nested = NonNullable<Bridge["nestedFromRepro"]>;
      type UserAlias = Assert<SameModel<NonNullable<Nested["userAlias"]>, User>>;

      type Complex = Extract<api.ReproCrossUnionRoot, {unionAlias?: unknown}>;
      type Node = NonNullable<Complex["node"]>;
      type Member = Assert<SameModel<NonNullable<Node["users"]>[number], User>>;
      type Combined = NonNullable<Complex["allOfAlias"]>;
      type Envelope = Assert<SameModel<NonNullable<Combined["envelope"]>, api.MultiFileEnvelope>>;
      type Bundle = Extract<NonNullable<Complex["anyOfAlias"]>, {chain?: unknown}>;
      type Chain = Assert<SameModel<NonNullable<Bundle["chain"]>[number], Nested>>;
      type Cycle = NonNullable<Bundle["cyclic"]>;
      type Back = NonNullable<Cycle["cyclics"]>["bar"];
      type Recursive = Assert<SameModel<NonNullable<Back>, Cycle>>;
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("exports external discriminator targets once without narrowing the parent", async () => {
    const dir = await temporaryDirectory();
    const path = join(dir, "api.yaml");
    await writeFile(
      path,
      `openapi: 3.1.1
info: {title: Pets, version: "1"}
paths: {}
components:
  schemas:
    Pet:
      type: object
      required: [kind]
      properties: {kind: {type: string}}
      discriminator:
        propertyName: kind
        mapping: {cat: ./models.yaml#/Cat, lion: ./models.yaml#/Cat}
    Dog:
      allOf:
        - $ref: '#/components/schemas/Pet'
        - required: [bark]
          properties: {bark: {type: integer}}
`
    );
    await writeFile(
      join(dir, "models.yaml"),
      `Cat:
  allOf:
    - $ref: ./api.yaml#/components/schemas/Pet
    - required: [meow]
      properties: {meow: {type: integer}}
`
    );

    const result = await contracts({}, { source: { kind: "file", path } });

    const issues = await consumerDiagnostics(
      result,
      `
      const pet: api.Pet = {kind:"cat"};
      const dog: api.Dog = {kind:"dog", bark:1};
      const cat: api.Cat = {kind:"other", meow:1};
      // Only the derived type requires meow.
      const /*TS2322*/incomplete/*end*/: api.Cat = pet;
      // Both tags share one model.
      type Duplicate = api./*TS2724*/Cat1/*end*/;
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("resolves named discriminator mappings independently of root keys and file references", async () => {
    const dir = await temporaryDirectory();
    await writeFile(
      join(dir, "models.Cat"),
      "type: object\nrequired: [kind, age]\nproperties: {kind: {enum: [other]}, age: {type: integer}}"
    );

    const value = {
      openapi: "3.0.3",
      info: { title: "Pets", version: "1" },
      paths: {},
      components: {
        schemas: {
          "models.Cat": {
            required: ["kind", "lives"],
            properties: { kind: { enum: ["cat"] }, lives: { type: "integer" } },
          },
          info: {
            required: ["kind", "breed"],
            properties: { kind: { enum: ["dog"] }, breed: { type: "string" } },
          },
          Imported: { $ref: "models.Cat" },
          Pet: {
            oneOf: [ref("models.Cat"), ref("info"), { $ref: "./models.Cat" }],
            discriminator: {
              propertyName: "kind",
              mapping: {
                cat: "models.Cat",
                dog: "info",
                other: "./models.Cat",
              },
            },
          },
        },
      },
    };

    const result = await contracts(
      {},
      {
        source: {
          kind: "document",
          baseUri: pathToFileURL(join(dir, "api.yaml")).href,
          value,
        },
      }
    );

    const issues = await consumerDiagnostics(
      result,
      `
      const cat: api.Pet = {kind:"cat", lives:9};
      const dog: api.Pet = {kind:"dog", breed:"Collie"};
      const other: api.Pet = {kind:"other", age:3};
      const imported: api.Imported = {kind:"other", age:3};
      // The cat schema requires lives.
      const wrong: api.Pet = {kind:"cat", /*TS2353*/age/*end*/:3};
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it.each([
    ["x-enumnames", "x-enumdescriptions"],
    ["xEnumNames", "xEnumDescriptions"],
  ])(
    "preserves %s labels after filtering out a member",
    async (names, descriptions) => {
      const result = await contracts({
        State: {
          type: "integer",
          enum: [0, 1],
          minimum: 1,
          [names]: ["CLOSED", "READY"],
          [descriptions]: ["No vacancies", "Now accepting"],
        },
      });

      const code = contents(result);
      expect(code).toContain("Now accepting");
      expect(code).toContain("READY: 1");
      expect(code).not.toContain("No vacancies");
    }
  );

  it("exports named and inline enum objects with literal value types", async () => {
    const result = await contracts({
      Colour: {
        type: ["string", "null"],
        enum: ["red", null, 23, "green"],
        "x-enumNames": ["Scarlet", "Absent", "Wrong", "Leaf"],
        "x-enumDescriptions": [
          "Red shade",
          "No shade",
          "Invalid",
          "Green shade",
        ],
      },
      Box: {
        properties: {
          colour: ref("Colour"),
          code: { type: "integer", enum: [-1, 1] },
        },
      },
    });

    const code = contents(result);
    expect(code).toContain("Green shade");
    expect(code).toContain("Leaf");
    expect(code).not.toContain("Wrong");
    expect(code).not.toContain("Invalid");

    const issues = await consumerDiagnostics(
      result,
      `
      type Keys = Assert<Equal<keyof typeof api.Colour, "Scarlet" | "Leaf">>;
      type Colour = Assert<Equal<api.Colour, "red" | "green" | null>>;
      type Code = Assert<Equal<api.BoxCodeEnum, -1 | 1>>;
      const green: "green" = api.Colour.Leaf;
      const negative: -1 = api.BoxCodeEnum.ValueNegative1;
      const box: api.Box = {colour:green, code:negative};
      const positive: api.Box = {colour:"red", code:api.BoxCodeEnum.Value1};
      // enum members are readonly
      api.Colour./*TS2540*/Scarlet/*end*/ = "red";
      const none: api.Box = {colour:null};
      // incompatible schema type
      const /*TS2322*/invalid/*end*/: api.Box = {colour:23};
      // not a declared value
      const /*TS2322*/outside/*end*/: api.Box = {code:0};
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("intersects 3.1 enums across allOf while retaining 3.0 nullable semantics (#324)", async () => {
    const schemas = {
      Status: { type: "string", enum: ["up", "down"], nullable: true },
      Online: {
        allOf: [ref("Status"), { type: "string", enum: ["up", "starting"] }],
      },
      Limited: { type: ["string", "null"], enum: ["up"] },
      Foreign: { type: "string", enum: [null, "ok"] },
      NoValue: { type: "integer", enum: ["x"] },
      Flag: { type: "boolean", enum: [true] },
      Tuple: { enum: [["yes", 1], null] },
    };

    const modern = await contracts(schemas);

    const modernIssues = await consumerDiagnostics(
      modern,
      `
      type Values = Assert<Equal<api.Status, "up" | "down">>;
      type Online = Assert<Equal<api.Online, "up">>;
      type Limited = Assert<Equal<api.Limited, "up">>;
      type Foreign = Assert<Equal<api.Foreign, "ok">>;
      type NoValue = Assert<Equal<api.NoValue, never>>;
      type Flag = Assert<Equal<api.Flag, true>>;
      // boolean enums only export a type
      const flag = api./*TS2339*/Flag/*end*/;
      // composite enums only export a type
      const tuple = api./*TS2339*/Tuple/*end*/;
      type Tuple = Assert<Equal<api.Tuple, ["yes", 1] | null>>;
    `
    );

    expect(modernIssues).toStrictEqual([]);
    const legacy = await contracts(schemas, {}, "3.0.3");

    const legacyIssues = await consumerDiagnostics(
      legacy,
      `
      type Values = Assert<Equal<api.Status, "up" | "down" | null>>;
    `
    );

    expect(legacyIssues).toStrictEqual([]);
  });

  it("reduces finite exclusions at the use site and warns for unrestricted ones", async () => {
    const result = await contracts({
      Status: { type: "string", enum: ["unknown", "active", "paused"] },
      User: {
        type: "object",
        properties: {
          status: ref("Status"),
          limited: { ...ref("Status"), not: { enum: ["unknown"] } },
          free: { type: "string", not: { const: "unknown" } },
          forbidden: { not: {} },
        },
      },
    });

    const issues = await consumerDiagnostics(
      result,
      `
      const full: api.User = {status:"unknown", limited:"active", free:"open"};
      // Only the limited field excludes this status.
      const restricted: api.User = {/*TS2322*/limited/*end*/:"unknown"};
      // No value is allowed for this field.
      const forbidden: api.User = {/*TS2322*/forbidden/*end*/:null};
      type Allowed = Assert<Equal<api.User["limited"], "active" | "paused" | undefined>>;
    `
    );

    expect(issues).toStrictEqual([]);
    expect(result.diagnostics).toMatchObject([
      {
        code: "SCHEMA_APPROXIMATION",
        source: { pointer: "/components/schemas/User/properties/free" },
      },
    ]);
  });

  it("emits object type aliases with unknown for unconstrained fields (#280, #526)", async () => {
    const result = await contracts({
      User: {
        type: "object",
        properties: { username: { type: "string" }, metadata: {} },
      },
    });

    const issues = await consumerDiagnostics(
      result,
      `
      declare const user: api.User;
      const record: Record<string, unknown> = user;
      type Metadata = Assert<Equal<api.User["metadata"], unknown>>;
      // Unconstrained data requires narrowing.
      const /*TS2322*/text/*end*/: string = user.metadata;
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("applies untyped container keywords only to the corresponding JSON values", async () => {
    const properties = { name: { type: "string" } };
    const items = { type: "integer" };

    const result = await contracts({
      Named: { properties },
      Values: { items },
      Mixed: { properties, items, required: ["name"] },
      Sized: { properties: { length: { type: "integer" } }, items },
      NamedObject: {
        type: "object",
        allOf: [{ properties, required: ["name"] }],
      },
      NamedArray: { type: "array", ...ref("Values") },
    });

    const issues = await consumerDiagnostics(
      result,
      `
      const named: api.Named[] = [null, false, "ok", 7, [], {name: "cat"}];
      const values: api.Values[] = [null, "ok", {}, {name: 3}, [1, 2]];
      const mixed: api.Mixed[] = [null, 7, false, [], [2], {name: "cat"}];
      // The property still has to be a string.
      const /*TS2322*/wrong/*end*/: api.Named = {name: false};
      // The array still has to contain integers.
      const invalid: api.Values = [/*TS2322*/"x"/*end*/];
      // The name is required for object values.
      const /*TS2322*/missing/*end*/: api.Mixed = {};
      // An array's length cannot bypass its item constraints.
      const /*TS2322*/bypass/*end*/: api.Sized = ["x"];
      // An explicit object constraint excludes primitives.
      const /*TS2322*/excluded/*end*/: api.NamedObject = 1;
      type Name = Assert<Equal<api.NamedObject["name"], string>>;
      type Item = Assert<Equal<api.NamedArray[number], number>>;
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("applies untyped constraints to matching 3.1 type alternatives", async () => {
    const integer = { type: "integer" };

    const result = await contracts({
      Values: { items: integer, properties: { x: integer }, required: ["x"] },
      Mixed: { ...ref("Values"), type: ["object", "array"] },
      RecordOrText: { type: ["object", "string"], allOf: [ref("Values")] },
      List: { ...ref("Values"), type: ["array"] },
      Pair: {
        prefixItems: [integer, { type: "string" }],
        items: false,
        minItems: 1,
      },
      MaybePair: { ...ref("Pair"), type: ["array", "null"] },
    });

    const issues = await consumerDiagnostics(
      result,
      `
      declare const mixed: api.Mixed, record: api.RecordOrText, pair: api.MaybePair;
      if (Array.isArray(mixed)) mixed.map(value => value.toFixed());
      else mixed.x satisfies number;
      if (typeof record !== "string") record.x satisfies number;
      if (pair !== null) {
        pair[0] satisfies number;
        pair[1] satisfies string | undefined;
        pair.length satisfies 1 | 2;
      }
      type Item = Assert<Equal<api.List[number], number>>;
      declare const list: api.List;
      // Array methods must also enforce the item type.
      list.push(/*TS2345*/"bad"/*end*/);
      const alternatives: api.Mixed[] = [[1], { x: 2 }];
      const text: api.RecordOrText = "ok";
      const pairs: api.MaybePair[] = [null, [1], [2, "ok"]];
      // Array elements must be integers.
      const badList: api.Mixed = [/*TS2322*/"bad"/*end*/];
      // Objects must have a numeric x.
      const badObject: api.Mixed = { /*TS2322*/x/*end*/: "bad" };
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it.each(fetchModes)(
    "limits maxProperties zero to the empty object in %s clients",
    async (mode) => {
      const text = { type: "string" };
      const limit = { maxProperties: 0 };
      const empty = { type: "object", ...limit };
      const properties = { content: text, filename: text };

      const file = {
        type: ["object", "null"],
        properties,
        anyOf: [{ required: ["content"] }, { required: ["filename"] }, empty],
      };

      const source = schemaDocument("3.1.2", {
        Files: { type: "object", additionalProperties: file },
        Empty: empty,
        Optional: { ...empty, properties },
        Dictionary: { ...empty, additionalProperties: text },
        Implicit: limit,
        Alias: ref("Implicit"),
        Composed: { type: "object", properties, allOf: [ref("Alias")] },
        Local: { type: "object", properties, allOf: [limit] },
        Mixed: { type: ["array", "object", "string"], ...limit },
        Identifier: { type: "integer", format: "int64", ...limit },
        IdWith: { type: "integer", format: "int64", allOf: [limit] },
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        const files: api.Files = {
          "one.md": {}, "two.md": null, "three.md": { content: "ok" },
          "four.md": { filename: "new.md", other: 3 },
        };
        type InvalidFile = Assert<{ "sample.md": { other: 3 } } extends api.Files ? false : true>;
        type Empty = api.Empty | api.Optional | api.Dictionary | api.Composed;
        type NoKnownKey = Assert<{ content: "ok" } extends Empty ? false : true>;
        type NoOtherKey = Assert<{ other: "ok" } extends Empty ? false : true>;
        const empty: api.Empty & api.Optional & api.Dictionary & api.Composed = {};
        type NoSiblingKey = Assert<{ content: "ok" } extends api.Local ? false : true>;
        const local: api.Local = {};
        const scalar: api.Identifier & api.IdWith = 1n;
        const values: api.Implicit[] = [null, true, 1, "ok", [], [1], {}];
        const mixed: api.Mixed[] = [[], [1], {}, "ok"];
        type NoObject = Assert<{ extra: 1 } extends api.Implicit | api.Mixed ? false : true>;
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it.each(fetchModes)(
    "excludes only objects when minProperties exceeds maxProperties in %s clients",
    async (mode) => {
      const zero = { minProperties: 1, maxProperties: 0 };
      const positive = { minProperties: 2, maxProperties: 1 };
      const split = { allOf: [{ minProperties: 2 }, ref("AtMostOne")] };
      const mixed = { type: ["array", "object", "string"] };

      const source = schemaDocument("3.2.1", {
        Impossible: { type: "object", ...zero },
        Reversed: { type: "object", ...positive },
        Implicit: zero,
        Composed: { type: "object", allOf: [ref("Implicit")] },
        Mixed: { ...mixed, ...positive },
        Nullable: { type: ["object", "null"], ...zero },
        AtMostOne: { maxProperties: 1 },
        Split: { type: "object", ...split },
        SplitMixed: { ...mixed, ...split },
        SplitImplicit: split,
        Choice: { anyOf: [ref("Impossible"), { type: "string" }] },
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        type Impossible = Assert<Equal<api.Impossible, never>>;
        type Reversed = Assert<Equal<api.Reversed, never>>;
        type Composed = Assert<Equal<api.Composed, never>>;
        type Nullable = Assert<Equal<api.Nullable, null>>;
        type Mixed = Assert<Equal<api.Mixed, unknown[] | string>>;
        type Split = Assert<Equal<api.Split, never>>;
        type SplitMixed = Assert<Equal<api.SplitMixed, unknown[] | string>>;
        type Choice = Assert<Equal<api.Choice, string>>;
        const values: (api.Implicit & api.SplitImplicit)[] = [null, true, 1, "ok", [], [1]];
        const valid: api.AtMostOne = { x: 1 };
        const /*TS2322*/empty/*end*/: api.Implicit = {};
        const /*TS2322*/populated/*end*/: api.Reversed = { x: 1 };
        const invalid: api.SplitImplicit = { /*TS2353*/x/*end*/: 1 };
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it("allows disjoint object variables for open models with only optional fields", async () => {
    const properties = { x: { type: "string" } };
    const open = { type: "object", properties };

    const result = await contracts({
      Open: open,
      Implicit: { properties },
      Nested: { type: "array", items: ref("Open") },
      Closed: { ...open, additionalProperties: false },
      Mixed: { ...open, type: ["object", "array"], items: { type: "number" } },
      Sized: { type: "object", properties: { length: { type: "number" } } },
    });

    const issues = await consumerDiagnostics(
      result,
      `
      interface Other { y: number }
      interface Extended extends api.Open { y: number }
      declare const other: Other;
      const open: api.Open = other;
      const implicit: api.Implicit = other;
      const extended: Extended = other;
      const values: api.Nested = [other, { x: "hello" }, {}];
      const array: api.Mixed = [1, 2];
      type Keys = Assert<Equal<Extract<keyof api.Open, string>, "x">>;
      type NoExtra = Assert<Other extends api.Closed ? false : true>;
      type NoArray = Assert<[] extends api.Open ? false : true>;
      type NoReadonly = Assert<readonly string[] extends api.Sized ? false : true>;
      type NoPrimitive = Assert<string extends api.Sized ? false : true>;
      type NoBypass = Assert<string[] extends api.Mixed ? false : true>;
      type WrongField = Assert<{ x: number } extends api.Open ? false : true>;
      // Keep excess-property checks on fresh object literals.
      const typo: api.Open = { /*TS2353*/xx/*end*/: "bad" };
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("keeps optional closed fields visible through an allOf object constraint", async () => {
    const properties = { tag: { type: "string" } };
    const closed = { properties, additionalProperties: false };
    const object = { type: "object" };

    const result = await contracts({
      Tag: { ...object, allOf: [closed] },
      Split: { ...object, allOf: [{ items: true }, closed] },
      ObjectOnly: object,
      Base: { ...object, ...closed },
      Referenced: { ...object, allOf: [ref("Base")] },
      Reversed: { allOf: [ref("ObjectOnly"), ref("Base")] },
      Method: {
        ...object,
        allOf: [{ ...closed, properties: { valueOf: true } }],
      },
      Open: { ...object, allOf: [{ properties }] },
      Narrowed: {
        ...object,
        allOf: [ref("Base"), { properties: { tag: { const: "ok" } } }],
      },
    });

    const issues = await consumerDiagnostics(
      result,
      `
      interface Named { tag: string }
      interface Other { other: number }
      interface Value { valueOf: unknown }
      declare const named: Named, other: Other, value: Value;
      const tags: (api.Tag & api.Split & api.Referenced & api.Reversed)[] = [{}, named];
      const methods: api.Method[] = [{}, value];
      const open: api.Open = other;
      const narrowed: api.Narrowed[] = [{}, { tag: "ok" }];
      type Closed = api.Tag | api.Split | api.Referenced | api.Reversed | api.Method | api.Narrowed;
      type Narrow = Assert<Equal<api.Narrowed["tag"], "ok" | undefined>>;
      type NoOther = Assert<Other extends Closed ? false : true>;
      type NoArray = Assert<number[] extends Closed ? false : true>;
      type NoIndex = Assert<string extends keyof api.Referenced ? false : true>;
      type NoReversedIndex = Assert<string extends keyof api.Reversed ? false : true>;
      type NoPrimitive = Assert<number extends api.Method ? false : true>;
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("rejects disjoint variables and primitives for closed objects with optional method names", async () => {
    const text = { type: "string" };
    const open = { type: "object", properties: { valueOf: true } };
    const closed = { ...open, additionalProperties: false };
    const mixed = { type: ["object", "array", "string"] };
    const items = { items: { type: "integer" } };

    const result = await contracts({
      ClosedObject: text,
      NonNullable: text,
      Symbol: text,
      Open: open,
      Bare: closed,
      Intersect: { allOf: [closed, { type: "object" }] },
      Reversed: { allOf: [{ type: "object" }, ref("Bare")] },
      Outer: { ...closed, ...mixed, allOf: [items] },
      Inner: {
        ...mixed,
        allOf: [
          {
            ...items,
            properties: { toString: text },
            additionalProperties: false,
          },
        ],
      },
    });

    const issues = await consumerDiagnostics(
      result,
      `
      interface Other { extra: number }
      interface Value { valueOf: unknown }
      interface Label { toString?: string }
      declare const other: Other, value: Value, label: Label;
      const open: api.Open = other;
      const bare: api.Bare[] = [{}, value];
      const records: Record<string, unknown>[] = bare;
      const intersect: api.Intersect = value, reversed: api.Reversed = value;
      const outer: api.Outer[] = [{}, value, "ok", [1]];
      const inner: api.Inner[] = [{}, label, "ok", [1]];
      const /*TS2322*/wrongOuter/*end*/: api.Outer = other;
      const /*TS2322*/wrongInner/*end*/: api.Inner = other;
      type NoExtra = Assert<Other extends api.Bare ? false : true>;
      type Primitive = number | boolean | bigint | symbol;
      type NoPrimitives = Assert<Equal<Extract<Primitive, api.Bare | api.Outer | api.Inner>, never>>;
      type NoIterable = Assert<Equal<Extract<string | readonly number[], api.Bare>, never>>;
      type NoList = Assert<string[] extends api.Outer | api.Inner ? false : true>;
      type ValueRead = Assert<Equal<api.Bare["valueOf"], unknown>>;
      type Fields = Exclude<api.Inner, string | number[]>;
      type Keys = Assert<Equal<Extract<keyof Fields, string>, "toString">>;
      type LabelRead = Assert<Equal<Fields["toString"], string | Object["toString"] | undefined>>;
      type Names = Assert<Equal<api.ClosedObject & api.NonNullable1 & api.Symbol1, string>>;
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("excludes primitives and arrays with methods named like closed object fields", async () => {
    const closed = { type: "object", additionalProperties: false };
    const methods = { ...closed, properties: { map: true, trim: true } };

    const result = await contracts({
      Methods: methods,
      RequiredMap: { ...methods, required: ["map"] },
      RequiredConstructor: {
        ...closed,
        properties: { constructor: true },
        required: ["constructor"],
      },
    });

    const issues = await consumerDiagnostics(
      result,
      `
      interface Methods { map: unknown }
      interface WithConstructor { constructor: unknown }
      declare const methods: Methods, own: WithConstructor;
      const optional: api.Methods[] = [{}, methods, { trim: 1 }];
      const required: api.RequiredMap = methods;
      const named: api.RequiredConstructor = own;
      type NoList = Assert<number[] extends api.Methods | api.RequiredMap | api.RequiredConstructor ? false : true>;
      type NoString = Assert<string extends api.Methods | api.RequiredConstructor ? false : true>;
      type NoNumber = Assert<number extends api.RequiredConstructor ? false : true>;
      type NoMissing = Assert<{} extends api.RequiredMap ? false : true>;
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it.each([...fetchModes, "standalone"] as const)(
    "requires declared prototype fields without narrowing their values (%s)",
    async (mode) => {
      const source = schemaDocument("3.1.2", {
        DeclaredKeys: { type: "string" },
        NoInfer: { type: "number" },
        Anything: true,
        Label: { type: "string" },
        Alias: ref("Label"),
        Count: { type: "integer" },
        Choice: { anyOf: [ref("Alias"), ref("Count")] },
        OpenChoice: { anyOf: [ref("Alias"), ref("Anything")] },
        Selected: requiredField("valueOf", ref("Choice")),
        Named: {
          type: "object",
          properties: {
            toString: ref("Alias"),
            constructor: {
              type: "object",
              properties: { name: ref("Count") },
              required: ["name"],
            },
          },
          required: ["toString", "constructor"],
        },
        Typed: {
          type: "object",
          properties: {
            constructor: { type: "array", items: true },
            toString: { enum: ["a", "b"] },
            valueOf: { type: "object", additionalProperties: true },
          },
          required: ["constructor", "toString", "valueOf"],
        },
        Entry: {
          type: "object",
          properties: { constructor: true, valueOf: ref("OpenChoice") },
          required: ["constructor", "valueOf"],
        },
        Tree: {
          type: "object",
          properties: {
            toString: { anyOf: [ref("Anything"), { type: "string" }] },
            child: ref("Tree"),
          },
          required: ["toString"],
        },
        Localised: {
          type: "object",
          properties: { toLocaleString: true },
          required: ["toLocaleString"],
        },
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        interface Entry { constructor: unknown; valueOf: unknown }
        interface Extended extends api.Typed { id: number }
        interface Labelled extends api.Named { id: number }
        interface Chosen extends api.Selected { id: number }
        const selected: Chosen = { id: 1, valueOf: "text" };
        const numeric: Chosen = { id: 2, valueOf: 42 };
        declare const own: Entry, input: unknown;
        const entry: api.Entry = own;
        entry.constructor = input;
        entry.valueOf = input;
        const copy: api.Entry = { ...entry };
        type Value = Assert<Equal<api.Entry["valueOf"], unknown>>;
        const /*TS2322*/empty/*end*/: api.Entry = {};
        const /*TS2322*/missingConstructor/*end*/: api.Entry = { valueOf: 1 };
        const /*TS2322*/missingValue/*end*/: api.Entry = { constructor: 1 };
        declare const tree: api.Tree;
        const nested: api.Tree = { toString: input, child: tree };
        const /*TS2322*/missingMethod/*end*/: api.Tree = {};
        const /*TS2322*/array/*end*/: api.Tree = [1];
        const /*TS2322*/tuple/*end*/: api.Localised = [1] as const;
        declare const iterable: Iterable<number> & { toLocaleString: string };
        const localised: api.Localised = iterable;
        `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it("follows the types of inherited function properties through recursive models", async () => {
    const result = await contracts(
      {
        Count: { type: "integer" },
        Leaf: requiredField("name", ref("Count")),
        Link: requiredField("caller", ref("Leaf")),
        Label: requiredField("valueOf", ref("Link")),
        Recursive: requiredField("constructor", ref("Recursive")),
        Constant: requiredField("constructor", { const: { prototype: 1 } }),
        Method: requiredField(
          "constructor",
          requiredField("name", requiredField("toUpperCase", {}))
        ),
      },
      {},
      "3.1.2"
    );

    const issues = await consumerDiagnostics(
      result,
      `
      interface Labelled extends api.Label { id: number }
      const label: Labelled = { id: 1, valueOf: { caller: { name: 2 } } };
      const constant: api.Constant = { constructor: { prototype: 1 } };
      const method: api.Method = { constructor: { name: { toUpperCase: 1 } } };
      const /*TS2322*/missingRecursive/*end*/: api.Recursive = {};
      const /*TS2322*/missingConstant/*end*/: api.Constant = {};
      const /*TS2322*/missingMethod/*end*/: api.Method = {};
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("prevents arrays from bypassing item constraints through an object alternative", async () => {
    const integer = { type: "integer" };
    const sized = { properties: { length: integer }, required: ["length"] };

    const sort = requiredField(
      "sort",
      requiredField("name", { type: "string" })
    );

    const result = await contracts({
      Sorted: sort,
      SortedOrList: { ...sort, type: ["object", "array"], items: integer },
      Items: { items: integer },
      Sized: { ...ref("Items"), type: ["object", "array"], ...sized },
      Reversed: { allOf: [ref("Items")], type: ["array", "object"], ...sized },
      Direct: { type: ["object", "array"], items: integer, ...sized },
      Inferred: { items: integer, ...sized },
      Conditional: {
        type: ["object", "array"],
        ...sized,
        items: integer,
        if: { required: ["ok"] },
        ...select("then", { patternProperties: { "^p": integer } }),
      },
      Length: { type: "object", ...sized },
      Choice: { anyOf: [ref("Length"), { type: "array", items: integer }] },
      Closed: {
        type: "object",
        properties: sized.properties,
        additionalProperties: false,
      },
      First: { type: "object", properties: { "0": integer }, required: ["0"] },
      Fixed: { enum: [{ length: 2 }, { "0": 1 }] },
    });

    const issues = await consumerDiagnostics(
      result,
      `
      const object: api.Sized = { length: 2 };
      interface Sortable extends api.Sorted, Iterable<number> {}
      declare const sortable: Sortable;
      const sorted: api.Sorted = { sort: { name: "ok" } };
      const mixed: api.SortedOrList[] = [sorted, sortable, [1]];
      const /*TS2322*/wrongSort/*end*/: api.Sorted = ["wrong"];
      type NoSortBypass = Assert<string[] extends api.SortedOrList ? false : true>;
      const array: api.Reversed = [2];
      interface SizedValue { length: number }
      declare const sized: SizedValue;
      const referenced: api.Sized = sized;
      const inferred: api.Inferred = sized;
      const conditional: api.Conditional[] = [sized, { length: 1, p: 2 }];
      const direct: api.Direct[] = [sized, [1, 2]];
      const choice: api.Choice[] = [sized, []];
      const closed: api.Closed[] = [{}, sized];
      const fixed: api.Fixed[] = [{ length: 2 }, { "0": 1 }];
      const first: api.First = { "0": 3 };
      type NoString = Assert<string extends api.Length ? false : true>;
      type NoStringArray = Assert<string[] extends api.Direct ? false : true>;
      type NoConditional = Assert<string[] extends api.Conditional ? false : true>;
      type NoBypass = Assert<string[] extends api.Choice ? false : true>;
      type NoEmpty = Assert<[] extends api.Closed ? false : true>;
      type NoExtra = Assert<{extra: 1} extends api.Closed ? false : true>;
      type NoTuple = Assert<[1] extends api.First ? false : true>;
      type NoFixed = Assert<readonly [1, 2] extends api.Fixed ? false : true>;
      // A numeric length does not make a string array valid.
      const wrong: api.Sized = [/*TS2322*/"bad"/*end*/];
      // The same item constraint applies through allOf.
      const reversed: api.Reversed = [/*TS2322*/"bad"/*end*/];
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("keeps large allOf intersections of untyped constraints usable", async () => {
    const fields = Array.from({ length: 10 }, (_, index) => `key${index}`);

    const schemas = Object.fromEntries(
      fields.map((key) => [
        key,
        { properties: { [key]: { type: "string" } }, required: [key] },
      ])
    );

    const parts = Object.values(schemas);

    const checked = Object.fromEntries(
      Object.entries(schemas).map(([name, part]) => [
        `Checked${name}`,
        { ...part, not: { type: "number" } },
      ])
    );

    const result = await contracts({
      ...schemas,
      ...checked,
      Inline: { allOf: parts },
      Linked: { allOf: fields.map(ref) },
      Checked: { allOf: Object.values(checked) },
      CheckedRefs: { allOf: Object.keys(checked).map(ref) },
      Nested: {
        allOf: parts.map((part) => ({ ...part, allOf: [{ minLength: 2 }] })),
      },
      Root: { properties: { id: { type: "integer" } } },
      Siblings: { allOf: parts.map((part) => ({ ...ref("Root"), ...part })) },
    });

    const issues = await consumerDiagnostics(
      result,
      `
      const inline: api.Inline = false;
      const linked: api.Linked = null;
      const checked: api.Checked = [];
      const referenced: api.CheckedRefs = true;
      const nested: api.Nested = "Ok";
      const siblings: api.Siblings = false;
      // Objects must satisfy all ten constraints.
      const /*TS2322*/sparse/*end*/: api.Linked = {key0: "cat"};
      // The not constraint does not remove the required fields.
      const /*TS2322*/missing/*end*/: api.CheckedRefs = {};
      // Siblings must constrain objects alongside the target.
      const /*TS2322*/partial/*end*/: api.Siblings = {id: 1};
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("preserves tuples with equal or distinct bounds, object constants and dictionaries (#489)", async () => {
    const result = await contracts({
      Point: {
        type: "array",
        items: { type: "number" },
        minItems: 2,
        maxItems: 2,
      },
      Fixed: {
        type: "array",
        items: { type: "integer" },
        minItems: 2,
        maxItems: 3,
      },
      Mixed: {
        prefixItems: [{ type: "string" }, { type: "boolean" }],
        minItems: 1,
        items: { type: "integer" },
      },
      Closed: { prefixItems: [{ const: "a" }], items: false },
      Impossible: { type: "array", items: false, minItems: 1 },
      ObjectConst: { const: { "field-name": [true, 2] } },
      EmptyConst: { const: {} },
      EmptyChoice: { enum: [{}, "ok"] },
      NestedEmpty: { const: [{ data: {} }] },
      Dictionary: { additionalProperties: { type: "string" } },
      Keys: {
        type: "object",
        propertyNames: { enum: ["one", "two"] },
        additionalProperties: { type: "number" },
      },
      Empty: { additionalProperties: false },
      Yes: true,
      No: false,
    });

    const issues = await consumerDiagnostics(
      result,
      `
      type Point = Assert<Equal<api.Point, [number, number]>>;
      type RejectShort = Assert<[1] extends api.Fixed ? false : true>;
      type RejectLong = Assert<[1,2,3,4] extends api.Fixed ? false : true>;
      type RejectType = Assert<["x","y"] extends api.Mixed ? false : true>;
      type RejectRest = Assert<["a",5] extends api.Closed ? false : true>;
      type RejectExtra = Assert<{ extra:1 } extends api.Empty ? false : true>;
      type RejectScalar = Assert<number extends api.EmptyConst ? false : true>;
      type RejectArray = Assert<[] extends api.EmptyConst ? false : true>;
      type RejectKey = Assert<{ x:1 } extends api.EmptyConst ? false : true>;
      type RejectOther = Assert<"bad" extends api.EmptyChoice ? false : true>;
      type RejectNested = Assert<[{ data:true }] extends api.NestedEmpty ? false : true>;
      const empties: api.EmptyChoice[] = [{}, "ok"];
      const nested: api.NestedEmpty = [{ data: {} }];
      type Exact = Assert<Equal<keyof api.Keys, "one" | "two">>;
      type Impossible = Assert<Equal<api.Impossible, never>>;
      type Yes = Assert<Equal<api.Yes, unknown>>;
      type No = Assert<Equal<api.No, never>>;
      const fixed: api.Fixed = [1,2], tuple: api.Mixed = ["s",true,1,2], short: api.Mixed = ["s"], closed: api.Closed = [];
      const dictionary: api.Dictionary = {free:"yes"};
      const complex: api.ObjectConst = {"field-name":[true,2]};
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("distinguishes dictionary index widening from property constraints", async () => {
    const value = { properties: { id: { type: "integer" } } };

    const result = await contracts({
      Same: {
        properties: { first: { ...value, readOnly: true } },
        additionalProperties: value,
      },
      Documented: {
        properties: {
          first: {
            properties: { id: { type: "integer", title: "Identifier" } },
          },
        },
        additionalProperties: value,
      },
      Different: {
        properties: { first: { const: { docs: "a" } } },
        additionalProperties: { const: { docs: "b" } },
      },
      Checked: {
        properties: { first: { type: "string", maxLength: 10 } },
        additionalProperties: { type: "string" },
      },
    });

    expect(result.diagnostics).toMatchObject([
      {
        code: "SCHEMA_APPROXIMATION",
        source: { pointer: "/components/schemas/Different" },
      },
      {
        code: "SCHEMA_APPROXIMATION",
        source: { pointer: "/components/schemas/Checked/properties/first" },
      },
    ]);
    expect(result.diagnostics[0]?.message).toContain("dictionary index");
    expect(result.diagnostics[1]?.message).toContain("maxLength");
  });

  it("keeps shared number decoding out of dictionary index comparisons", async () => {
    const value = {
      type: "object",
      properties: { name: { type: "string" } },
      additionalProperties: true,
    };

    const result = await contracts({
      Dictionary: {
        type: "object",
        properties: {
          first: {
            ...value,
            patternProperties: {
              "^id": { type: "integer", format: "int64" },
              id$: { type: "integer" },
            },
          },
        },
        additionalProperties: value,
      },
    });

    expect(result.diagnostics).toMatchObject([
      {
        code: "SCHEMA_APPROXIMATION",
        source: { pointer: "/components/schemas/Dictionary/properties/first" },
      },
    ]);
    expect(result.diagnostics[0]?.message).toContain("patternProperties");
    expect(contents(result).match(/name\?: string;/gu)).toHaveLength(2);
  });

  it("keeps an open dictionary index when a field narrows its methods", async () => {
    const value = {
      type: "object",
      properties: { name: { type: "string" } },
      additionalProperties: true,
    };

    const narrowed = {
      ...value,
      patternProperties: { "^to": { type: "string" } },
    };

    const result = await contracts({
      Open: {
        type: "object",
        properties: { first: narrowed },
        additionalProperties: value,
      },
      Constrained: {
        type: "object",
        properties: { first: value },
        additionalProperties: narrowed,
      },
    });

    const widened = result.diagnostics.filter(({ message }) =>
      message.includes("dictionary index")
    );

    expect(widened.map(({ source }) => source?.pointer)).toStrictEqual([
      "/components/schemas/Constrained",
    ]);

    const issues = await consumerDiagnostics(
      result,
      `
        const open: api.Open = { first: { toString: "ok" }, other: { toString: 1 } };
        const wrong: api.Open = { first: { /*TS2322*/toString/*end*/: 1 } };
        const reverse: api.Constrained = { first: { toString: 1 } };
      `
    );

    expect(issues).toStrictEqual([]);
  });

  it("keeps discriminator hints separate from the constraints on each branch", async () => {
    const result = await contracts({
      Cat: branch("meow"),
      Dog: branch("bark"),
      Pet: {
        oneOf: [ref("Cat"), ref("Dog")],
        discriminator: { propertyName: "kind" },
      },
      Mapped: {
        anyOf: [ref("Cat"), ref("Dog")],
        discriminator: {
          propertyName: "kind",
          mapping: { cat: ref("Cat").$ref, dog: ref("Dog").$ref },
        },
      },
      Optional: {
        oneOf: [
          { type: "object", properties: { kind: { enum: ["cat", null] } } },
          { type: "string" },
        ],
        discriminator: { propertyName: "kind" },
      },
    });

    const issues = await consumerDiagnostics(
      result,
      `
      const mismatched: api.Pet = {kind: "Dog", meow: 1};
      const named: api.Mapped = {kind: "dog", meow: 1};
      const optional: api.Optional[] = [{}, {kind: null}, "untagged"];
      function speak(pet: api.Pet) {
        // Both branches allow any string as the kind.
        if (pet.kind === "Dog") return pet./*TS2339*/bark/*end*/;
        if ("meow" in pet) return pet.meow;
      }
      // The underlying branches still require a sound.
      const /*TS2322*/missing/*end*/: api.Pet = {kind: "Cat"};
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("preserves optional discriminator tags through allOf and referenced properties", async () => {
    const result = await contracts({
      Pet: {
        discriminator: { propertyName: "kind" },
        oneOf: [
          {
            allOf: [{ type: "object", properties: { kind: { const: "cat" } } }],
          },
          ref("Dog"),
          {
            ...ref("Named"),
            allOf: [
              { type: "object", properties: { kind: { const: "bird" } } },
            ],
          },
        ],
      },
      Named: { type: "object", properties: { name: { type: "string" } } },
      Dog: { allOf: [ref("DogDetails")] },
      DogDetails: { type: "object", properties: { kind: ref("DogKind") } },
      DogKind: { type: "string", enum: ["dog"] },
    });

    const issues = await consumerDiagnostics(
      result,
      `
      type Kind = Assert<Equal<api.Pet["kind"], "cat" | "dog" | "bird" | undefined>>;
      const cat: api.Pet = {kind: "cat"};
      const dog: api.Pet = {kind: "dog"};
      const bird: api.Pet = {kind: "bird", name: "Ruby"};
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it.each([
    ["2.0", { type: "string", enum: ["dog"], "x-nullable": true }],
    ["3.0.3", { type: "string", enum: ["dog"], nullable: true }],
    ["3.1.1", { type: ["string", "null"], enum: [null, "dog"] }],
  ])(
    "keeps the non-null discriminator constraint on the derived type in %s",
    async (version, kind) => {
      const swagger = version === "2.0";
      const base = swagger ? "#/definitions" : "#/components/schemas";

      const schemas = {
        Kind: kind,
        Pet: {
          type: "object",
          required: ["kind"],
          properties: { kind: { type: "string" } },
          discriminator: swagger ? "kind" : { propertyName: "kind" },
        },
        Dog: {
          allOf: [
            { $ref: `${base}/Pet` },
            { type: "object", properties: { kind: { $ref: `${base}/Kind` } } },
          ],
        },
      };

      const source = swagger
        ? doc({ swagger: version, definitions: schemas })
        : doc({ openapi: version, components: { schemas } });

      const result = success(await Sta.generate({ source, client: false }));

      const issues = await consumerDiagnostics(
        result,
        `
        type Kind = Assert<Equal<api.Kind, "dog" | null>>;
        type Tag = Assert<Equal<api.Dog["kind"], "dog">>;
        const dog: api.Dog = {kind: "dog"};
        const cat: api.Pet = {kind: "cat"};
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it("resolves pet_kind on an inline request discriminator (#685)", async () => {
    const pet = {
      type: "object",
      properties: { name: { type: "string" }, breed: { type: "string" } },
    };

    const data = {
      type: "object",
      required: ["type", "payload"],
      discriminator: {
        propertyName: "type",
        mapping: { CAT: ref("cat").$ref, DOG: ref("dog").$ref },
      },
      properties: {
        type: ref("pet_kind"),
        payload: { type: "object", oneOf: [ref("cat"), ref("dog")] },
      },
    };

    const schema = { type: "object", required: ["data"], properties: { data } };

    const source = doc({
      openapi: "3.0.1",
      components: {
        schemas: {
          cat: pet,
          dog: pet,
          pet_kind: { type: "string", enum: ["CAT", "DOG"] },
        },
      },
      paths: {
        "/pet": {
          post: {
            requestBody: { content: { "application/json": { schema } } },
            responses: { "204": { description: "Created" } },
          },
        },
      },
    });

    const result = success(await Sta.generate({ source }));

    const issues = await consumerDiagnostics(
      result,
      `
      type Data = NonNullable<api.PostPetInput["body"]>["data"];
      type Kind = Assert<Equal<Data["type"], api.PetKind>>;
      const cat: Data = {type:api.PetKind.CAT, payload:{name:"Milo"}};
      const dog: Data = {type:api.PetKind.DOG, payload:{breed:"Collie"}};
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("maps recursive allOf branches without generic discriminator helpers (#677)", async () => {
    const result = await contracts({
      Pet: {
        type: "object",
        properties: { "@type": { type: "string" }, id: { type: "integer" } },
        required: ["@type", "id"],
        oneOf: [ref("Cat"), ref("Dog")],
        discriminator: {
          propertyName: "@type",
          mapping: {
            cat: "#/components/schemas/Cat",
            dog: "#/components/schemas/Dog",
          },
        },
      },
      Cat: {
        allOf: [
          ref("Pet"),
          {
            type: "object",
            properties: {
              "@type": { const: "cat" },
              meows: { type: "boolean" },
            },
          },
        ],
      },
      Dog: {
        allOf: [
          ref("Pet"),
          {
            type: "object",
            properties: {
              "@type": { const: "dog" },
              barks: { type: "boolean" },
            },
          },
        ],
      },
    });

    expect(contents(result)).not.toMatch(/type Pet\s*=[^;]*</u);

    const issues = await consumerDiagnostics(
      result,
      `
      type CatTag = Assert<Equal<api.Cat["@type"], "cat">>;
      type DogTag = Assert<Equal<api.Dog["@type"], "dog">>;
      const pet: api.Pet = {"@type":"cat", id:1, meows:true};
      function speaks(value: api.Pet) {return value["@type"] === "dog" ? value.barks : value.meows}
      // A cat must include the inherited id.
      const /*TS2322*/missing/*end*/: api.Pet = {"@type":"cat", meows:true};
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("aliases imported types by module and keeps first plugin proposals", async () => {
    const result = await contracts(
      {
        Identity: { type: "string", format: "identity" },
        Currency: { type: "string", format: "currency" },
        Entries: {
          type: "object",
          additionalProperties: { type: "string", format: "entry" },
        },
        Mode: { enum: ["a", "b"] },
      },
      {
        plugins: [
          {
            name: "first",
            mapScalar: ({ format }) =>
              format === undefined
                ? undefined
                : { name: "Identity", from: `@app/${format}` },
            proposeName: ({ role }) =>
              role === "enum-key" ? "Choice" : undefined,
          },
          {
            name: "second",
            mapScalar: () => "unknown",
            proposeName: ({ role }) =>
              role === "enum-key" ? "Ignored" : undefined,
          },
        ],
      }
    );

    const issues = await consumerDiagnostics(
      result,
      `
      type Currency = Assert<Equal<api.Currency, "currency">>;
      type Identity = Assert<Equal<api.Identity, "identity">>;
      type Entries = Assert<Equal<api.Entries[string], "entry">>;
      const mode: "b" = api.Mode.Choice1;
      // The second plugin cannot override an earlier proposal.
      const ignored = api.Mode./*TS2339*/Ignored/*end*/;
    `,
      `
      declare module "@app/currency" {export type Identity = "currency";}
      declare module "@app/entry" {export type Identity = "entry";}
      declare module "@app/identity" {export type Identity = "identity";}
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("comments, keys, and enum values cannot inject source text", async () => {
    const result = await contracts({
      Bad: {
        description: "*/ export type Injected = true; /*",
        properties: {
          'key" \n */': {
            type: "string",
            enum: ['quote"; globalThis.x = true; /*'],
          },
        },
      },
    });

    const issues = await consumerDiagnostics(
      result,
      `
      type Model = api.Bad;
      // A comment must never introduce a new export.
      type Unwanted = api./*TS2694*/Injected/*end*/;
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("rejects unguarded recursion in composition", async () => {
    const source = doc({
      openapi: "3.1.0",
      components: { schemas: { Loop: { allOf: [ref("Loop")] } } },
    });

    await expect(Sta.generate({ source })).resolves.toMatchObject({
      ok: false,
      diagnostics: [
        {
          code: "SCHEMA_ALIAS_CYCLE",
          source: { pointer: "/components/schemas/Loop" },
        },
      ],
    });
  });

  it("branches with inline enum tags remain assignable to the discriminator's named enum", async () => {
    const result = await contracts(
      {},
      {
        source: { kind: "file", path: "tests/spec/discriminator/schema.json" },
      }
    );

    const issues = await consumerDiagnostics(
      result,
      `
      const csv: api.BlockDTOWithEnum = {type:api.BlockDTOEnum.Csv, title:"table", text:"header"};
      const item: api.FileBlockWithEnumDTO = {type:api.BlockDTOEnum.File, title:"file", fileId:"id"};
      function inspect(value: api.BlockDTOWithEnum) {
        return value.type === api.BlockDTOEnum.Csv ? value.text : value.fileId;
      }
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("preserves usable named enum values when a reference excludes one member", async () => {
    const result = await contracts({
      State: { type: "string", enum: ["draft", "active", "closed"] },
      Visible: { ...ref("State"), not: { enum: ["draft"] } },
    });

    const issues = await consumerDiagnostics(
      result,
      `
      // Draft is excluded from the visible states.
      const /*TS2322*/draft/*end*/: api.Visible = api.State.Draft;
      const visible: api.Visible = api.State.Active;
      const closed: api.Visible = api.State.Closed;
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("reserves exact schema names before suffixing runtime and plugin collisions", async () => {
    const result = await contracts(
      {
        Client: { const: "runtime collision" },
        Client1: { const: "exact" },
        Alpha: { const: "proposed" },
        Omega: { const: "original" },
        Omega1: { const: "suffix" },
      },
      {
        plugins: [
          {
            name: "rename",
            proposeName: ({ suggested }) =>
              suggested === "Alpha" ? "Omega" : undefined,
          },
        ],
      }
    );

    const issues = await consumerDiagnostics(
      result,
      `
      type Original = Assert<Equal<api.Client1, "exact">>;
      type Renamed = Assert<Equal<api.Client2, "runtime collision">>;
      type Exact = Assert<Equal<api.Omega, "original">>;
      type Suffix = Assert<Equal<api.Omega1, "suffix">>;
      type Proposed = Assert<Equal<api.Omega2, "proposed">>;
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("supports finite negation through aliases, choices and intersections", async () => {
    const result = await contracts({
      Status: { type: "string", enum: ["up", "down"] },
      Choice: { anyOf: [{ const: "up" }, { const: "down" }] },
      Limited: { ...ref("Choice"), not: { const: "down" } },
      One: { allOf: [ref("Status"), { not: { enum: ["up"] } }] },
      Empty: { ...ref("Status"), not: ref("Status") },
    });

    const issues = await consumerDiagnostics(
      result,
      `
      type Limited = Assert<Equal<api.Limited, "up">>;
      type One = Assert<Equal<api.One, "down">>;
      type Empty = Assert<Equal<api.Empty, never>>;
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it("scalar plugins can split request types without leaving unused imports", async () => {
    const result = await contracts(
      {
        Token: { type: "string", format: "token" },
        Opaque: { anyOf: [true, { type: "string", format: "unused" }] },
        Payload: { properties: { token: ref("Token") } },
      },
      {
        plugins: [
          {
            name: "input-only",
            mapScalar: ({ direction, format }) =>
              direction === "input" && format !== undefined
                ? {
                    from: "package",
                    name: format === "token" ? "Token" : "Unused",
                  }
                : undefined,
          },
        ],
      }
    );

    const issues = await consumerDiagnostics(
      result,
      `
      type Output = Assert<Equal<api.Token, string>>;
      type Input = Assert<Equal<api.TokenInput, number>>;
      const payload: api.PayloadInput = {token:123};
    `,
      'declare module "package" { export type Token = number; }'
    );

    expect(issues).toStrictEqual([]);
  });
});
