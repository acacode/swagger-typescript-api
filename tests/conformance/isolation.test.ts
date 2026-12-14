import type { MultipartPart } from "@remix-run/multipart-parser";
import { assert, describe, expect, it } from "vitest";

import type { Raw } from "../../src/ir.ts";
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
  { value: "None", body: {} },
  ...Object.entries(samples).flatMap(([kind, values]) =>
    Object.entries(values).map(([size, x]) => ({
      value: { Some: [kind, size] },
      body: { x },
    }))
  ),
];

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
  body: { x?: Value }
) {
  const { hooks, request } = await send(
    index,
    { body },
    "Invalid request body"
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

describe("Multipart operation isolation in OpenAPI 3.1.2", () => {
  it.each(contexts)(
    "keeps each field limit local to its operation (%s)",
    async (context) => {
      const order =
        context === "references first" ? targets.toReversed() : targets;

      const together = await transport("3.1.2", [
        ...order.map((target) => form(target, context)),
        unrelated,
      ]);

      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      for (const [index, target] of order.entries()) {
        const alone = await transport("3.1.2", [form(target, "inline")]);

        for (const { value, body } of cases) {
          const input = {
            target: target === "Choice" ? target : { Bounded: target },
            value,
          };

          const state = {
            input: { Some: input },
            alone: await exchange(alone, 0, body),
            together: await exchange(together, index, body),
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
