import type { MultipartPart } from "@remix-run/multipart-parser";
import { assert, describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
import { schemaVersions } from "../support.ts";
import { call } from "./client.ts";
import type { ValidationCheck } from "./issues.ts";
import { validationIssues, invalidType, objectUnion } from "./issues.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { parts, transport } from "./transport.ts";

const targets = ["Raw", "Text", "List", "Choice"] as const;

type Target = (typeof targets)[number];

const types = {
  Text: { type: "string" },
  List: { type: "array", items: { type: "integer" } },
};

const operation = (schema: Raw) => ({
  requestBody: {
    required: true,
    content: { "multipart/form-data": { schema } },
  },
});

// Collecting evaluated properties and enabling int64 support elsewhere in
// the client must leave this form's validators and serialisation unchanged.
const unrelated = operation({
  type: "object",
  properties: { id: { type: "integer", format: "int64" } },
  if: { required: ["id"] },
  else: { properties: { label: types.Text } },
  unevaluatedProperties: false,
});

const contexts = [
  "inline",
  "definition first",
  "references first",
  "dependentSchemas",
  "guarded by if",
  "guarded by dependentSchemas",
] as const;

type Context = (typeof contexts)[number];

const branch = (key: "then" | "else", schema: Raw) => ({ [key]: schema });

// No sample supplies off. Swapping the arms and negating the condition
// preserves the selected rule without introducing another multipart field.
function select(active: Raw, inactive: Raw, reverse: boolean) {
  const off = { required: ["off"] };

  return {
    if: reverse ? { not: off } : off,
    ...branch("then", reverse ? active : inactive),
    else: reverse ? inactive : active,
  };
}

function form(target: Target, context: Context) {
  const base = { type: "object", required: ["x"] };
  const limit = { properties: { x: { maxLength: 2, maxItems: 2 } } };

  const guarded =
    context === "guarded by if" || context === "guarded by dependentSchemas";

  if (target === "Raw" && !guarded) {
    const bound = context === "inline" ? limit : { ...limit, $anchor: "Bound" };

    return operation({ ...base, allOf: [bound] });
  }

  const bound = context === "inline" ? limit : { $ref: "#Bound" };

  const restriction =
    context === "dependentSchemas"
      ? { dependentSchemas: { x: bound } }
      : { allOf: [bound] };

  const limited = (x: Raw) => ({ properties: { x }, ...restriction });
  const reverse = context === "references first" || context === "guarded by if";

  if (target === "Choice") {
    const text = { properties: { x: types.Text } };
    const choice = { anyOf: reverse ? [text, bound] : [bound, text] };

    return operation({
      ...base,
      ...select(choice, limited(types.Text), reverse),
    });
  }

  const active = limited(target === "Raw" ? {} : types[target]);

  if (!guarded) {
    return operation({ ...base, ...active });
  }

  // Both arms reuse a rule that is itself conditional on the required x.
  const rule =
    context === "guarded by if"
      ? { if: { required: ["x"] }, ...branch("then", limit) }
      : { dependentSchemas: { x: limit } };

  // Select opposite arms of the same raw/text pair for each guard.
  const inactive = limited(target === "Text" ? {} : types.Text);

  return operation({
    ...base,
    ...(target === "Raw" && {
      $defs: { guard: { $anchor: "Bound", ...rule } },
    }),
    ...select(active, inactive, target === "Text" ? !reverse : reverse),
  });
}

const upload = (...bytes: number[]) =>
  new File([Uint8Array.from(bytes)], "x.bin");

type Value = File | string | number[];

type Size = "One" | "Two" | "Three";

// A single supplementary code point occupies two UTF-16 units and four
// UTF-8 octets. A three-byte file can encode just one code point.
const samples: Record<Exclude<Target, "Choice">, Record<Size, Value>> = {
  Raw: {
    One: upload(255),
    Two: upload(195, 169),
    Three: upload(228, 184, 173),
  },
  Text: { One: "😀", Two: "😀é", Three: "😀éx" },
  List: { One: [1], Two: [1, 2], Three: [1, 2, 3] },
};

const cases = [
  { value: "None" as const, body: {} },
  ...Object.entries(samples).flatMap(([kind, values]) =>
    Object.entries(values).map(([size, x]) => ({
      value: { Some: [kind, size] },
      body: { x },
    }))
  ),
];

const expectedTypes = { Raw: "Blob", Text: "string", List: "array" };

function missingFieldCode(target: Target, context: Context, guarded: boolean) {
  const composed =
    target === "Choice"
      ? !guarded
      : guarded || (context === "dependentSchemas" && target !== "Raw");

  return composed ? 2322 : 2741;
}

function consumer(order: readonly Target[], context: Context) {
  const calls = [];
  const values = { Raw: "new Blob()", Text: '"hi"', List: "[1, 2]" };

  const guarded =
    context === "guarded by if" || context === "guarded by dependentSchemas";

  for (const [index, target] of order.entries()) {
    const method = `wire.op${index}`;
    const missing = missingFieldCode(target, context, guarded);

    calls.push(call(method, "{body: {}}", [missing, "body"]));

    for (const [kind, value] of Object.entries(values)) {
      const valid = target === "Choice" ? kind !== "List" : target === kind;

      // A value-dependent branch is resolved by the validator.
      if (!valid && (guarded || target === "Choice")) {
        continue;
      }

      calls.push(
        call(
          method,
          `{body: {x: ${value}}}`,
          valid
            ? undefined
            : [target === "Raw" && kind === "List" ? 2740 : 2322, "x"]
        )
      );
    }
  }

  return calls.join("\n");
}

const limitIssue = { code: "custom" as const, path: ["x"] };

function inspect(
  target: Target,
  context: Context,
  value: (typeof cases)[number]["value"]
) {
  const guarded =
    context === "guarded by if" || context === "guarded by dependentSchemas";

  const dependent = context === "dependentSchemas";

  if (value === "None") {
    const missing = invalidType("nonoptional", "x");

    if (guarded || target === "Choice") {
      return validationIssues(missing);
    }

    const type = invalidType(expectedTypes[target], "x");

    return target === "Raw" || dependent
      ? validationIssues(type)
      : validationIssues(missing, type);
  }

  const [kind, size] = value.Some;
  const limits = size === "Three" ? [limitIssue] : [];
  const raw = kind === "Raw" ? [] : [invalidType("Blob", "x")];

  if (target === "Choice") {
    const file = [objectUnion(...raw, ...limits)];
    const text = [objectUnion(invalidType("string", "x"))];

    const reverse =
      context === "references first" || context === "guarded by if";

    return validationIssues({
      code: "invalid_union",
      path: [],
      errors: reverse ? [text, file] : [file, text],
    });
  }

  // The conditional declares the file type both on x and in its limit.
  if (target === "Raw") {
    const bound = [...raw, ...limits];

    return guarded
      ? validationIssues(
          objectUnion(...bound),
          ...raw.map((issue) => objectUnion(issue))
        )
      : validationIssues(...bound);
  }

  // allOf checks the shared limit before the local type. A dependency
  // checks the type first and wraps only the dependent schema.
  const mismatches =
    kind === target ? [] : [invalidType(expectedTypes[target], "x")];

  if (dependent) {
    return validationIssues(
      ...mismatches,
      ...limits.map((issue) => objectUnion(issue))
    );
  }

  const issues = [...limits, ...mismatches];

  return validationIssues(
    ...(guarded ? issues.map((issue) => objectUnion(issue)) : issues)
  );
}

const payloads = new Map([
  ["ff", "Byte"],
  ["c3a9", "Double"],
  ["e4b8ad", "Triple"],
  ["f09f9880", "Face"],
  ["f09f9880c3a9", "Pair"],
  ["f09f9880c3a978", "Long"],
  ["31", "First"],
  ["32", "Second"],
  ["33", "Third"],
]);

function observe({ bytes, headers }: MultipartPart) {
  const hex = Buffer.from(bytes).toString("hex");
  const token = payloads.get(hex);
  assert.isDefined(token, hex);
  const raw = ["Byte", "Double", "Triple"].includes(token);

  expect({ ...headers }).toStrictEqual(
    raw
      ? {
          "content-disposition": 'form-data; name="x"; filename="x.bin"',
          "content-type": "application/octet-stream",
        }
      : { "content-disposition": 'form-data; name="x"' }
  );

  return token;
}

const idle = { auth: false, sent: false, parts: [] };
const initial = { input: "None", alone: idle, together: idle };

async function exchange(
  send: Awaited<ReturnType<typeof transport>>,
  index: number,
  body: { x?: Value },
  check: ValidationCheck
) {
  const { hooks, request } = await send(
    index,
    { body },
    "Invalid request body",
    check
  );

  if (request) {
    assert.strictEqual(request.url, `https://wire.test/op${index}`);
  }

  const fields = request ? await parts(request) : [];

  return {
    auth: hooks === "authorize,fetch",
    sent: request !== undefined,
    parts: fields.map(observe),
  };
}

describe.each(schemaVersions)("Multipart isolation in %s", (openapi) => {
  it.each(contexts)(
    "keeps each field limit local to its operation (%s)",
    { timeout: 60_000 },
    async (context) => {
      const order =
        context === "references first" ? targets.toReversed() : targets;

      const extra = `wire.op${order.length}`;

      const together = await transport(
        openapi,
        [...order.map((target) => form(target, context)), unrelated],
        [
          consumer(order, context),
          call(extra, "{body: {id: 1n}}"),
          call(extra, "{body: {id: 1}}", [2322, "id"]),
        ].join("\n")
      );

      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      for (const [index, target] of order.entries()) {
        const alone = await transport(
          openapi,
          [form(target, "inline")],
          context === "inline" ? consumer([target], "inline") : undefined
        );

        for (const { value, body } of cases) {
          const input = {
            target: target === "Choice" ? target : { Bounded: target },
            value,
          };

          const check = (placement: Context) =>
            inspect(target, placement, value);

          const state = {
            input: { Some: input },
            alone: await exchange(alone, 0, body, check("inline")),
            together: await exchange(together, index, body, check(context)),
          };

          trace.push(
            { action: "compare", args: [input], state },
            { action: "reset", args: [], state: initial }
          );
        }
      }

      expect(trace).toHaveLength(81);
      await expect(checkAllTransitions("isolation", trace)).resolves.toBe(80);
    }
  );
});
