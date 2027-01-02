import { describe, expect, it } from "vitest";

import type { Raw } from "../../../src/ir.ts";
import { consumerDiagnostics } from "../../consumer.ts";
import { schemaDocument, validators } from "../../schema.ts";
import {
  doc,
  fetchModes,
  generateForMode,
  pets,
  schemaVersions,
} from "../../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const select = (key: "then" | "else", arm: Raw) => ({ [key]: arm });
const text = { type: "string" };
const list = { type: "array", items: text };

const multi = {
  properties: { which: { const: "a" }, tags: list },
  required: ["which"],
};

const one = {
  properties: { which: { const: "b" }, tags: text },
  required: ["which"],
};

const arms = [multi, one];

const typed = (arm: Raw) => ({ type: "object", ...arm });
const explicit = arms.map(typed);

const many = { which: "a", tags: ["a"] };
const single = { which: "b", tags: "b" };
const invalid = { which: "b", tags: ["b"] };

describe("Disjunctions in typed containers", () => {
  it.each([...fetchModes, "standalone"] as const)(
    "excludes alternatives requiring keys forbidden by a closed object (%s)",
    async (mode) => {
      const code = { required: ["code"] };
      const secret = { required: ["secret"] };
      const branches = [code, secret];

      const fields = {
        additionalProperties: false,
        properties: { code: text, name: text },
      };

      const closed = { ...fields, type: "object" };
      const options = [code, { required: ["name"] }];
      const mixed = { type: ["object", "string"] };

      const schemas = {
        Campaign: { ...closed, oneOf: branches },
        Secret: secret,
        Either: { ...closed, anyOf: [code, { allOf: [ref("Secret")] }] },
        Hidden: {
          allOf: [
            { required: ["name"], items: text, minItems: 1 },
            ref("Secret"),
          ],
        },
        Composed: { ...closed, oneOf: [code, ref("Hidden")] },
        Name: { required: ["name"] },
        Nested: {
          ...closed,
          oneOf: [{ allOf: [code, ref("Name")] }, secret],
        },
        Separate: { ...closed, anyOf: [{ allOf: options }, secret] },
        Coexisting: {
          ...closed,
          oneOf: [
            { allOf: [ref("Name"), { properties: { code: text } }] },
            secret,
          ],
        },
        ObjectOnly: {
          ...closed,
          anyOf: [typed(code), { ...mixed, ...secret }],
        },
        Constrained: { ...fields, anyOf: [typed(code), ref("Hidden")] },
        WithText: {
          ...fields,
          anyOf: [
            typed(code),
            {
              allOf: [
                { ...mixed, ...secret },
                { ...mixed, required: ["name"] },
              ],
            },
          ],
        },
        Untyped: { ...fields, anyOf: branches },
        Mixed: { ...fields, type: ["object", "null"], anyOf: branches },
        Both: { ...closed, anyOf: options },
        Exclusive: { ...closed, oneOf: options },
        Layered: {
          ...closed,
          properties: { code: text },
          allOf: [closed],
          oneOf: options,
        },
        Impossible: {
          ...closed,
          anyOf: [{ required: ["other"] }, secret],
        },
        Pattern: {
          ...closed,
          patternProperties: { "^sec": text },
          oneOf: branches,
        },
      };

      const source = doc({
        openapi: "3.1.2",
        components: { schemas },
        paths: {
          "/campaigns": {
            post: {
              operationId: "create",
              requestBody: {
                required: true,
                content: { "application/json": { schema: ref("Campaign") } },
              },
              responses: { 204: { description: "Saved" } },
            },
          },
        },
      });

      const calls =
        mode === "standalone"
          ? ""
          : `
        const { create } = api.createClient().campaigns;
        declare const input: api.CreateInput;
        create(input);
        const submit: (value: api.CreateInput) => unknown = create;
        const forward = <T extends api.CreateInput>(value: T) => create(value);
        create({ body: valid });
        const extra = { body: { ...valid, secret: "bad" } };
        create(/*TS2345*/extra/*end*/);
      `;

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        interface Body { code: string }
        const body: Body = { code: "ok" };
        const valid: api.Campaign & api.Either & api.Layered = body;
        const composed: api.Composed = body;
        const items: api.Constrained = ["ok"], scalar: api.Constrained = 1;
        const value: api.WithText = "ok";
        const mixed: api.Mixed = body, nullable: api.Mixed = null;
        const primitive: api.Untyped = 1, list: api.Untyped = [];
        const other: api.Pattern = { secret: "ok" };
        interface Both extends Body { name: string }
        declare const both: Both;
        const nested: api.Nested & api.Separate & api.Coexisting = both;
        type WrongKind = Assert<Equal<Extract<[] | "a" | 1 | false, api.Nested | api.Coexisting | api.ObjectOnly>, never>>;
        type MissingName = Assert<Body extends api.Nested | api.Separate | api.Coexisting ? false : true>;
        const either: api.Both = both;
        type Overlap = Assert<Both extends api.Exclusive ? false : true>;
        type Empty = Assert<Equal<api.Impossible, never>>;
        type Invalid = { name: string; secret: string };
        type Hidden = Assert<Invalid extends api.Composed | api.Constrained | api.WithText ? false : true>;
        type BadArray = Assert<Equal<Extract<[] | [1], api.Constrained>, never>>;
        type BadScalar = Assert<1 extends api.WithText ? false : true>;
        type Missing = Assert<Invalid extends api.Campaign | api.Either | api.Mixed | api.Untyped | api.Layered ? false : true>;
        ${calls}
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it.each(fetchModes)(
    "keeps bounded array methods precise for implicit and repeated alternatives (%s)",
    async (mode) => {
      const integer = { type: "integer" };
      const bounded = { type: "array", not: { type: "array", maxItems: 1 } };
      const numbers = { type: "array", items: integer };
      const choice = { anyOf: [numbers, list] };
      const flags = { type: "array", items: { type: "boolean" } };
      const other = { anyOf: [numbers, flags] };
      const exact = { ...numbers, items: { ...integer, format: "int64" } };
      const broad = { ...numbers, items: { type: "number" } };

      const conditional = {
        ...numbers,
        if: { type: "array", prefixItems: [{ ...integer, format: "int64" }] },
        ...select("then", { ...numbers, prefixItems: [{}] }),
        else: { type: "array", items: { type: "number" } },
      };

      const source = schemaDocument("3.1.2", {
        Implicit: { ...bounded, anyOf: [{ items: integer }, { items: text }] },
        Repeated: { ...bounded, allOf: [choice, choice] },
        Guarded: { allOf: [conditional, conditional] },
        Open: { ...bounded, anyOf: [{ items: integer }, { items: true }] },
        Distinct: { ...bounded, allOf: [choice, other] },
        Left: choice,
        Right: other,
        Named: { ...bounded, allOf: [ref("Left"), ref("Right")] },
        Minimum: { type: "array", minItems: 2, allOf: [other, choice] },
        Precise: {
          type: "array",
          minItems: 2,
          allOf: [{ anyOf: [exact, flags] }, { anyOf: [broad, list] }],
        },
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        const a: api.Implicit = [1, 2], b: api.Implicit = ["a", "b"];
        const c: api.Repeated = [1, 2], d: api.Repeated = ["a", "b"];
        a.push(3);
        d.push("c");
        b.at(0) satisfies string | undefined;
        c.at(0) satisfies number | undefined;
        a.push(/*TS2345*/false/*end*/);
        b.push(/*TS2345*/true/*end*/);
        c.push(/*TS2345*/false/*end*/);
        d.push(/*TS2345*/true/*end*/);
        type Both = api.Implicit | api.Repeated;
        type Mixed = Assert<[1, "b"] extends Both ? false : true>;
        type Short = Assert<[1] extends Both ? false : true>;
        type Guarded = Assert<Equal<api.Guarded[number], number>>;
        const open: api.Open = [1, true], shared: api.Distinct = [1, 2];
        type Excluded = Assert<["a", "b"] extends api.Distinct ? false : true>;
        const named: api.Named = [1, 2], minimum: api.Minimum = [1, 2];
        shared.push(3);
        named.at(0) satisfies number | undefined;
        minimum[1] = 3;
        shared.push(/*TS2345*/"bad"/*end*/);
        shared.unshift(/*TS2345*/false/*end*/);
        named.splice(0, 1, /*TS2345*/"bad"/*end*/);
        /*TS2322*/named[1]/*end*/ = "bad";
        /*TS2322*/minimum[1]/*end*/ = false;
        type TooShort = Assert<[1] extends api.Named | api.Minimum ? false : true>;
        const precise: api.Precise = [1n, 9007199254740993n];
        precise[1] satisfies bigint;
        precise.push(3n);
        precise.push(/*TS2345*/"bad"/*end*/);
        precise.push(/*TS2345*/3/*end*/);
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it.each(fetchModes)(
    "keeps int64 through a chain of named array choices (%s)",
    async (mode) => {
      const numbers = { type: "array", items: { type: ["integer"] } };

      const schemas: Raw = {
        Layer0: { ...numbers, items: { ...numbers.items, format: "int64" } },
        Words: list,
      };

      for (let index = 1; index <= 32; index += 1) {
        schemas[`Layer${index}`] = {
          ...numbers,
          anyOf: [ref(`Layer${index - 1}`), ref("Words")],
        };
      }

      const issues = await consumerDiagnostics(
        await generateForMode(schemaDocument("3.1.2", schemas), mode),
        `
        const ids: api.Layer32 = [9007199254740993n];
        type Plain = Assert<[number] extends api.Layer32 ? false : true>;
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it.each(fetchModes)(
    "keeps recursive tuple choices and their integer precision (%s)",
    async (mode) => {
      const integer = { type: "integer" };
      const leaf = { type: "array", prefixItems: [text], items: integer };
      const exact = { ...leaf, items: { ...integer, format: "int64" } };

      const branch = {
        type: "array",
        prefixItems: [{ type: "boolean" }],
        items: ref("Tree"),
      };

      const source = schemaDocument("3.1.2", {
        Tree: {
          type: "array",
          minItems: 2,
          allOf: [{ anyOf: [exact, branch] }, { anyOf: [branch, leaf] }],
        },
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        const tree: api.Tree = [true, [false, ["x", 9007199254740993n]]];
        type Short = Assert<[true, ["x"]] extends api.Tree ? false : true>;
        type Invalid = Assert<[true, ["x", 1]] extends api.Tree ? false : true>;
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it.each(fetchModes)(
    "merges array constraints through named choices without widening methods (%s)",
    async (mode) => {
      const numbers = { type: "array", items: { type: "integer" } };
      const choice = { type: ["array", "string"] };
      const id = { ...numbers.items, format: "int64" };

      const bounded = {
        type: ["array", "object", "integer", "string", "null"],
        minItems: 2,
      };

      const rowOrId = { ...bounded, anyOf: [ref("Row"), id] };

      const source = schemaDocument("3.1.2", {
        NonEmpty: { allOf: [numbers, { minItems: 1 }] },
        Id: id,
        NumbersOrId: { anyOf: [ref("NonEmpty"), ref("Id")] },
        Named: { allOf: [bounded, ref("NumbersOrId")] },
        Excluded: {
          allOf: [
            { ...bounded, not: { type: "array", maxItems: 2 } },
            ref("NumbersOrId"),
          ],
        },
        Inline: { allOf: [{ anyOf: [numbers, id, ref("Row")] }, bounded] },
        Limited: { ...bounded, anyOf: [numbers, { ...id, enum: [1, 2] }] },
        RowOrId: rowOrId,
        RowOnly: { ...rowOrId, type: ["object"] },
        Dictionary: { ...rowOrId, additionalProperties: true },
        Code: { const: "ok" },
        Layer: {
          allOf: [{ anyOf: [ref("NonEmpty"), ref("Code")] }, { minItems: 2 }],
        },
        NumbersOrText: { ...numbers, ...choice },
        Nested: { ...choice, allOf: [ref("NumbersOrText")] },
        Items: { items: numbers.items },
        Implicit: { allOf: [ref("Items"), { minItems: 1 }] },
        Row: {
          type: "object",
          properties: { id: numbers.items },
          required: ["id"],
        },
        RowOrList: { anyOf: [ref("Row"), ref("NonEmpty")] },
        Combined: {
          type: ["object", "array"],
          allOf: [ref("RowOrList")],
          minItems: 2,
        },
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        const layer: api.Layer = [1, 2], nested: api.Nested = [1];
        layer.at(0) satisfies number | undefined;
        nested.at(0) satisfies number | undefined;
        layer.push(3);
        nested.push(2);
        layer.push(/*TS2345*/"bad"/*end*/);
        nested.push(/*TS2345*/"bad"/*end*/);
        type Short = Assert<[1] extends api.Layer ? false : true>;
        type Code = Assert<Equal<Extract<api.Layer, string>, api.Code>>;
        const text: api.Nested = "yes";
        const implicit: api.Implicit = [1];
        implicit.push(/*TS2345*/"bad"/*end*/);
        const others: api.Implicit[] = ["ok", false, null, {}];
        interface Row { id: number }
        declare const row: Row;
        const combined: api.Combined = row, list: api.Combined = [1, 2];
        list.push(/*TS2345*/"bad"/*end*/);
        const inline: api.Inline = [1, 2], named: api.Named = [1, 2];
        const valid: api.Inline[] = [row, 9007199254740993n];
        const noList: api.RowOrId[] = [row, 7n];
        const only: api.RowOnly = row;
        type NoId = Assert<bigint extends api.RowOnly ? false : true>;
        type NeedsId = Assert<{} extends api.RowOnly ? false : true>;
        type NoArray = Assert<[1, 2] extends api.RowOrId ? false : true>;
        type NoEmpty = Assert<{} extends api.RowOrId ? false : true>;
        type Index = Assert<Row extends api.Dictionary ? false : true>;
        type Ids = Assert<Equal<Extract<api.Limited, bigint>, 1n | 2n>>;
        declare const mixed: api.Inline | api.Limited;
        if (Array.isArray(mixed)) {
          mixed.at(0) satisfies number | undefined;
          mixed.splice(1, 0, 3);
          mixed.splice(1, 0, /*TS2345*/false/*end*/);
          /*TS2322*/mixed[0]/*end*/ = false;
        }
        named.at(0) satisfies number | undefined;
        named.push(3);
        inline.push(/*TS2345*/false/*end*/);
        named.push(/*TS2345*/false/*end*/);
        const longer: api.Excluded = [1, 2, 3];
        longer.at(0) satisfies number | undefined;
        longer.unshift(/*TS2345*/false/*end*/);
        type Pair = Assert<[1, 2] extends api.Excluded ? false : true>;
        type ShortList = Assert<[1] extends api.Named ? false : true>;
        type Plain = Assert<number extends api.Inline ? false : true>;
        type Missing = Assert<{} extends api.Combined ? false : true>;
        type One = Assert<[1] extends api.Combined ? false : true>;
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it.each(fetchModes)(
    "respects conditional array bounds without widening item methods (%s)",
    async (mode) => {
      const id = { type: "integer", format: "int64" };
      const type = ["array", "object", "integer"];
      const choice = { anyOf: [list, id] };
      const length = { minItems: 2 };
      const positive = { minimum: 1 };

      const guarded = {
        type,
        if: { type: "array" },
        ...select("then", length),
        else: positive,
      };

      const source = schemaDocument("3.1.2", {
        Choice: choice,
        Limit: length,
        Before: { allOf: [guarded, ref("Choice")] },
        After: {
          allOf: [
            choice,
            { type, if: id, ...select("then", positive), else: ref("Limit") },
          ],
        },
        Optional: {
          ...choice,
          ...guarded,
          if: { minItems: 1 },
        },
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        const before: api.Before = ["a", "b"], after: api.After = ["a", "b"];
        const ids: [api.Before, api.After] = [3n, 4n];
        before.at(0) satisfies string | undefined;
        after.push("c");
        before.push(/*TS2345*/false/*end*/);
        after.unshift(/*TS2345*/false/*end*/);
        type Short = Assert<["a"] extends api.Before | api.After | api.Optional ? false : true>;
        const empty: api.Optional = [];
        empty.push(/*TS2345*/false/*end*/);
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it.each(fetchModes)(
    "keeps array bounds separate from required field guards (%s)",
    async (mode) => {
      const integer = { type: "integer" };
      const required = { required: ["id"] };
      const scalar = { ...integer, format: "int64" };
      const choice = { anyOf: [list, ref("Row"), scalar] };
      const limit = { minItems: 2 };

      const guarded = {
        type: ["array", "object", "integer", "string", "null"],
        if: required,
        ...select("then", ref("Limit")),
        else: { maxItems: 0 },
      };

      const source = schemaDocument("3.1.2", {
        Limit: limit,
        Row: { type: "object", properties: { id: integer }, ...required },
        Choice: choice,
        Before: { allOf: [guarded, ref("Choice")] },
        After: { allOf: [choice, { ...guarded, ...select("then", limit) }] },
        Own: { ...choice, ...guarded },
        NoArrays: {
          type: ["object", "integer"],
          anyOf: [ref("Row"), scalar],
          if: { type: "object", ...required },
          ...select("then", required),
          else: { minimum: 0 },
        },
        Fields: {
          type: "object",
          properties: { id: integer, label: text, fallback: text },
          if: required,
          ...select("then", { required: ["label"] }),
          else: { required: ["fallback"] },
        },
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        interface Row { id: number }
        declare const row: Row;
        const rows: [api.Before, api.After, api.Own, api.NoArrays] = [row, row, row, row];
        const before: api.Before = ["a", "b"], after: api.After = ["a", "b"], own: api.Own = ["a", "b"];
        before.at(0) satisfies string | undefined;
        before.push(/*TS2345*/false/*end*/);
        after.fill(/*TS2345*/false/*end*/);
        /*TS2322*/own[0]/*end*/ = false;
        type Choice = api.Before | api.After | api.Own;
        type Short = Assert<["a"] extends Choice ? false : true>;
        type Missing = Assert<{} extends Choice | api.NoArrays ? false : true>;
        const ids: [api.Before, api.After, api.Own, api.NoArrays] = [1n, 2n, 3n, 4n];
        const fields: api.Fields[] = [{id: 1, label: "a"}, {fallback: "b"}];
        type MissingLabel = Assert<{id: 1} extends api.Fields ? false : true>;
        type MissingFallback = Assert<{} extends api.Fields ? false : true>;
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it.each(fetchModes)(
    "admits only eligible non-array types alongside a selected list (%s)",
    async (mode) => {
      const integer = { type: "integer" };
      const positive = { minimum: 1 };
      const words = { ...list, minItems: 2 };
      const guarded = { if: integer, ...select("then", positive), else: words };

      const source = schemaDocument("3.1.2", {
        Words: words,
        Flag: { type: "boolean" },
        Positive: positive,
        Check: ref("Positive"),
        Exact: { ...integer, ...positive, format: "int64" },
        NumberOrList: guarded,
        Named: { ...guarded, ...select("then", ref("Check")) },
        NamedExact: { ...guarded, ...select("then", ref("Exact")) },
        FlagOrList: { ...guarded, if: ref("Flag"), else: ref("Words") },
        RowOrList: {
          if: { not: { type: "object" } },
          ...select("then", list),
          else: positive,
        },
        Optional: { ...guarded, else: { items: text } },
        Precise: {
          ...guarded,
          type: ["integer", "array"],
          format: "int64",
        },
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        const numbers: api.NumberOrList[] = [1, ["a", "b"]];
        const flags: api.FlagOrList[] = [false, ["a", "b"]];
        const rows: api.RowOrList[] = [{id: 1}, ["a"]];
        const optional: api.Optional[] = [false, {}, 1, null, "a", ["a"]];
        const precise: api.Precise = 9007199254740993n;
        const named: api.Named = ["a", "b"], exact: api.NamedExact = 9007199254740993n;
        named.push(/*TS2345*/false/*end*/);
        type ShortAlias = Assert<["a"] extends api.Named ? false : true>;
        type ObjectAlias = Assert<{} extends api.Named ? false : true>;
        type NumberAlias = Assert<number extends api.NamedExact ? false : true>;
        type NoObject = Assert<{} extends api.NumberOrList | api.FlagOrList ? false : true>;
        type NoFlag = Assert<false extends api.NumberOrList | api.RowOrList ? false : true>;
        type NoNumber = Assert<number extends api.FlagOrList | api.RowOrList | api.Precise ? false : true>;
        type TooShort = Assert<["a"] extends api.NumberOrList | api.FlagOrList ? false : true>;
        declare const value: api.RowOrList;
        if (Array.isArray(value)) {
          value.at(0) satisfies string | undefined;
          value.push(/*TS2345*/false/*end*/);
        }
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it.each(fetchModes)(
    "keeps guaranteed array lengths through extra checks and aliases (%s)",
    async (mode) => {
      const limit = { minItems: 2 };
      const positive = { minimum: 1 };
      const choice = { anyOf: [list, { type: "integer", format: "int64" }] };

      const source = schemaDocument("3.1.2", {
        Limit: limit,
        Alias: ref("Limit"),
        Positive: positive,
        Extra: {
          ...choice,
          if: { type: "array" },
          ...select("then", { ...limit, uniqueItems: true }),
          else: positive,
        },
        Named: {
          ...choice,
          if: { minItems: 1 },
          ...select("then", ref("Alias")),
          else: ref("Positive"),
        },
        Typed: {
          if: { minItems: 2 },
          ...select("then", limit),
          else: list,
        },
        Words: { ...list, ...limit },
        WordList: {
          if: { type: "array" },
          ...select("then", ref("Words")),
          else: positive,
        },
        OtherList: {
          if: { type: "integer" },
          ...select("then", positive),
          else: { ...list, ...limit },
        },
        Unbounded: {
          if: { type: "array" },
          ...select("then", { items: text }),
          else: positive,
        },
        Impossible: {
          if: { type: "array" },
          ...select("then", { allOf: [{ items: text }, { type: "object" }] }),
          else: positive,
        },
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        const extra: api.Extra = ["a", "b"], named: api.Named = [];
        const ids: [api.Extra, api.Named] = [4n, 5n];
        type Short = Assert<["a"] extends api.Extra | api.Named ? false : true>;
        type Empty = Assert<[] extends api.Extra ? false : true>;
        const text: api.Typed = ["a"], long: api.Typed = [1, 2];
        type Item = Assert<[number] extends api.Typed ? false : true>;
        type WordLists = api.WordList | api.OtherList;
        type NamedItem = Assert<[1, 2] extends WordLists ? false : true>;
        const lists: WordLists[] = [["a", "b"], 4, "ok", null];
        declare const words: api.Unbounded;
        if (Array.isArray(words)) {
          words.at(0) satisfies string | undefined;
          words.push(/*TS2345*/false/*end*/);
        }
        const valid: api.Unbounded[] = [[], ["a"], 3, {}];
        type Impossible = Assert<["a"] extends api.Impossible ? false : true>;
        extra.push(/*TS2345*/false/*end*/);
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it.each(fetchModes)(
    "narrows array choices by required positions and compatible lengths (%s)",
    async (mode) => {
      const integer = { type: "integer" };
      const items = { items: integer };
      const anyOf = [items, { items: text }];

      const tuple = {
        type: ["array", "string"],
        minLength: 1,
        prefixItems: [true, integer],
        minItems: 2,
        maxItems: 3,
      };

      const source = schemaDocument("3.1.2", {
        NumberRef: integer,
        Numbers: { type: "array", ...items },
        Words: list,
        Second: { ...tuple, anyOf },
        Named: { ...tuple, oneOf: [ref("Words"), ref("Numbers"), text] },
        ItemRef: { ...tuple, prefixItems: [ref("NumberRef")], anyOf },
        Bound: { ...tuple, minItems: 1, allOf: [{ minItems: 2 }], anyOf },
        Length: {
          ...tuple,
          prefixItems: [true],
          anyOf: [items, { ...list, minItems: 4 }],
        },
        Tail: {
          type: "array",
          prefixItems: [true, true],
          items: integer,
          minItems: 1_000_000_000,
          anyOf,
        },
        Optional: { ...tuple, minItems: 1, anyOf },
        Mixed: {
          ...tuple,
          anyOf: [items, { prefixItems: [text, integer], items: text }],
        },
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        type Row = [number, number, number?] | string;
        type Second = Assert<Equal<api.Second, Row>>;
        type Named = Assert<Equal<api.Named, Row>>;
        type ItemRef = Assert<Equal<api.ItemRef, Row>>;
        type Bound = Assert<Equal<api.Bound, Row>>;
        type Length = Assert<Equal<api.Length, Row>>;
        const row: api.Second = [1, 2];
        row.push(3);
        row.push(/*TS2345*/"x"/*end*/);
        declare const tail: api.Tail;
        tail.at(2) satisfies number | undefined;
        tail.push(/*TS2345*/"x"/*end*/);
        const optional: api.Optional[] = [["a"], [1], [1, 2]];
        const mixed: api.Mixed[] = [["a", 2, "b"], [1, 2, 3]];
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it.each(fetchModes)(
    "keeps tuple reads and writes within a matching array choice (%s)",
    async (mode) => {
      const integer = { type: "integer" };
      const items = { items: integer };
      const anyOf = [items, { items: text }];

      const tuple = {
        type: ["array", "string"],
        minLength: 1,
        prefixItems: [integer],
        minItems: 1,
        maxItems: 2,
      };

      const source = schemaDocument("3.1.2", {
        Numbers: { type: "array", ...items },
        Words: list,
        Code: { const: "ok" },
        Inline: { ...tuple, anyOf },
        Named: {
          ...tuple,
          anyOf: [ref("Numbers"), ref("Words"), ref("Code")],
        },
        Exclusive: { ...tuple, oneOf: [ref("Words"), ref("Numbers")] },
        Either: { ...tuple, prefixItems: [true], anyOf },
        Open: { ...tuple, anyOf: [items, { items: true }] },
        Mixed: {
          ...tuple,
          anyOf: [items, { prefixItems: [integer], items: text }],
        },
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        declare const row: api.Inline | api.Named | api.Exclusive;
        if (typeof row !== "string") row.at(1) satisfies number | undefined;
        const inline: api.Inline = [2], named: api.Named = [2], one: api.Exclusive = [2];
        inline.push(3);
        named.push(3);
        one.push(3);
        inline.push(/*TS2345*/"x"/*end*/);
        named.push(/*TS2345*/"x"/*end*/);
        one.push(/*TS2345*/"x"/*end*/);
        const allowed: api.Named = "ok";
        type Code = Assert<Equal<Extract<api.Named, string>, api.Code>>;
        type NoScalar = Assert<Equal<Extract<api.Exclusive, string>, never>>;
        const either: api.Either[] = [[2, 3], ["a", "b"], "ok"];
        type NoMix = Assert<[number, string] extends api.Either ? false : true>;
        const open: api.Open = [2, true];
        const mixed: api.Mixed[] = [[2, 3], [2, "x"]];
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it.each(fetchModes)(
    "preserves container constraints beside checked scalars in %s clients",
    async (mode) => {
      const integer = { type: "integer" };
      const items = { items: integer };
      const strings = { ...list, minItems: 1, contains: { const: "yes" } };
      const choice = { type: ["array", "string"], minLength: 1 };
      const id = { required: ["id"], properties: { id: integer } };
      const row = { type: ["object", "number"], minimum: 0, allOf: [id] };
      const mixed = { type: ["object", "array", "string"], pattern: "^go" };
      const closed = { properties: { tag: text }, additionalProperties: false };

      const checked = {
        type: ["object", "string"],
        minLength: 1,
        allOf: [items],
      };

      const source = schemaDocument("3.1.2", {
        ListOrText: { ...checked, type: ["array", "string"] },
        CheckedChoice: { ...choice, anyOf: [items, strings] },
        Strings: strings,
        NamedChoice: { ...choice, oneOf: [items, ref("Strings")] },
        RowOrNumber: row,
        Dictionary: { ...row, additionalProperties: true },
        Identified: { ...mixed, allOf: [{ ...items, ...id }] },
        Tagged: {
          ...mixed,
          properties: { tag: text },
          required: ["tag"],
          allOf: [
            { ...items, properties: { length: integer }, required: ["length"] },
          ],
        },
        Mapped: { ...checked, properties: { map: true }, required: ["map"] },
        Closed: { ...checked, ...closed },
        ClosedInner: { ...mixed, allOf: [{ ...items, ...closed }] },
        OptionalMethod: {
          type: mixed.type,
          properties: { valueOf: text },
          additionalProperties: false,
          allOf: [items],
        },
        Row: { type: "object" },
        ListOrRow: {
          required: ["id"],
          if: { type: "array" },
          ...select("then", { type: "array" }),
          ...select("else", ref("Row")),
        },
      });

      const issues = await consumerDiagnostics(
        await generateForMode(source, mode),
        `
        const values: api.ListOrText[] = ["a", [1]];
        for (const value of values) {
          if (typeof value !== "string") {
            value.at(0) satisfies number | undefined;
            value.push(2);
            value.push(/*TS2345*/"x"/*end*/);
          }
        }
        declare const choice: api.CheckedChoice | api.NamedChoice;
        if (typeof choice !== "string") choice satisfies number[] | [string, ...string[]];
        const numbers: api.CheckedChoice = [1];
        numbers.push(2);
        numbers.push(/*TS2345*/"x"/*end*/);
        const strings: api.NamedChoice = ["yes"];
        strings.push(/*TS2345*/1/*end*/);
        declare const row: api.RowOrNumber;
        if (typeof row !== "number") row.id satisfies number;
        interface Entry { id: number; tag: string; length: number; map: boolean }
        declare const entry: Entry;
        const identified: api.Identified = entry;
        const numberOrRow: api.RowOrNumber = entry;
        const tagged: api.Tagged[] = [entry, [1], "go"];
        const mapped: api.Mapped = entry;
        type Alias = { id: number };
        declare const alias: Alias;
        const dictionary: api.Dictionary = alias;
        type HasIndex = Assert<Entry extends api.Dictionary ? false : true>;
        type NoBypass = Assert<string[] extends api.Tagged ? false : true>;
        type NoArray = Assert<string[] extends api.Mapped ? false : true>;
        type NoList = Assert<number[] extends api.Mapped ? false : true>;
        interface Other { unrelated: boolean }
        interface Tag { tag: string }
        declare const tag: Tag;
        const closed: api.ClosedInner[] = [tag, {}, [1], "go"];
        type NoExtra = Assert<Other extends api.Closed ? false : true>;
        type NoInnerExtra = Assert<Other extends api.ClosedInner ? false : true>;
        const accepted: api.OptionalMethod[] = [{}, { valueOf: "own" }, [1], "ok"];
        const /*TS2322*/numeric/*end*/: api.OptionalMethod = 1;
        const /*TS2322*/booleanValue/*end*/: api.OptionalMethod = true;
        const /*TS2322*/missing/*end*/: api.ListOrRow = {};
      `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it("keeps a shared child bound across a graph of named alternatives", async () => {
    const models: Raw = { Level0: text };

    for (let index = 1; index <= 24; index += 1) {
      const child = ref(`Level${index - 1}`);

      const branches = ["Left", "Right"].map((side) => {
        const name = `${side}${index}`;
        models[name] = {
          properties: { side: { const: side }, child },
          required: ["side", "child"],
        };

        return ref(name);
      });

      models[`Level${index}`] = { type: "object", oneOf: branches };
    }

    const source = schemaDocument("3.2.1", models);
    const output = await pets({ source, client: false });

    const issues = await consumerDiagnostics(
      output,
      `
      declare const parent: api.Level24;
      parent.child satisfies api.Level23;
      parent.side satisfies "Left" | "Right";
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it.each(["application/json", "multipart/mixed"])(
    "narrows %s request and response types like explicitly typed arms",
    async (mime) => {
      const content = (name: string) => ({
        [mime]: {
          schema: { type: "array", items: ref(name) },
          ...(mime === "multipart/mixed" && {
            itemEncoding: { contentType: "multipart/form-data" },
          }),
        },
      });

      const schemas = {
        Implicit: { type: "object", oneOf: arms },
        Explicit: { type: "object", oneOf: explicit },
      };

      const operations = Object.keys(schemas).map<[string, Raw]>((name) => {
        const media = content(name);

        return [
          `/${name}`,
          {
            post: {
              operationId: name.toLowerCase(),
              requestBody: { required: true, content: media },
              responses: { "200": { description: "Received", content: media } },
            },
          },
        ];
      });

      const source = doc({
        openapi: "3.2.1",
        components: { schemas },
        paths: Object.fromEntries(operations),
      });

      const issues = await consumerDiagnostics(
        await pets({ source }),
        Object.keys(schemas)
          .map(
            (name) => `
      const valid${name}: api.${name}Input = {
        body: [{ which: "a", tags: ["x"] }, { which: "b", tags: "y" }],
      };
      // The single tag is a string.
      const wrong${name}: api.${name}Input = { body: [/*TS2322*/{ which: "b", tags: ["x"] }/*end*/] };
      declare const result${name}: api.${name}Result;
      if (result${name}.body.kind === "decoded") {
        for (const item of result${name}.body.data) {
          if (item.which === "a") item.tags satisfies string[] | undefined;
          else item.tags satisfies string | undefined;
        }
      }
    `
          )
          .join("\n")
      );

      expect(issues).toStrictEqual([]);
    }
  );
});

const records = { type: "object", oneOf: arms };
const arrays = [{ items: text }, { items: { type: "integer" } }];

const schemas = {
  Records: records,
  OrNull: { type: ["object", "null"], anyOf: [...arms, { type: "null" }] },
  Directional: {
    type: "object",
    oneOf: arms.map(({ properties }) => ({
      properties: {
        ...properties,
        id: { ...text, readOnly: true },
        secret: { ...text, writeOnly: true },
      },
      required: ["which", "id", "secret"],
    })),
  },
  Left: {
    properties: { which: { const: "a" }, child: ref("Tree") },
    required: ["which"],
  },
  Tree: { type: "object", anyOf: [ref("Left"), ref("Explicit")] },
  Sized: {
    type: ["array", "object"],
    properties: { length: { type: "integer" } },
    required: ["length"],
    anyOf: arrays,
  },
  Lists: { type: "array", anyOf: arrays },
  Mixed: {
    type: ["object", "array", "null"],
    anyOf: arms.map((arm, index) => ({ ...arm, ...arrays[index] })),
  },
  Untyped: { anyOf: arms },
  Combined: { type: "object", allOf: [{ anyOf: arms }] },
  Implicit: multi,
  Explicit: typed(one),
  Named: { type: "object", oneOf: [ref("Implicit"), ref("Explicit")] },
  Checked: {
    type: "object",
    anyOf: arms.map((arm) => ({ ...arm, not: { const: false } })),
  },
};

describe.each(schemaVersions)("OpenAPI %s container projection", (openapi) => {
  it("preserves item constraints, scalar alternatives, checks and named branches", async () => {
    const source = schemaDocument(openapi, schemas);

    const issues = await consumerDiagnostics(
      await pets({ source }),
      `
      declare const record: api.Records;
      if (record.which === "b") record.tags satisfies string | undefined;
      declare const nullable: api.OrNull;
      if (nullable !== null && nullable.which === "a") nullable.tags satisfies string[] | undefined;
      declare const named: api.Named;
      if (named.which === "b") named.tags satisfies string | undefined;
      declare const combined: api.Combined, checked: api.Checked;
      if (combined.which === "a") combined.tags satisfies string[] | undefined;
      if (checked.which === "b") checked.tags satisfies string | undefined;
      declare const mixed: api.Mixed;
      if (mixed !== null && !Array.isArray(mixed) && mixed.which === "a") {
        mixed.tags satisfies string[] | undefined;
      }
      const accepted: api.Mixed[] = [null, [1], ["a"], { which: "b", tags: "b" }];
      // A single branch must accept the entire array.
      const /*TS2322*/invalid/*end*/: api.Mixed = [1, "a"];
      const list: api.Lists = [1, 2];
      // Unknown array items must not leak through a push overload.
      list.push(/*TS2345*/"a"/*end*/);
      // An object constraint applies to every branch.
      const /*TS2322*/wrong/*end*/: api.Records = 1;
      const raw: api.Untyped[] = [1, false, null, "a", [], { which: "a" }];
      const free: api.Implicit[] = [0, false, null, ""];
      declare const tree: api.Tree;
      if (tree.which === "a") tree.child satisfies api.Tree | undefined;
      // A numeric length cannot bypass the item constraints.
      const bypass: api.Sized = [1, /*TS2322*/"a"/*end*/];
      declare const input: api.DirectionalInput, output: api.Directional;
      input.secret satisfies string;
      output.id satisfies string;
      if (input.which === "a") input.tags satisfies string[] | undefined;
      if (output.which === "b") output.tags satisfies string | undefined;
      // Read-only IDs cannot replace the required input secret.
      const missing: api.DirectionalInput = { which: "a", /*TS2322*/id/*end*/: "id" };
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it.each([true, false])(
    "keeps recursive projections private and avoids component name collisions with client=%s",
    async (client) => {
      const source = schemaDocument(openapi, {
        ...schemas,
        LeftObject: text,
        ChildrenArray: text,
        Children: { items: ref("Nested") },
        Nested: { type: "array", oneOf: [ref("Children"), { items: text }] },
      });

      const output = await pets({ source, client });

      const issues = await consumerDiagnostics(
        output,
        `
      const object: api.LeftObject = "public";
      const array: api.ChildrenArray = "public";
      const tree: api.Tree = { which: "a", child: { which: "b" } };
      const list: api.Nested = [["x"]];
      // All items must match the same branch.
      const /*TS2322*/bad/*end*/: api.Nested = [["x"], "y"];
      // The object projection is private.
      type NotExported = api./*TS2694*/ImplicitObject/*end*/;
      // A private projection does not add a validator.
      type PrivateValidator = (typeof api)[/*TS2339*/"ImplicitObjectSchema"/*end*/];
    `
      );

      expect(issues).toStrictEqual([]);
    }
  );

  it("keeps request and response fields distinct through the same branches", async () => {
    const accepts = await validators(openapi, schemas);
    const input = { ...many, secret: "s" };
    const output = { ...single, id: "123" };
    expect(accepts("DirectionalInput", input)).toBeTruthy();
    expect(accepts("DirectionalInput", output)).toBeFalsy();
    expect(accepts("Directional", output)).toBeTruthy();
    expect(accepts("Directional", input)).toBeFalsy();
  });

  it("checks the actual JSON type at runtime before the branch assertions", async () => {
    const accepts = await validators(openapi, schemas);
    const values = [many, single, invalid, 1, null, [], [1], ["a"], [1, "a"]];

    const valid = (name: string) =>
      values.filter((value) => accepts(name, value));

    for (const name of ["Records", "Combined", "Checked", "Named"]) {
      expect(valid(name)).toStrictEqual([many, single]);
    }

    expect(valid("OrNull")).toStrictEqual([many, single, null]);
    expect(valid("Mixed")).toStrictEqual([many, single, null, [], [1], ["a"]]);
    expect(valid("Lists")).toStrictEqual([[], [1], ["a"]]);
    expect(valid("Untyped")).toStrictEqual(
      values.filter((value) => value !== invalid)
    );
  });
});
