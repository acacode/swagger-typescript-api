import type { MultipartPart } from "@remix-run/multipart-parser";
import { assert, describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { schemaVersions } from "../support.ts";
import { call, formCall } from "./client.ts";
import {
  validationIssues,
  invalidType,
  objectUnion,
  oneOfOverlap,
} from "./issues.ts";
import { checkAllTransitions, traceKey } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { modelTransport, parts, transport } from "./transport.ts";

const integer = { type: "integer" };
const array = { type: "array", items: integer };

const record = {
  type: "object",
  properties: { id: integer },
  required: ["id"],
};

const flag = { type: "boolean" };
const form = { type: "object", properties: { flag } };
const media = "multipart/form-data";
const json = "application/json";
const octets = "application/octet-stream";
const invalidBody = "Invalid request body";
const noRepresentation = "No multipart representation for x";
const bytes = new Uint8Array([255, 0, 1]);
const file = new File([bytes], "x.bin", { type: octets });

const values = {
  Pair: [1, 2],
  Record: { id: 3 },
  File: file,
  Text: "hi",
  Nil: null,
};

const fallbacks = {
  Omitted: {},
  ObjectValue: { unevaluatedProperties: record },
  Raw: { unevaluatedProperties: {} },
};

function operation(schema: Raw, encoding: Raw = {}) {
  const content = { [media]: { schema, encoding } };

  return { requestBody: { required: true, content } };
}

const listInput = (x?: number[]) => ({ body: { x } });

const branch = (key: "then" | "else", layer: Raw) => ({ [key]: layer });

function alternatives(layer: Raw) {
  const present = { required: ["flag"] };
  const enabled = { ...present, properties: { flag: { const: true } } };
  const disabled = { ...present, properties: { flag: { const: false } } };
  const options = [{ allOf: [enabled, layer] }, disabled];
  const chosen = branch("then", layer);

  return [
    { guard: "Flag", rule: { if: enabled, ...chosen } },
    { guard: "Flag", rule: { anyOf: options } },
    { guard: "Flag", rule: { oneOf: options } },
    { guard: "Presence", rule: { dependentSchemas: { flag: layer } } },
    { guard: "Presence", rule: { if: present, ...chosen } },
  ];
}

function cases() {
  const layers = [
    { properties: { x: array } },
    { patternProperties: { "^x$": array } },
  ];

  return layers.flatMap((layer) =>
    alternatives(layer).flatMap(({ guard, rule }) =>
      Object.entries(fallbacks).map(([fallback, extra]) => ({
        guard,
        fallback,
        choice: "anyOf" in rule || "oneOf" in rule,
        ...operation({ ...form, ...rule, ...extra }),
      }))
    )
  );
}

function* submissions(guard: string) {
  for (const active of [false, true]) {
    for (const [value, x] of Object.entries(values)) {
      const body = active
        ? { flag: true, x }
        : { x, ...(guard === "Flag" && { flag: false }) };

      yield { active, value, body };
    }
  }
}

function inspect(active: boolean, choice: boolean, fallback: string) {
  if (!active) {
    const type = fallback === "ObjectValue" ? "object" : "Blob";

    return fallback === "Omitted"
      ? undefined
      : validationIssues(invalidType(type, "x"));
  }

  const selected = objectUnion(invalidType("array", "x"));

  if (!choice) {
    return validationIssues(selected);
  }

  const disabled = objectUnion({
    code: "invalid_value",
    values: [false],
    path: ["flag"],
  });

  return validationIssues({
    code: "invalid_union",
    path: [],
    errors: [[selected], [disabled]],
  });
}

const key = (
  name: string,
  value: string | Uint8Array,
  type?: string,
  filename?: string
) =>
  JSON.stringify([
    name,
    type,
    filename,
    ...(value instanceof Uint8Array ? value : new TextEncoder().encode(value)),
  ]);

const payloads = new Map([
  [key("flag", "true"), "Enabled"],
  [key("flag", "false"), "Disabled"],
  [key("x", "1"), "First"],
  [key("x", "2"), "Second"],
  [key("x", '{"id":3}', json), "Json"],
  [key("x", bytes, octets, "x.bin"), "Bytes"],
  [key("x", "hi"), "Plain"],
  [key("x", '"hi"', json), "Quoted"],
]);

function observe({ name, bytes: data, headers, filename }: MultipartPart) {
  assert.isDefined(name);
  const result = key(name, data, headers["content-type"], filename);
  const payload = payloads.get(result);
  assert.isDefined(payload, result);

  return payload;
}

const initial = { input: "None", auth: false, sent: false, parts: [] };

describe.each(schemaVersions)("Multipart defaults in %s", (openapi) => {
  it(
    "observes evaluated properties, fallbacks and the order of repeated parts",
    { timeout: 60_000 },
    async () => {
      const operations = cases();
      expect(operations).toHaveLength(30);
      const covered = new Set<string>();
      const { send, check } = await modelTransport(openapi, operations);
      const calls = [];

      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      for (const [index, op] of operations.entries()) {
        const { guard, fallback, choice } = op;
        const method = `wire.op${index}`;
        calls.push(
          call(method, '{body:{flag: "yes", x:[1, 2]}}', [2322, "flag"])
        );

        for (const { active, value, body } of submissions(guard)) {
          const input = { guard, active, fallback, value };

          const reason =
            !active && fallback === "Omitted" ? noRepresentation : invalidBody;

          const { hooks, request } = await send(
            index,
            { body },
            reason,
            inspect(active, choice, fallback)
          );

          covered.add(traceKey([op.requestBody, active, value]));
          const fields = request ? await parts(request) : [];

          // A conditional fallback may admit a different x for the same key.
          // Every accepted branch must remain expressible by a caller.
          if (request) {
            calls.push(formCall(index, body));
          }

          const state = {
            input: { Some: input },
            auth: hooks === "authorize,fetch",
            sent: request !== undefined,
            parts: fields.map(observe),
          };

          trace.push(
            { action: "run", args: [input], state },
            { action: "reset", args: [], state: initial }
          );
        }
      }

      // Several declarations share one model transition.
      expect(covered.size).toBe(300);
      await expect(checkAllTransitions("branches", trace)).resolves.toBe(120);
      await check(calls.join("\n"));
    }
  );

  it("keeps explicit encodings and applies overrides only to evaluated values", async () => {
    const enabled = { properties: { flag: { const: true } } };
    const object = { type: "object", properties: { x: record } };
    const guarded = { ...form, if: enabled, ...branch("then", object) };

    const conditional = {
      ...form,
      if: enabled,
      ...branch("then", { ...form, additionalProperties: record }),
    };

    const send = await transport(openapi, [
      operation(guarded),
      operation(guarded, { x: { contentType: json } }),
      operation({ if: true, ...branch("then", object) }),
      operation(conditional),
    ]);

    const off = { flag: false, x: "hi" };
    const on = { flag: true, x: { id: 3 } };

    const calls = [
      [0, off, ["Disabled", "Plain"]],
      [0, on, ["Enabled", "Json"]],
      [1, off, ["Disabled", "Quoted"]],
      [2, { x: { id: 3 } }, ["Json"]],
      [3, on, ["Enabled", "Json"]],
    ] satisfies [number, object, string[]][];

    for (const [index, body, expected] of calls) {
      const { request } = await send(index, { body });
      assert.isDefined(request);
      const fields = await parts(request);
      expect(fields.map(observe)).toStrictEqual(expected);
    }

    const inactive = { flag: false, x: { id: 3 } };

    await expect(
      send(0, { body: inactive }, noRepresentation)
    ).resolves.toStrictEqual({ hooks: "" });

    for (const [x, issue] of [
      ["hi", invalidType("object", "x")],
      [{ id: 3, toJSON: () => ({}) }, invalidType("number", "x", "id")],
    ] as const) {
      await expect(
        send(
          0,
          { body: { flag: true, x } },
          invalidBody,
          validationIssues(issue)
        )
      ).resolves.toStrictEqual({ hooks: "" });
    }
  });

  it("distinguishes successful declarations from unrestricted evaluated keys", async () => {
    const enabled = { properties: { flag: { const: true } } };
    const selected = branch("then", { properties: { x: record } });

    const policies = [
      { additionalProperties: true },
      { unevaluatedProperties: true },
      { patternProperties: { "^x$": true } },
    ];

    const send = await transport(
      openapi,
      policies.map((policy) =>
        operation({ ...form, ...policy, if: enabled, ...selected })
      )
    );

    for (const index of policies.keys()) {
      for (const active of [false, true]) {
        const body = { flag: active, x: active ? { id: 3 } : "hi" };
        const { request } = await send(index, { body });
        assert.isDefined(request);
        const fields = await parts(request);
        expect(fields.map(observe)).toStrictEqual(
          active ? ["Enabled", "Json"] : ["Disabled", "Plain"]
        );
      }

      const body = { flag: false, x: { id: 3 } };
      await expect(
        send(index, { body }, noRepresentation)
      ).resolves.toStrictEqual({ hooks: "" });
    }
  });

  it("applies a typed fallback only to the keys it validated", async () => {
    const schemas: Raw[] = [
      { patternProperties: { "^x$": true } },
      { additionalProperties: true },
      { unevaluatedProperties: true },
    ].map((layer) => ({
      if: { properties: { flag: { const: true } } },
      ...branch("then", layer),
    }));

    schemas.push({
      if: { properties: { flag: { const: true }, x: { type: "string" } } },
    });

    const send = await transport(
      openapi,
      schemas.map((rule) =>
        operation({ ...form, ...rule, unevaluatedProperties: record })
      )
    );

    for (const index of schemas.keys()) {
      const active = { flag: true, x: "hi" };
      const inactive = { flag: false, x: { id: 3 } };

      for (const body of [active, inactive]) {
        const { request } = await send(index, { body });
        assert.isDefined(request);
        const fields = await parts(request);
        expect(fields.map(observe)).toStrictEqual(
          body.flag ? ["Enabled", "Plain"] : ["Disabled", "Json"]
        );
      }
    }
  });

  it("uses the selected cardinality even with an explicit JSON media type", async () => {
    const contentType = "application/vnd.parts+json";

    const conditional = {
      ...form,
      if: { required: ["flag"] },
      ...branch("then", { properties: { x: record } }),
      else: { properties: { x: array } },
    };

    const encoding = { x: { contentType } };

    const send = await transport(openapi, [
      operation(conditional, encoding),
      operation({ ...conditional, required: ["x"] }, encoding),
    ]);

    for (const index of [0, 1]) {
      const { request } = await send(index, listInput([1, 2]));
      assert.isDefined(request);
      const fields = await parts(request);
      expect(
        fields.map(({ name, headers, bytes: data }) => [
          name,
          headers["content-type"],
          ...data,
        ])
      ).toStrictEqual([
        ["x", contentType, 49],
        ["x", contentType, 50],
      ]);
      await expect(
        send(
          index,
          listInput([]),
          "Expected at least one multipart value for x"
        )
      ).resolves.toStrictEqual({ hooks: "" });
    }

    const { request } = await send(0, listInput());
    assert.isDefined(request);
    await expect(parts(request)).resolves.toStrictEqual([]);
    await expect(
      send(
        1,
        listInput(),
        invalidBody,
        validationIssues(invalidType("nonoptional", "x"))
      )
    ).resolves.toStrictEqual({ hooks: "" });
  });

  it("applies named and pattern limits to the type declared by the enclosing form", async () => {
    const text = { type: "string" };
    const second = { properties: { x: { ...text, minLength: 1 } } };
    const limit = { maxLength: 2 };

    const declared = [
      { properties: { x: text } },
      { patternProperties: { "^x$": text } },
    ];

    const operations = declared.flatMap((outer) =>
      [
        { properties: { x: limit } },
        { patternProperties: { "^x$": limit } },
      ].map((first) =>
        operation({
          type: "object",
          required: ["x"],
          allOf: [outer],
          oneOf: [first, second],
        })
      )
    );

    const send = await transport(openapi, operations);

    for (const index of operations.keys()) {
      await expect(
        send(
          index,
          { body: { x: "a" } },
          invalidBody,
          validationIssues(oneOfOverlap)
        )
      ).resolves.toStrictEqual({ hooks: "" });

      for (const x of ["", "abc"]) {
        const { request } = await send(index, { body: { x } });
        assert.isDefined(request);
        const fields = await parts(request);
        expect(
          fields.map(({ name, text: value }) => [name, value])
        ).toStrictEqual([["x", x]]);
      }
    }
  });

  it("retains a typed field inside a conditional when a nested branch adds a limit", async () => {
    const limited = { properties: { x: { maxItems: 2 } } };

    const selected = {
      allOf: [{ properties: { x: array } }],
      dependentSchemas: { flag: limited },
    };

    const schema = {
      ...form,
      if: { required: ["flag"] },
      ...branch("then", selected),
    };

    const send = await transport(openapi, [operation(schema)]);
    const body = { flag: true, x: [1, 2] };
    const { request } = await send(0, { body });
    assert.isDefined(request);
    const fields = await parts(request);
    expect(fields.map(observe)).toStrictEqual(["Enabled", "First", "Second"]);

    await expect(
      send(
        0,
        { body: { flag: true, x: [1, 2, 3] } },
        invalidBody,
        validationIssues(objectUnion({ code: "custom", path: ["x"] }))
      )
    ).resolves.toStrictEqual({ hooks: "" });
  });

  it("applies a shared limit independently to files and repeated fields", async () => {
    const limit = { properties: { x: { maxLength: 3, maxItems: 2 } } };
    const ref = { $ref: "#Limits" };

    const standalone = {
      type: "object",
      allOf: [{ ...limit, $anchor: "Limits" }],
    };

    const conditional = [limit, ref, { allOf: [ref] }].map((rule) => {
      const constrained = (x: Raw) => ({
        properties: { x },
        dependentSchemas: { flag: rule },
      });

      return operation({
        ...form,
        required: ["flag", "x"],
        if: { properties: { flag: { const: true } } },
        ...branch("then", constrained(array)),
        else: constrained({}),
      });
    });

    const typed = operation({
      type: "object",
      properties: { flag, x: array },
      allOf: [ref],
    });

    const raw = operation(standalone);
    const operations = [raw, ...conditional, typed];
    const send = await transport(openapi, operations);
    const size = { code: "custom" as const, path: ["x"] };
    const blob = invalidType("Blob", "x");

    for (const op of [raw, ...conditional]) {
      const index = operations.indexOf(op);
      const guarded = op !== raw;

      const upload = (x: Blob | string) =>
        guarded ? { flag: false, x } : { x };

      const { request } = await send(index, { body: upload(file) });
      assert.isDefined(request);
      const fields = await parts(request);
      expect(fields.map(observe)).toStrictEqual(
        guarded ? ["Disabled", "Bytes"] : ["Bytes"]
      );

      // The conditional checks both the field and its dependent schema.
      const wrongType = guarded
        ? validationIssues(objectUnion(blob), objectUnion(blob))
        : validationIssues(blob);

      for (const [x, check] of [
        [
          new Blob(["long"]),
          validationIssues(guarded ? objectUnion(size) : size),
        ],
        ["hi", wrongType],
      ] as const) {
        await expect(
          send(index, { body: upload(x) }, invalidBody, check)
        ).resolves.toStrictEqual({ hooks: "" });
      }
    }

    for (const op of [...conditional, typed]) {
      const index = operations.indexOf(op);
      const body = { flag: true, x: [1, 2] };
      const { request } = await send(index, { body });
      assert.isDefined(request);
      const fields = await parts(request);
      expect(fields.map(observe)).toStrictEqual(["Enabled", "First", "Second"]);
      const check = validationIssues(op === typed ? size : objectUnion(size));
      await expect(
        send(index, { body: { flag: true, x: [1, 2, 3] } }, invalidBody, check)
      ).resolves.toStrictEqual({ hooks: "" });
    }
  });

  it.each(["alone", "first", "last"] as const)(
    "keeps an independent file alternative when the operation is %s",
    async (order) => {
      const base = { type: "object", required: ["x"] };
      const text = { properties: { x: { type: "string" } } };
      const ref = { $ref: "#Limits" };
      const limit = { $anchor: "Limits", properties: { x: { maxLength: 2 } } };
      const joined = operation({ ...base, ...text, allOf: [ref] });

      const choice = operation({
        ...base,
        $defs: { limit },
        anyOf: [ref, text],
      });

      const operations = {
        alone: [choice],
        first: [choice, joined],
        last: [joined, choice],
      }[order];

      const send = await transport(openapi, operations);

      const size = { code: "custom" as const, path: ["x"] };
      const type = invalidType("string", "x");

      const neither = validationIssues({
        code: "invalid_union",
        path: [],
        errors: [[objectUnion(size)], [objectUnion(type)]],
      });

      for (const [index, op] of operations.entries()) {
        const { request } = await send(index, { body: { x: "hi" } });
        assert.isDefined(request);
        const fields = await parts(request);
        expect(fields.map(observe)).toStrictEqual(["Plain"]);
        const check = op === joined ? validationIssues(size, type) : neither;

        await expect(
          send(index, { body: { x: file } }, invalidBody, check)
        ).resolves.toStrictEqual({ hooks: "" });

        for (const [x, issue] of [
          ["long", size],
          [new Blob(["hi"]), type],
        ] as const) {
          const result = await send(
            index,
            { body: { x } },
            op === joined ? invalidBody : undefined,
            validationIssues(issue)
          );

          const entries = result.request ? await parts(result.request) : [];

          const field =
            x instanceof Blob ? ["hi", "blob"] : ["long", undefined];

          expect(result.hooks).toBe(op === joined ? "" : "authorize,fetch");
          expect(
            entries.map(({ text: value, filename }) => [value, filename])
          ).toStrictEqual(op === joined ? [] : [field]);
        }
      }
    }
  );

  it.each(["anyOf", "oneOf"])(
    "isolates the %s file choice from its typed sibling",
    async (keyword) => {
      const text = { properties: { x: { type: "string" } } };
      const limit = { $anchor: "Bound", properties: { x: { maxLength: 3 } } };
      const ref = { $ref: "#Bound" };
      const wrapper = { $anchor: "Indirect", allOf: [ref] };
      const joined = { ...text, allOf: [ref] };

      const operations = [ref, { $ref: "#Indirect" }].flatMap((alias) =>
        [true, false].map((first) => {
          const choice = { [keyword]: first ? [alias, text] : [text, alias] };

          return operation({
            ...form,
            required: ["flag", "x"],
            if: { properties: { flag: { const: true } } },
            ...branch("then", first ? choice : joined),
            else: first ? joined : choice,
          });
        })
      );

      const definitions = operation({ ...form, $defs: { limit, wrapper } });
      const send = await transport(openapi, [...operations, definitions]);

      for (const index of operations.keys()) {
        for (const active of [true, false]) {
          const enabled = index % 2 === 0 ? active : !active;

          const submit = async (x: string | Blob) =>
            await send(
              index,
              { body: { flag: enabled, x } },
              invalidBody,
              validationIssues(objectUnion(invalidType("string", "x")))
            );

          const { request } = await submit("hi");
          assert.isDefined(request);
          const fields = await parts(request);
          const marker = enabled ? "Enabled" : "Disabled";
          expect(fields.map(observe)).toStrictEqual([marker, "Plain"]);

          const upload = await submit(file);
          expect(upload.hooks).toBe(active ? "authorize,fetch" : "");
          const result = upload.request ? await parts(upload.request) : [];
          expect(result.map(observe)).toStrictEqual(
            active ? [marker, "Bytes"] : []
          );
        }
      }
    }
  );

  it("inherits each containing field type through a reused conditional", async () => {
    const limit = { properties: { x: { maxLength: 3, maxItems: 2 } } };

    const guarded = {
      $anchor: "Guarded",
      if: { required: ["flag"] },
      ...branch("then", limit),
    };

    const constrained = (x: Raw) => ({
      allOf: [{ $ref: `#${guarded.$anchor}` }],
      properties: { x },
    });

    const operations = [{}, { type: "string" }, array].map((value) =>
      operation({
        ...form,
        required: ["flag", "x"],
        if: { properties: { flag: { const: true } } },
        ...branch("then", constrained(value)),
        else: constrained({ type: "string" }),
      })
    );

    const source = operation({ ...form, $defs: { guarded } });
    const send = await transport(openapi, [...operations, source]);

    const samples = [
      [file, ["Bytes"]],
      ["hi", ["Plain"]],
      [
        [1, 2],
        ["First", "Second"],
      ],
    ] satisfies [Blob | string | number[], string[]][];

    for (const [index, [value, expected]] of samples.entries()) {
      for (const active of [false, true]) {
        const body = { flag: active, x: active ? value : "hi" };
        const { request } = await send(index, { body });
        assert.isDefined(request);
        const fields = await parts(request);
        expect(fields.map(observe)).toStrictEqual(
          active ? ["Enabled", ...expected] : ["Disabled", "Plain"]
        );
      }
    }
  });

  it("preserves which field inherits each type under a shared Boolean schema", async () => {
    const both = { properties: { x: true, y: true } };
    const guard = { $anchor: "Both", dependentSchemas: { flag: both } };
    const text = { type: "string" };
    const first = { properties: { x: text, y: integer }, allOf: [guard] };

    const second = {
      properties: { x: integer, y: text },
      allOf: [{ $ref: "#Both" }],
    };

    const schema = {
      ...form,
      if: { properties: { flag: { const: true } } },
      ...branch("then", first),
      else: second,
    };

    const send = await transport(openapi, [operation(schema)]);

    for (const body of [
      { flag: true, x: "hi", y: 1 },
      { flag: false, x: 1, y: "hi" },
    ]) {
      const { request } = await send(0, { body });
      assert.isDefined(request);
      const fields = await parts(request);
      expect(fields.map(({ text: value }) => value)).toStrictEqual([
        String(body.flag),
        String(body.x),
        String(body.y),
      ]);
    }
  });

  it("keeps the raw default for other keys matched by a shared limit", async () => {
    const schema = {
      type: "object",
      properties: { x: { type: "string" } },
      patternProperties: { "^x": { maxLength: 3 } },
    };

    const send = await transport(openapi, [operation(schema)]);
    const { request } = await send(0, { body: { x: "hi", x2: file } });
    assert.isDefined(request);
    const fields = await parts(request);
    expect(
      fields.map(({ name, filename, bytes: data }) => [name, filename, ...data])
    ).toStrictEqual([
      ["x", undefined, 104, 105],
      ["x2", "x.bin", ...bytes],
    ]);

    await expect(
      send(0, { body: { x2: "hi" } }, "Expected a file for x2")
    ).resolves.toStrictEqual({ hooks: "" });
    await expect(
      send(
        0,
        { body: { x2: new Blob(["long"]) } },
        invalidBody,
        validationIssues({ code: "custom", path: ["x2"] })
      )
    ).resolves.toStrictEqual({ hooks: "" });
  });

  it("encodes the same top-level values that selected the branch", async () => {
    const schema = {
      ...form,
      if: { properties: { flag: { const: true } } },
      ...branch("then", { properties: { x: record } }),
    };

    const send = await transport(openapi, [operation(schema)]);
    let reads = 0;

    const body = {
      get flag() {
        reads += 1;

        return reads === 1;
      },
      x: { id: 3 },
    };

    const { request } = await send(0, { body });
    assert.isDefined(request);
    const fields = await parts(request);
    expect(fields.map(observe)).toStrictEqual(["Enabled", "Json"]);
    expect(reads).toBe(1);
  });
});
