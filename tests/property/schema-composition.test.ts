import { assert, describe, expect, it } from "vitest";

import type { Source } from "../../src/index.ts";
import type { JsonValue, Raw } from "../../src/ir.ts";
import {
  compileExample,
  consumerDiagnostics,
  writeClient,
} from "../consumer.ts";
import { importSchemas, schemaDocument, validators } from "../schema.ts";
import { doc, generateForMode, pets, schemaVersions } from "../support.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const required = { required: ["x"] };
const parent = { type: "object", ...required };

const fields = {
  properties: { x: { const: 1 }, id: { type: "integer", readOnly: true } },
};

const maybe = { type: ["object", "integer", "null", "array"], ...fields };

describe("Container constraints without an explicit type", () => {
  it.each(["2.0", "3.0.4"])(
    "applies %s container keywords only to values of the matching type",
    async (version) => {
      const models = {
        Named: { properties: { name: { type: "string" } } },
        List: { items: { type: "integer" } },
        Flags: { additionalProperties: { type: "boolean" } },
      };

      const source =
        version === "2.0"
          ? doc({ swagger: version, definitions: models, paths: {} })
          : schemaDocument(version, models);

      const directory = await writeClient(await pets({ source }));
      const generated = await importSchemas(directory);

      for (const [name, valid, invalid] of [
        ["Named", { name: "ok" }, { name: 1 }],
        ["List", [1], ["no"]],
        ["Flags", { enabled: true }, { enabled: "no" }],
      ] as const) {
        const schema = generated[`${name}Schema`];
        assert.isDefined(schema);

        for (const value of [null, "ok", 1, false, valid]) {
          expect(schema.safeParse(value).success).toBeTruthy();
        }

        expect(schema.safeParse(invalid).success).toBeFalsy();
      }

      await compileExample(
        directory,
        `
      const named: api.Named[] = ["ok", null, [], { name: "ok" }];
      const list: api.List[] = ["ok", null, {}, [1]];
      const flags: api.Flags[] = ["ok", null, [], { enabled: true }];
      type BadName = Assert<Equal<{ name: number } extends api.Named ? true : false, false>>;
      type BadItem = Assert<Equal<string[] extends api.List ? true : false, false>>;
      type BadFlag = Assert<Equal<{ enabled: string } extends api.Flags ? true : false, false>>;
    `
      );
    }
  );
});

const schemas = {
  Maybe: maybe,
  Fields: fields,
  AnyRow: { ...parent, anyOf: [fields] },
  OneRow: { ...parent, oneOf: [ref("Fields"), { type: "null" }] },
  Inline: { type: "object", allOf: [maybe, required] },
  Reversed: { type: "object", allOf: [required, ref("Maybe")] },
  Nested: {
    allOf: [{ allOf: [{ type: "object" }, ref("Maybe")] }, required],
  },
  Repeated: {
    type: "object",
    allOf: [
      { type: "object" },
      { properties: { x: { type: "integer" } } },
      { propertyNames: { maxLength: 2 } },
      ref("Maybe"),
      required,
    ],
  },
};

describe.each(schemaVersions)(
  "OpenAPI %s object constraints across schema branches",
  (openapi) => {
    it("preserves explicit object constraints on both projections without requiring an index signature", async () => {
      const source = schemaDocument(openapi, schemas);

      const issues = await consumerDiagnostics(
        await pets({ source }),
        `
        interface Data { x: 1 }
        declare const data: Data;
        const input: api.InlineInput = data;
        const output: api.Reversed = data;
        const nested: api.Nested = data;
        const repeated: api.RepeatedInput = data;
        type AnyRow = Assert<Equal<api.AnyRow["x"], 1>>;
        type OneRow = Assert<Equal<api.OneRowInput["x"], 1>>;
        const optional: api.Fields = {};
        // The containing object type rules out null.
        const /*TS2322*/wrong/*end*/: api.Inline = null;
        // An integer satisfies only the referenced branch.
        const /*TS2322*/number/*end*/: api.ReversedInput = 1;
        // The outer required list applies in the nested allOf.
        const /*TS2322*/missing/*end*/: api.Nested = {};
        const original: api.Maybe[] = [1, null, []];
      `
      );

      expect(issues).toStrictEqual([]);
    });

    it("retains the type even when all the properties belong to another branch", async () => {
      const accepts = await validators(openapi, schemas);

      const invalid = [null, 1, [], {}, { x: 2 }];

      for (const name of [
        "Inline",
        "Reversed",
        "Nested",
        "Repeated",
        "AnyRow",
        "OneRow",
      ]) {
        for (const projection of [name, `${name}Input`]) {
          expect(accepts(projection, { x: 1 })).toBeTruthy();

          expect(
            invalid.filter((value) => accepts(projection, value))
          ).toStrictEqual([]);
        }
      }

      expect(accepts("Maybe", null)).toBeTruthy();
      expect(accepts("Fields", {})).toBeTruthy();
    });
  }
);

type Samples = Record<
  string,
  {
    accept: JsonValue[];
    reject: JsonValue[];
    rejectAtRuntime?: JsonValue[];
  }
>;

