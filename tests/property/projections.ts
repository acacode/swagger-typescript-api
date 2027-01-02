import type { Raw } from "../../src/ir.ts";

export const positions = [
  "properties",
  "patternProperties",
  "additionalProperties",
  "unevaluatedProperties",
  "items",
  "prefixItems",
  "contains",
  "unevaluatedItems",
] as const;

export type Position = (typeof positions)[number];

// A contains match need not apply to every element.
export const rewritePositions = positions.filter((key) => key !== "contains");

type Value<T> = T | { n: Value<T> } | [Value<T>];

const arrays = new Set<Position>([
  "items",
  "prefixItems",
  "contains",
  "unevaluatedItems",
]);

export function sample<T>(layers: Position[], leaf: T) {
  let value: Value<T> = leaf;

  for (const position of layers) {
    value = arrays.has(position) ? [value] : { n: value };
  }

  return value;
}

export function wrap(layers: Position[], leaf: Raw) {
  let schema = leaf;

  for (const position of layers) {
    const type = arrays.has(position) ? "array" : "object";
    let rule: Raw | Raw[] = schema;

    if (position === "properties") {
      rule = { n: schema };
    } else if (position === "patternProperties") {
      rule = { "^n$": schema };
    } else if (position === "prefixItems") {
      rule = [schema];
    }

    schema = { type, [position]: rule };
  }

  return schema;
}

// A successful adjacent branch can mark keys or indices as evaluated.
// Keep each fallback in its own schema object so it still sees the same input.
function besideChoice(schema: Raw) {
  return Object.hasOwn(schema, "unevaluatedProperties") ||
    Object.hasOwn(schema, "unevaluatedItems")
    ? { allOf: [schema] }
    : schema;
}

// The exact schema implies the guard and excludes null. The reference
// points to the same closed guard at a fresh component path.
export function rewrites(exact: Raw, guard: Raw, guardName = "Guard") {
  const reference = { $ref: `#/components/schemas/${guardName}` };
  const nil = { type: "null" };
  const base = besideChoice(exact);

  return {
    Direct: exact,
    Inclusive: { ...base, anyOf: [guard, nil] },
    Exclusive: { ...base, oneOf: [nil, reference] },
    Grouped: { allOf: [{ anyOf: [reference, nil] }, exact] },
    Conditional: { ...base, if: nil, else: guard },
    Nested: { ...base, anyOf: [{ oneOf: [reference, nil] }, nil] },
    // The guard rejects null, so the branch with the exact field must match.
    Inner: { ...besideChoice(guard), anyOf: [exact, nil] },
    Guarded: { allOf: [reference, { oneOf: [nil, exact] }] },
  };
}

const json = "application/json";
const mixed = "multipart/mixed";
const events = "text/event-stream";

export const channels = [
  { version: "3.1.2", type: json },
  ...[
    json,
    "application/x-ndjson",
    "application/jsonl",
    "application/json-seq",
    mixed,
    events,
  ].map((type) => ({ version: "3.2.1", type })),
];

export interface Projection {
  name: string;
  literal: boolean;
  exactFirst: boolean;
}

function record(event: boolean, field: Raw) {
  const text = { type: "string" };

  const properties = event
    ? { retry: field, data: text }
    : { id: field, label: text, count: { type: "integer" } };

  return { type: "object", properties, required: Object.keys(properties) };
}

export function exchanges(type: string) {
  const event = type === events;
  const integer = { type: "integer" };
  const guard = record(event, integer);
  const exact = { ...integer, format: "int64" };

  const literal = event
    ? { retry: 7, data: "雪" }
    : { id: 7, label: "雪", count: 3 };

  const spellings = {
    ...rewrites(record(event, exact), guard),
    Leaf: record(event, { ...exact, anyOf: [integer, { type: "string" }] }),
  };

  const rows: Projection[] = [];
  const paths: Raw = {};
  const schemas: Raw = { Guard: guard };

  for (const [spelling, schema] of Object.entries(spellings)) {
    for (const other of ["Literal", "Integer"]) {
      const constraint = other === "Literal" ? { const: literal } : guard;

      for (const side of ["First", "Second"]) {
        const name = spelling + other + side;

        const allOf: [Raw, Raw] =
          side === "First" ? [schema, constraint] : [constraint, schema];

        const [items, itemSchema] = allOf;
        const model = `${name}Value`;
        schemas[model] = { allOf };

        const content = {
          [type]:
            type === json
              ? {
                  schema: {
                    type: "array",
                    items: { $ref: `#/components/schemas/${model}` },
                  },
                }
              : {
                  schema: { type: "array", items },
                  itemSchema,
                  ...(type === mixed && {
                    itemEncoding: { contentType: json },
                  }),
                },
        };

        paths[`/${name}`] = {
          post: {
            tags: ["batch"],
            operationId: `send${name}`,
            requestBody: { required: true, content },
            responses: { 200: { description: "Reply", content } },
          },
        };
        rows.push({
          name,
          literal: other === "Literal",
          exactFirst: side === "First",
        });
      }
    }
  }

  return { paths, schemas, rows };
}