async function checkModels(source: Source, samples: Samples, extra = "") {
  const directory = await writeClient(await generateForMode(source, "zod"));
  const generated = await importSchemas(directory);
  const consumer: string[] = [];

  for (const [name, { accept, reject, rejectAtRuntime = [] }] of Object.entries(
    samples
  )) {
    const schema = generated[`${name}Schema`];
    assert.isDefined(schema);
    const assignable = [...accept, ...rejectAtRuntime];
    const values = [...assignable, ...reject];

    const accepted = values.flatMap((value) => {
      const parsed = schema.safeParse(value);

      return parsed.success ? [parsed.data] : [];
    });

    expect({ name, accepted }).toStrictEqual({ name, accepted: accept });

    for (const [index, value] of values.entries()) {
      const literal = JSON.stringify(value);
      consumer.push(
        `type Case${consumer.length} = Assert<Equal<${literal} extends api.${name} ? true : false, ${index < assignable.length}>>;`
      );
    }
  }

  const example = [...consumer, extra].join("\n");
  await compileExample(directory, example);

  return await consumerDiagnostics(
    await generateForMode(source, "default"),
    example
  );
}

const kind = (name: string) => ({ type: "string", enum: [name] });
const select = (key: "then" | "else", value: JsonValue) => ({ [key]: value });

const directionalFields = (hidden: boolean) => ({
  id: { type: "integer", readOnly: hidden },
  secret: { type: "integer", writeOnly: hidden },
});

describe("Shared requirements in composed models", () => {
  it.each(["3.0.4", ...schemaVersions])(
    "keeps visible fields required in each %s alternative and direction",
    async (openapi) => {
      const identity = { type: "integer", readOnly: true };
      const password = { type: "string", writeOnly: true };
      const base = { type: "object", required: ["kind", "id", "secret"] };

      const arm = (name: string) => ({
        properties: { kind: kind(name), id: ref("Id"), secret: password },
      });

      const publicArm = {
        properties: { kind: kind("b"), id: { type: "integer" } },
      };

      const source = schemaDocument(openapi, {
        Id: identity,
        First: arm("a"),
        Same: { ...base, oneOf: [arm("a"), arm("b")] },
        Mixed: { allOf: [base, { anyOf: [ref("First"), publicArm] }] },
      });

      const input = { kind: "a", secret: "s" };
      const output = { kind: "a", id: 1 };
      const both = { ...input, ...output };
      const visible = { kind: "b", id: 1, secret: "s" };
      const missing = { kind: "a" };
      const reject = [missing, both, { id: 1, secret: "s" }];

      await expect(
        checkModels(source, {
          SameInput: { accept: [input], reject: [...reject, output, visible] },
          Same: { accept: [output], reject: [...reject, input, visible] },
          MixedInput: {
            accept: [input, visible],
            reject: [...reject, { kind: "b", secret: "s" }],
          },
          Mixed: {
            accept: [output, visible],
            reject: [...reject, { kind: "b", id: 1 }],
          },
        })
      ).resolves.toStrictEqual([]);
    }
  );

  it("enforces directional fields only when a condition or dependency applies", async () => {
    const base = { type: "object", required: ["kind", "id"] };
    const choice = { properties: { id: { type: "integer", readOnly: true } } };

    const tagged = {
      ...base,
      properties: { kind: { enum: ["a", "b", "c"] }, id: { type: "integer" } },
      if: { properties: { kind: { const: "a" } } },
    };

    const source = schemaDocument("3.1.2", {
      Tagged: { ...tagged, ...select("then", choice) },
      Reversed: {
        ...tagged,
        else: { properties: { id: { writeOnly: true } } },
      },
      Guard: {
        ...base,
        if: { properties: { kind: { const: "a" } } },
        ...select("then", choice),
      },
      NoThen: {
        ...base,
        if: {
          properties: {
            kind: { const: "a" },
            id: { type: "integer", format: "int64" },
          },
        },
        else: { properties: { id: { type: "integer", writeOnly: true } } },
      },
      Depends: { ...base, dependentSchemas: { kind: choice } },
      Split: {
        type: "object",
        required: ["kind"],
        allOf: [
          { dependentSchemas: { kind: { ...choice, required: ["id"] } } },
        ],
      },
      Optional: {
        type: "object",
        required: ["id"],
        dependentSchemas: { kind: choice },
      },
    });

    const input = { kind: "a" };
    const output = { ...input, id: 1 };

    await expect(
      checkModels(source, {
        TaggedInput: {
          accept: [input, { kind: "b", id: 1 }, { kind: "c", id: 1 }],
          reject: [output, { kind: "b" }, { kind: "c" }],
        },
        Reversed: {
          accept: [output, { kind: "b" }, { kind: "c" }],
          reject: [input, { kind: "b", id: 1 }, { kind: "c", id: 1 }],
        },
        GuardInput: {
          accept: [input, { kind: "b", id: 1 }],
          reject: [{}],
          rejectAtRuntime: [{ kind: "b" }, output],
        },
        NoThen: {
          accept: [output, { kind: "b" }],
          reject: [{}],
          rejectAtRuntime: [input],
        },
        DependsInput: { accept: [input], reject: [{}, output] },
        SplitInput: { accept: [input], reject: [{}, output] },
        Split: { accept: [output], reject: [input] },
        OptionalInput: {
          accept: [input, { id: 1 }],
          reject: [{}, output],
        },
        Optional: { accept: [output, { id: 1 }], reject: [input, {}] },
        Guard: { accept: [output], reject: [input] },
        Depends: { accept: [output], reject: [input] },
      })
    ).resolves.toStrictEqual([]);
  });

  it("keeps inherited requirements on the visible side of one-sided guards", async () => {
    const tags = ["a", "b", "c"];
    const layers = [ref("Keys"), ref("Fields"), ref("Row")];
    const guard = { properties: { kind: { const: "a" } } };
    const hidden = { properties: directionalFields(true) };

    const nested = {
      anyOf: tags.map((tag) => ({
        properties: { kind: { const: tag }, ...directionalFields(tag === "a") },
      })),
    };

    const source = schemaDocument("3.1.2", {
      Keys: { required: ["kind", "id", "secret"] },
      Fields: {
        properties: { kind: { enum: tags }, ...directionalFields(false) },
      },
      Row: { type: "object" },
      Positive: {
        allOf: [...layers, { if: guard, ...select("then", hidden) }],
      },
      Negative: { allOf: [{ if: guard, else: hidden }, ...layers] },
      Nested: { allOf: [...layers, { if: guard, ...select("then", nested) }] },
    });

    const a = { kind: "a", secret: 1 };
    const b = { kind: "b", secret: 1 };

    const input = {
      accept: [a, { ...b, id: 1 }],
      reject: [b, { ...a, id: 1 }],
    };

    const output = {
      accept: [
        { kind: "a", id: 1 },
        { ...b, id: 1 },
      ],
      reject: [
        { kind: "b", id: 1 },
        { ...a, id: 1 },
      ],
    };

    await expect(
      checkModels(source, {
        PositiveInput: input,
        Positive: output,
        NegativeInput: { accept: input.reject, reject: input.accept },
        Negative: { accept: output.reject, reject: output.accept },
        NestedInput: input,
        Nested: output,
      })
    ).resolves.toStrictEqual([]);
  });

  it("applies sibling visibility to requirements local to a selected branch", async () => {
    const keys = { required: ["id", "secret"] };

    const base = {
      type: "object",
      required: ["kind"],
      properties: {
        kind: { enum: ["a", "b", "c"] },
        id: { type: "integer" },
        secret: { type: "integer" },
      },
    };

    const hidden = {
      properties: { id: { readOnly: true }, secret: { writeOnly: true } },
    };

    const rule = {
      if: { properties: { kind: kind("a") } },
      ...select("then", hidden),
    };

    const arm = (tag: string) => ({ properties: { kind: kind(tag) } });

    const choice = {
      anyOf: [{ ...arm("a"), ...keys }, { ...arm("b"), ...keys }, arm("c")],
    };

    const source = schemaDocument("3.1.2", {
      Keys: keys,
      Selected: { ...base, allOf: [choice, rule] },
      Untyped: {
        properties: base.properties,
        required: base.required,
        allOf: [choice, rule],
      },
      Nullable: { ...base, type: ["object", "null"], allOf: [choice, rule] },
      Triggered: {
        ...base,
        allOf: [rule, { dependentSchemas: { kind: ref("Keys") } }],
      },
      Guarded: {
        ...base,
        allOf: [{ if: { required: ["kind"] }, ...select("then", keys) }, rule],
      },
      Optional: {
        ...base,
        allOf: [rule, { dependentSchemas: { flag: ref("Keys") } }],
      },
      Nested: {
        ...base,
        allOf: [
          {
            dependentSchemas: {
              flag: { if: arm("a"), ...select("then", keys) },
            },
          },
          rule,
        ],
      },
    });

    const a = { kind: "a" };
    const b = { kind: "b" };
    const c = { kind: "c" };
    const visible = { ...b, id: 1, secret: 1 };
    const full = { ...c, id: 1, secret: 1 };

    const reject = [
      a,
      { ...a, id: 1, secret: 1 },
      { ...b, id: 1 },
      { ...b, secret: 1 },
    ];

    const input = [{ ...a, secret: 1 }, visible, full];
    const output = [{ ...a, id: 1 }, visible, full];

    await expect(
      checkModels(source, {
        SelectedInput: { accept: [...input, c], reject },
        Selected: { accept: [...output, c], reject },
        UntypedInput: { accept: [...input, c, 1, [], null, "s"], reject },
        NullableInput: {
          accept: [...input, c, null],
          reject: [...reject, 1, []],
        },
        TriggeredInput: { accept: input, reject: [...reject, c] },
        Triggered: { accept: output, reject: [...reject, c] },
        GuardedInput: { accept: input, reject: [...reject, c] },
        Guarded: { accept: output, reject: [...reject, c] },
        OptionalInput: {
          accept: [
            a,
            b,
            { ...a, flag: true, secret: 1 },
            { ...visible, flag: true },
          ],
          reject: [
            { ...a, id: 1 },
            { ...a, flag: true },
            { ...b, flag: true },
          ],
        },
        NestedInput: {
          accept: [a, { ...a, flag: true, secret: 1 }, { ...b, flag: true }],
          reject: [
            { ...a, id: 1 },
            { ...a, flag: true },
          ],
        },
      })
    ).resolves.toStrictEqual([]);
  });

  it("lets two selected arms hide each other's required field", async () => {
    const hideId = {
      properties: { kind: kind("a"), id: { readOnly: true } },
      required: ["token"],
    };

    const hideToken = {
      properties: { token: { readOnly: true } },
      required: ["id"],
    };

    const source = schemaDocument("3.1.2", {
      Pair: {
        type: "object",
        required: ["kind"],
        allOf: [
          { anyOf: [hideId, { properties: { kind: kind("b") } }] },
          { if: { required: ["flag"] }, ...select("then", hideToken) },
        ],
      },
    });

    const a = { kind: "a" };
    const b = { kind: "b", flag: false };
    const both = { ...a, flag: false };
    const full = { ...both, id: 1, token: "x" };

    await expect(
      checkModels(source, {
        PairInput: {
          accept: [both, { ...a, token: "x" }, { ...b, id: 1 }],
          reject: [a, b, full],
        },
        Pair: { accept: [full], reject: [a, b, both] },
      })
    ).resolves.toStrictEqual([]);
  });

  it("can recheck a selected arm that hides a field conditionally", async () => {
    const other = { properties: { kind: kind("b") } };

    const branch = (name: string, key: string, flag: string) => ({
      anyOf: [
        {
          properties: { kind: kind("a") },
          required: [name],
          if: { required: [flag] },
          ...select("then", { properties: { [key]: { readOnly: true } } }),
        },
        other,
      ],
    });

    const source = schemaDocument("3.1.2", {
      Pair: {
        type: "object",
        required: ["kind"],
        allOf: [branch("id", "token", "x"), branch("token", "id", "y")],
      },
    });

    const a = { kind: "a" };
    const x = { ...a, x: false };
    const y = { ...a, y: false };
    const both = { ...x, ...y };

    await expect(
      checkModels(source, {
        PairInput: {
          accept: [
            { ...a, id: 1, token: 1 },
            { ...x, id: 1 },
            { ...y, token: 1 },
            both,
            { kind: "b" },
          ],
          reject: [a, x, y, { ...both, id: 1 }, { ...both, token: 1 }],
        },
      })
    ).resolves.toStrictEqual([]);
  });

  it("checks the visibility of fields required by a third selector", async () => {
    const guard = { required: ["flag"] };
    const first = { if: guard, ...select("then", { required: ["id"] }) };

    const middle = {
      properties: { id: { readOnly: true } },
      required: ["token"],
    };

    const last = { properties: { token: { readOnly: true } } };

    const source = schemaDocument("3.1.2", {
      Chain: {
        type: "object",
        allOf: [
          first,
          { if: guard, ...select("then", middle) },
          { if: guard, ...select("then", last) },
        ],
      },
      Independent: {
        type: "object",
        required: ["kind"],
        allOf: [
          first,
          {
            anyOf: [
              { properties: { kind: kind("a") }, allOf: [middle] },
              { properties: { kind: kind("b") } },
            ],
          },
          { dependentSchemas: { other: last } },
        ],
      },
    });

    const flag = { flag: true };
    const a = { ...flag, kind: "a" };
    const b = { ...flag, kind: "b" };
    const all = { ...a, other: false };

    await expect(
      checkModels(source, {
        ChainInput: {
          accept: [{}, flag, { id: 1, token: 1 }],
          reject: [
            { ...flag, id: 1 },
            { ...flag, token: 1 },
          ],
        },
        IndependentInput: {
          accept: [all, { ...a, token: 1 }, { ...b, id: 1 }],
          reject: [a, b, { ...all, id: 1 }, { ...all, token: 1 }],
        },
      })
    ).resolves.toStrictEqual([]);
  });

  it("keeps opposite guards separate when they reuse a requirement", async () => {
    const row = {
      type: "object",
      required: ["kind"],
      properties: { kind: { enum: ["a", "b"] }, id: { type: "integer" } },
      allOf: [ref("Triggered")],
      if: { properties: { kind: kind("a") } },
    };

    const hidden = { properties: { id: { readOnly: true } } };

    const source = schemaDocument("3.1.2", {
      Keys: { required: ["id"] },
      Repeated: { allOf: [ref("Keys"), ref("Keys")] },
      Triggered: { dependentSchemas: { kind: ref("Repeated") } },
      First: { ...row, ...select("then", hidden) },
      Second: { ...row, else: hidden },
    });

    const a = { kind: "a" };
    const b = { kind: "b" };
    const first = [a, { ...b, id: 1 }];
    const second = [b, { ...a, id: 1 }];

    await expect(
      checkModels(
        source,
        {
          FirstInput: { accept: first, reject: second },
          SecondInput: { accept: second, reject: first },
        },
        `
        interface Data { kind: "a" }
        declare const data: Data;
        const input: api.FirstInput = data;
        `
      )
    ).resolves.toStrictEqual([]);
  });

  it("projects repeated references inside nested choices in the enclosing object", async () => {
    const other = { properties: { kind: kind("b") } };

    const branch = (value: JsonValue) => ({
      anyOf: [{ properties: { kind: kind("a") }, allOf: [value] }, other],
    });

    const source = schemaDocument("3.1.2", {
      Keys: { required: ["id"] },
      Hide: { properties: { id: { readOnly: true } } },
      RepeatedKeys: { allOf: [ref("Keys"), ref("Keys")] },
      RepeatedHide: { allOf: [ref("Hide"), ref("Hide")] },
      Nested: {
        type: "object",
        required: ["kind"],
        properties: { kind: { enum: ["a", "b"] }, id: { type: "integer" } },
        allOf: [
          branch(branch(ref("RepeatedHide"))),
          branch(ref("RepeatedKeys")),
        ],
      },
    });

    const a = { kind: "a" };
    const b = { kind: "b" };

    await expect(
      checkModels(source, {
        NestedInput: {
          accept: [a, b, { ...b, id: 1 }],
          reject: [{ ...a, id: 1 }],
        },
        Nested: { accept: [{ ...a, id: 1 }, b], reject: [a] },
      })
    ).resolves.toStrictEqual([]);
  });

  it("does not multiply activation checks down a chain of selectors", async () => {
    const guard = { required: ["flag"] };

    const allOf = Array.from({ length: 8 }, (_, index) => ({
      if: guard,
      ...select("then", {
        ...(index > 0 && { required: [`id${index}`] }),
        properties: { [`id${index + 1}`]: { readOnly: true } },
      }),
    }));

    const source = schemaDocument("3.1.2", {
      Chain: { type: "object", allOf },
    });

    await expect(
      checkModels(source, {
        ChainInput: {
          accept: [{ flag: false }, { id2: 1 }],
          reject: [{ flag: true, id2: 1 }],
        },
      })
    ).resolves.toStrictEqual([]);
  });

  it("bounds independent visibility choices within each active guard", async () => {
    const names = Array.from({ length: 7 }, (_, index) => index);

    const key = (prefix: string, i: number) =>
      `${prefix}${(i + names.length) % names.length}`;

    const source = schemaDocument("3.1.2", {
      Wide: {
        type: "object",
        allOf: names.map((i) => ({
          if: { required: [`flag${i}`] },
          ...select("then", {
            properties: {
              [key("a", i)]: { readOnly: true },
              [key("b", i)]: { readOnly: true },
            },
            required: [key("a", i - 1), key("b", i + 1)],
          }),
        })),
      },
    });

    const partial = { flag0: false, a6: 1, b1: 1 };
    const all = Object.fromEntries(names.map((i) => [`flag${i}`, true]));

    await expect(
      checkModels(source, {
        WideInput: {
          accept: [all, partial],
          reject: [false],
          rejectAtRuntime: [{ flag0: false }, { ...partial, b0: 1 }],
        },
      })
    ).resolves.toStrictEqual([]);
  });

  it.each(["3.0.4", "3.1.2"])(
    "keeps each %s payment field required under disjoint tags",
    async (openapi) => {
      const kinds = ["card", "bank", "cash", "check", "wire", "voucher"];
      const guarded = openapi === "3.1.2";

      const base = {
        type: "object",
        required: ["kind"],
        properties: { kind: { type: "string", enum: kinds } },
      };

      const others = (name: string) => kinds.filter((key) => key !== name);

      const method = (name: string) => ({
        required: [name],
        properties: Object.fromEntries(
          others(name).map((key) => [key, { type: "integer", readOnly: true }])
        ),
      });

      const tag = (name: string) => (guarded ? { const: name } : kind(name));

      const choice = (name: string) => [
        {
          required: [name],
          properties: { kind: tag(name), ...method(name).properties },
        },
        { properties: { kind: { type: "string", enum: others(name) } } },
      ];

      const source = schemaDocument(openapi, {
        Inclusive: {
          ...base,
          allOf: kinds.map((name) => ({ anyOf: choice(name) })),
        },
        Exclusive: {
          ...base,
          allOf: kinds.map((name) => ({ oneOf: choice(name) })),
        },
        ...(guarded && {
          Payment: {
            ...base,
            allOf: kinds.map((name) => ({
              if: { properties: { kind: tag(name) } },
              ...select("then", method(name)),
            })),
          },
        }),
      });

      const samples = {
        accept: kinds.map((name) => ({ kind: name, [name]: 1 })),
        reject: [
          { kind: "other" },
          { kind: "card", card: 1, bank: 1 },
          ...kinds.map((name) => ({ kind: name })),
        ],
      };

      await expect(
        checkModels(source, {
          InclusiveInput: samples,
          ExclusiveInput: samples,
          ...(guarded && { PaymentInput: samples }),
        })
      ).resolves.toStrictEqual([]);
    }
  );

  it.each(["anyOf", "oneOf", "if"])(
    "keeps referenced requirements in the enclosing object under disjoint %s tags",
    async (keyword) => {
      const kinds = ["card", "bank", "cash", "check", "wire", "voucher"];

      const allOf = kinds.map((name) => {
        const others = kinds.filter((key) => key !== name);
        const tag = { kind: { const: name } };
        const hidden = others.map((key) => [key, { readOnly: true }] as const);

        const arm = {
          allOf: [ref(name)],
          properties: { ...tag, ...Object.fromEntries(hidden) },
        };

        return keyword === "if"
          ? { if: { properties: tag }, ...select("then", arm) }
          : { [keyword]: [arm, { properties: { kind: { enum: others } } }] };
      });

      const source = schemaDocument("3.1.2", {
        ...Object.fromEntries(
          kinds.map((name) => [name, { required: [name] }])
        ),
        Payment: {
          type: "object",
          required: ["kind"],
          properties: { kind: { enum: kinds }, card: { writeOnly: true } },
          allOf,
        },
      });

      await expect(
        checkModels(
          source,
          {
            PaymentInput: {
              accept: [{ kind: "card", card: 1 }],
              reject: [{ kind: "card" }, { kind: "bank", bank: 1, card: 1 }],
            },
          },
          `
          interface Card { kind: "card"; card: 1 }
          declare const card: Card;
          const request: api.PaymentInput = card;
          `
        )
      ).resolves.toStrictEqual([]);
    }
  );

  it("preserves coexisting guards if a tag overlaps or can be absent", async () => {
    const needs = { required: ["id"] };
    const hides = { properties: { id: { readOnly: true } } };

    const first = {
      if: { properties: { kind: kind("a") } },
      ...select("then", needs),
    };

    const second = {
      if: { properties: { kind: kind("b") } },
      ...select("then", hides),
    };

    const base = { type: "object", properties: { kind: { enum: ["a", "b"] } } };
    const tagged = { ...base, required: ["kind"] };

    const source = schemaDocument("3.1.2", {
      First: first,
      Second: second,
      Optional: { ...base, allOf: [ref("First"), ref("Second")] },
      Hidden: {
        ...tagged,
        allOf: [ref("First"), ref("Second")],
        dependentSchemas: {
          flag: { properties: { kind: { readOnly: true } } },
        },
      },
      Negative: {
        ...tagged,
        allOf: [ref("First"), { if: second.if, else: hides }],
      },
      Overlap: {
        ...tagged,
        allOf: [
          ref("First"),
          {
            if: { properties: { kind: { enum: ["a", "b"] } } },
            ...select("then", hides),
          },
        ],
      },
    });

    const a = { kind: "a" };
    const overlap = { accept: [a], reject: [{ ...a, id: 1 }] };

    await expect(
      checkModels(source, {
        OptionalInput: { accept: [{}, { ...a, id: 1 }], reject: [null] },
        HiddenInput: { accept: [{ flag: false }], reject: [{}] },
        NegativeInput: overlap,
        OverlapInput: overlap,
      })
    ).resolves.toStrictEqual([]);
  });

  it("checks many independent and repeated triggers without expanding every combination", async () => {
    const names = Array.from({ length: 17 }, (_, index) => `id${index}`);

    const source = schemaDocument("3.1.2", {
      Repeated: {
        type: "object",
        allOf: names.map((name) => ({
          if: { required: ["flag"] },
          ...select("then", { required: [name] }),
        })),
      },
      Wide: {
        type: "object",
        properties: Object.fromEntries(
          names.map((name) => [name, { type: "integer" }])
        ),
        dependentSchemas: Object.fromEntries(
          names.map((name) => [`flag_${name}`, { required: [name] }])
        ),
        allOf: names.map((name) => ({
          if: { required: [`flag_${name}`] },
          ...select("then", { properties: { [name]: { readOnly: true } } }),
        })),
      },
    });

    const supplied = { flag_id0: true, id0: 1 };
    const omitted = { flag_id0: true };

    await expect(
      checkModels(source, {
        Repeated: {
          accept: [{}],
          reject: [1],
          rejectAtRuntime: [{ flag: false }],
        },
        WideInput: {
          accept: [{}, omitted],
          reject: [{ id0: "x" }],
          rejectAtRuntime: [supplied],
        },
        Wide: {
          accept: [{}, supplied],
          reject: [{ id0: "x" }],
          rejectAtRuntime: [omitted],
        },
      })
    ).resolves.toStrictEqual([]);
  });

  it("selects directional branches by the presence of a single key", async () => {
    const flag = { type: "boolean" };

    const base = {
      type: "object",
      properties: { flag },
      required: ["id"],
      if: { required: ["flag"] },
    };

    const hidden = { properties: { id: { readOnly: true } } };
    const guarded = { ...base, ...select("then", hidden) };

    const source = schemaDocument("3.1.2", {
      Guarded: guarded,
      Reversed: {
        ...base,
        else: { properties: { id: { writeOnly: true } } },
      },
      Nested: {
        ...base,
        required: ["id", "kind"],
        ...select("then", {
          anyOf: [
            { properties: { ...hidden.properties, kind: kind("a") } },
            { properties: { kind: kind("b") } },
          ],
        }),
      },
      Forbidden: { ...guarded, properties: { flag: false } },
      Mixed: { ...guarded, type: ["object", "string", "null"] },
      Untyped: {
        allOf: [
          { properties: { flag }, required: ["id"] },
          { if: base.if, else: { properties: { id: { writeOnly: true } } } },
        ],
      },
    });

    const absent = { id: 1 };
    const present = { flag: false };
    const both = { ...present, ...absent };

    await expect(
      checkModels(source, {
        GuardedInput: { accept: [absent, present], reject: [{}, both] },
        Reversed: { accept: [{}, both], reject: [absent, present] },
        NestedInput: {
          accept: [
            { ...present, kind: "a" },
            { ...absent, kind: "a" },
            { ...both, kind: "b" },
          ],
          reject: [
            { ...both, kind: "a" },
            { kind: "a" },
            { ...present, kind: "b" },
          ],
        },
        ForbiddenInput: { accept: [absent], reject: [{}, present, both] },
        MixedInput: {
          accept: [absent, present, "ok", null],
          reject: [1, {}, both],
        },
        Untyped: {
          accept: [{}, both, 1, [], null],
          reject: [absent, present],
        },
      })
    ).resolves.toStrictEqual([]);
  });

  it("requires a field unless a matching choice hides it", async () => {
    const base = { type: "object", required: ["kind", "id"] };

    const arm = (tag: string, readOnly = false) => ({
      properties: { kind: kind(tag), id: { type: "integer", readOnly } },
    });

    const first = { anyOf: [arm("a", true), arm("b"), arm("c")] };
    const second = { oneOf: [arm("a"), arm("b", true), arm("c")] };

    const optional = (name: string, choice: typeof first | typeof second) => ({
      anyOf: [
        { ...choice, required: [name] },
        { properties: { [name]: false } },
      ],
    });

    const guard = {
      if: { properties: { kind: kind("b") } },
      ...select("then", arm("b", true)),
    };

    const source = schemaDocument("3.1.2", {
      Pair: { ...base, allOf: [first, second] },
      Reverse: { ...base, allOf: [second, first] },
      Guarded: { ...base, allOf: [first, guard] },
      ReversedGuard: { ...base, allOf: [guard, first] },
      OpenGuard: {
        ...base,
        ...guard,
        properties: { kind: { type: "string" } },
      },
      Triggered: { ...base, dependentSchemas: { kind: first } },
      Optional: {
        ...base,
        allOf: [first, { dependentSchemas: { flag: second } }],
      },
      Combined: { ...base, dependentSchemas: { left: first, right: second } },
      Nested: {
        ...base,
        allOf: [optional("left", first), optional("right", second)],
      },
    });

    const a = { kind: "a" };
    const b = { kind: "b" };
    const c = { kind: "c" };
    const visible = { ...c, id: 1 };

    const hidden = [
      { ...a, id: 1 },
      { ...b, id: 1 },
    ];

    const pair = { accept: [a, b, visible], reject: [c, ...hidden] };
    const flags = { left: true, right: true };

    await expect(
      checkModels(source, {
        PairInput: pair,
        ReverseInput: pair,
        GuardedInput: pair,
        ReversedGuardInput: pair,
        OpenGuardInput: {
          accept: [b, visible, { kind: "other", id: 1 }],
          reject: [{}, a],
          rejectAtRuntime: [{ ...b, id: 1 }],
        },
        Pair: { accept: [...hidden, visible], reject: [a, b, c] },
        TriggeredInput: {
          accept: [a, { ...b, id: 1 }],
          reject: [b, { ...a, id: 1 }],
        },
        OptionalInput: {
          accept: [a, { ...b, flag: true }, { ...b, id: 1 }],
          reject: [b, { ...c, flag: true }, { ...b, flag: true, id: 1 }],
        },
        NestedInput: {
          accept: [visible, { ...a, ...flags }, { ...b, ...flags }],
          reject: [a, b, { ...c, ...flags }, { ...a, ...flags, id: 1 }],
        },
        CombinedInput: {
          accept: [
            { ...a, left: true },
            { ...b, right: true },
            { ...a, ...flags },
            { ...b, ...flags },
            { ...visible, ...flags },
            ...hidden,
          ],
          reject: [
            a,
            { ...a, right: true },
            { ...b, left: true },
            { ...c, ...flags },
            { ...a, ...flags, id: 1 },
            { ...b, ...flags, id: 1 },
          ],
        },
      })
    ).resolves.toStrictEqual([]);
  });

  it("keeps nested visibility checks in the same choice group", async () => {
    const names = Array.from({ length: 10 }, (_, index) => `id${index}`);

    const fieldsByTag = (hiddenTag: string) => ({
      anyOf: ["a", "b", "c"].map((tag) => ({
        properties: {
          kind: { const: tag },
          ...Object.fromEntries(
            names.map((name) => [name, { readOnly: tag === hiddenTag }])
          ),
        },
      })),
    });

    const source = schemaDocument("3.1.2", {
      Batch: {
        type: "object",
        required: ["kind", ...names],
        allOf: [fieldsByTag("a"), fieldsByTag("b")],
      },
      Rows: {
        type: "object",
        required: ["kind", "id"],
        anyOf: Array.from({ length: 8 }, (_, index) => ({
          properties: { kind: { const: index } },
          dependentSchemas: {
            flag: { properties: { id: { writeOnly: true } } },
          },
        })),
      },
    });

    await expect(
      checkModels(source, {
        BatchInput: {
          accept: [
            { kind: "a" },
            { kind: "b" },
            {
              kind: "c",
              ...Object.fromEntries(names.map((name) => [name, 1])),
            },
          ],
          reject: [
            { kind: "a", id0: 1 },
            { kind: "c", id9: 1 },
          ],
        },
        Rows: {
          accept: [
            { kind: 0, flag: true },
            { kind: 7, id: 1 },
          ],
          reject: [{ kind: 7 }, { kind: 0, flag: true, id: 1 }],
        },
      })
    ).resolves.toStrictEqual([]);
  });

  it("shares nested visibility checks across repeated references", async () => {
    const leaf = {
      type: "object",
      anyOf: [
        { properties: { kind: kind("a"), id: { readOnly: true } } },
        { properties: { kind: kind("b"), id: { type: "integer" } } },
      ],
    };

    const layers: Raw = { Leaf: leaf };
    let branch = ref("Leaf");

    for (let index = 0; index < 5; index += 1) {
      const name = `Layer${index}`;
      layers[name] = {
        anyOf: [branch, { allOf: [branch, { type: "object" }] }],
      };
      branch = ref(name);
    }

    const base = {
      type: "object",
      required: ["kind", "id"],
      properties: { kind: { enum: ["a", "b"] } },
    };

    const source = schemaDocument("3.1.2", {
      ...layers,
      Root: { ...base, allOf: [branch] },
      Exclusive: { ...base, oneOf: [ref("Leaf"), ref("Leaf")] },
    });

    const hidden = { kind: "a" };
    const visible = { kind: "b", id: 1 };
    const supplied = { ...hidden, id: 1 };
    const missing = { kind: "b" };

    await expect(
      checkModels(source, {
        RootInput: {
          accept: [hidden, visible],
          reject: [supplied, missing],
        },
        Root: { accept: [supplied, visible], reject: [hidden, missing] },
        ExclusiveInput: {
          accept: [],
          reject: [supplied, missing],
          rejectAtRuntime: [hidden, visible],
        },
      })
    ).resolves.toStrictEqual([]);
  });

  it("keeps the parent direction when distributing integer representations", async () => {
    const alternatives = [
      {
        type: "object",
        properties: { id: { type: "integer", readOnly: true } },
      },
      { type: "integer", format: "int64" },
    ];

    const source = schemaDocument("3.1.2", {
      Dependency: {
        type: ["object", "integer"],
        format: "int64",
        required: ["id"],
        dependentSchemas: {
          kind: { properties: { id: { type: "integer", readOnly: true } } },
        },
      },
      Guard: {
        type: ["object", "integer"],
        required: ["id"],
        if: { required: ["flag"] },
        ...select("then", {
          format: "int64",
          properties: { id: { readOnly: true } },
        }),
      },
      Choice: {
        type: ["object", "integer"],
        required: ["id"],
        oneOf: alternatives,
      },
      GuardedChoice: {
        type: ["object", "integer", "null"],
        required: ["id"],
        if: { required: ["flag"] },
        ...select("then", { anyOf: alternatives }),
      },
    });

    const directory = await writeClient(await pets({ source }));

    const {
      ChoiceInputSchema,
      DependencyInputSchema,
      GuardInputSchema,
      GuardedChoiceInputSchema,
    } = await importSchemas(directory);

    assert.isDefined(ChoiceInputSchema);
    assert.isDefined(DependencyInputSchema);
    assert.isDefined(GuardInputSchema);
    assert.isDefined(GuardedChoiceInputSchema);

    for (const schema of [
      ChoiceInputSchema,
      DependencyInputSchema,
      GuardInputSchema,
      GuardedChoiceInputSchema,
    ]) {
      expect(schema.parse(1)).toBe(1n);
    }

    expect(GuardedChoiceInputSchema.safeParse(null).success).toBeFalsy();
    expect(ChoiceInputSchema.safeParse({}).success).toBeTruthy();

    await compileExample(
      directory,
      `
      const dependency: api.DependencyInput[] = [{kind: "a"}, {id: 1}, 1n];
      const guarded: api.GuardInput[] = [{flag: false}, {id: 1}, 1n];
      type MissingId = Assert<Equal<{} extends api.GuardInput ? true : false, false>>;
      type PlainNumber = Assert<Equal<number extends api.GuardInput ? true : false, false>>;
      const choices: api.GuardedChoiceInput[] = [{flag: false}, {id: 1}, 1n];
      type NoNull = Assert<Equal<null extends api.GuardedChoiceInput ? true : false, false>>;
      type NoNumber = Assert<Equal<number extends api.GuardedChoiceInput ? true : false, false>>;
      const inputs: api.ChoiceInput[] = [{}, 1n];
      const outputs: api.Choice[] = [{id: 1}, 1n];
      type NoId = Assert<Equal<{id: 1} extends api.ChoiceInput ? true : false, false>>;
      type RequiredId = Assert<Equal<{} extends api.Choice ? true : false, false>>;
    `
    );
  });

  it("preserves scalars alongside object and array assertions", async () => {
    const object = { type: "object" };
    const array = { type: "array" };
    const text = { type: "string" };

    const source = schemaDocument("3.1.2", {
      Maybe: {
        type: ["object", "null"],
        allOf: [
          { oneOf: [object, { type: "null" }] },
          { properties: { name: text } },
        ],
      },
      Listed: {
        enum: ["x", {}],
        anyOf: [object, text],
        additionalProperties: false,
      },
      Flag: {
        type: ["array", "boolean"],
        allOf: [{ if: array, ...select("then", true) }, { items: text }],
      },
    });

    await expect(
      checkModels(source, {
        Maybe: { accept: [null, { name: "a" }], reject: [true, { name: 1 }] },
        Listed: { accept: ["x", {}], reject: ["y", { extra: 1 }] },
        Flag: { accept: [false, ["a"]], reject: [null, [1]] },
      })
    ).resolves.toStrictEqual([]);
  });

  it("preserves Swagger nullability at the reference or enclosing allOf only", async () => {
    const target = { $ref: "#/definitions/Bare" };
    const nullable = { ...target, "x-nullable": true };

    const source = doc({
      swagger: "2.0",
      definitions: {
        Bare: { type: "object" },
        Maybe: { allOf: [nullable, required] },
        Strict: { allOf: [nullable, required, target] },
        Items: {
          allOf: [{ "x-nullable": true, allOf: [{ type: "array" }] }],
          items: { type: "string" },
        },
      },
    });

    await expect(
      checkModels(source, {
        Bare: { accept: [{}], reject: [null] },
        Maybe: { accept: [null, { x: 1 }], reject: [{}, false] },
        Strict: { accept: [{ x: 1 }], reject: [{}, null] },
        Items: { accept: [null, ["a"]], reject: [true, [1]] },
      })
    ).resolves.toStrictEqual([]);
  });
});
