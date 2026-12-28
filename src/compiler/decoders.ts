import { isNumber, isRecord, isString } from "../input/values.ts";
import type { Direction } from "../ir.ts";
import type { IntegerPlan } from "../runtime/decoding.ts";
import type { TypeEnvironment } from "./names.ts";
import { childInt64 } from "./types.ts";
import type { ArrayTypeExpr, Enumeration, TypeExpr } from "./types.ts";
import { RuntimeRef } from "./validators.ts";
import type { ValidationRoot, ValidationSite } from "./validators.ts";

type Expression = TypeExpr | Enumeration;

function literalPlan(
  { int64, value }: Extract<TypeExpr, { kind: "literal" }>,
  child: (expr: Expression) => number
): IntegerPlan {
  if (isRecord(value) || Array.isArray(value)) {
    return {
      kind: Array.isArray(value) ? "array" : "object",
      fields: Object.entries(value).map(([key, item]) => {
        const projection = childInt64(int64, key);

        const index = child({
          kind: "literal",
          value: item,
          ...(projection !== undefined && { int64: projection }),
        });

        return [key, index, true];
      }),
      item: child("never"),
    };
  }

  return {
    allowed: [value],
    ...(int64 === true && isNumber(value) && { integer: [value] }),
  };
}

function arrayBounds({ min, max }: Pick<ArrayTypeExpr, "min" | "max">) {
  return {
    ...(min > 0 && { min }),
    ...(max !== undefined && { max }),
  };
}

function objectPlan(
  expr: Extract<TypeExpr, { kind: "object" }>,
  child: (expr: Expression) => number
): IntegerPlan {
  const extra = expr.additional ?? expr.index;

  return {
    kind: "object",
    fields: expr.fields.map(({ name, type, required }) =>
      required ? [name, child(type), true] : [name, child(type)]
    ),
    ...(extra !== undefined && { item: child(extra) }),
    ...(expr.patterns && {
      patterns: expr.patterns.map(({ source, type }) => [source, child(type)]),
    }),
  };
}

const scalarPlans: Record<Extract<TypeExpr, string>, IntegerPlan> = {
  int64: { kind: "integer", integer: true },
  integer: { kind: "integer" },
  number: { kind: "number" },
  boolean: { kind: "boolean" },
  string: { kind: "string" },
  never: { allowed: [] },
  Blob: {},
  unknown: {},
};

function integerPlan(
  expr: Expression,
  child: (expr: Expression) => number,
  resolve: (id: string) => Expression
): IntegerPlan {
  if (isString(expr)) {
    return scalarPlans[expr];
  }

  switch (expr.kind) {
    case "checked": {
      if (expr.constraint.kind === "array") {
        return arrayBounds(expr.constraint);
      }

      return { alternatives: [child(expr.projection ?? expr.type)] };
    }

    case "ref": {
      return { alternatives: [child(resolve(expr.id))] };
    }

    case "mapped": {
      return { alternatives: [child(expr.wire)] };
    }

    case "untyped": {
      return {
        kind: "untyped",
        alternatives: [expr.number, expr.array, expr.object].map(child),
      };
    }

    case "union":
    case "intersection":
    case "anyOf":
    case "oneOf": {
      return {
        alternatives: expr.members.map(child),
        ...(expr.kind !== "intersection" && { kind: "choice" }),
      };
    }

    case "enum": {
      const wide = expr.members.flatMap(({ int64, value }) =>
        int64 && isNumber(value) ? [value] : []
      );

      return {
        allowed: [
          ...expr.members.map(({ value }) => value),
          ...(expr.nullable ? [null] : []),
        ],
        ...(wide.length > 0 && { integer: wide }),
      };
    }

    case "literal": {
      return literalPlan(expr, child);
    }

    case "array": {
      return {
        kind: "array",
        ...arrayBounds(expr),
        fields: expr.prefix.map((entry, index) => [
          String(index),
          child(entry),
        ]),
        item: child(expr.item),
      };
    }

    case "object": {
      return objectPlan(expr, child);
    }

    default: {
      expr satisfies never;
      throw new Error("Unknown response type");
    }
  }
}

function children(plan: IntegerPlan) {
  return [
    ...(plan.alternatives ?? []),
    ...(plan.fields ?? []).map(([, child]) => child),
    ...(plan.patterns ?? []).map(([, child]) => child),
    ...(plan.item === undefined ? [] : [plan.item]),
  ];
}

// Trace backwards from integer leaves. A cycle without an int64 field never
// needs a decoder, even if a different model in this document does.
function integerPaths(plans: IntegerPlan[]) {
  const parents = new Map<number, number[]>();
  const needed = new Set<number>();
  const guards = new Set<number>();

  for (const [index, plan] of plans.entries()) {
    if (plan.integer !== undefined) {
      needed.add(index);
    }

    for (const child of children(plan)) {
      const list = parents.get(child) ?? [];
      list.push(index);
      parents.set(child, list);
    }
  }

  for (const child of needed) {
    for (const parent of parents.get(child) ?? []) {
      needed.add(parent);

      if (plans[parent]?.kind === "choice") {
        guards.add(child);
      }
    }
  }

  for (const index of guards) {
    for (const child of children(plans[index] ?? {})) {
      guards.add(child);
    }
  }

  return { needed, guards };
}

function conversionPlan(plan: IntegerPlan, needed: Set<number>): IntegerPlan {
  if (plan.integer !== undefined) {
    return { integer: plan.integer };
  }

  if (plan.alternatives) {
    return {
      ...(plan.kind === "choice" && { kind: "choice" }),
      alternatives: plan.alternatives.filter((child) => needed.has(child)),
    };
  }

  const { kind, fields = [], patterns, item } = plan;
  const fallback = item !== undefined && needed.has(item);
  const keep = (child: number) => fallback || needed.has(child);

  return {
    ...(kind && { kind }),
    fields: fields
      .filter(([, child]) => keep(child))
      .map(([key, child]) => [key, child]),
    ...(patterns && { patterns: patterns.filter(([, child]) => keep(child)) }),
    ...(fallback && { item }),
  };
}

function decoderTable(plans: IntegerPlan[]) {
  const { needed, guards } = integerPaths(plans);
  const data: Record<number, IntegerPlan> = {};

  for (const [index, plan] of plans.entries()) {
    if (guards.has(index)) {
      data[index] = needed.has(index) ? plan : { ...plan, guardOnly: true };
    } else if (needed.has(index)) {
      data[index] = conversionPlan(plan, needed);
    }
  }

  return { data, needed };
}

export function emitDecoders(
  roots: ValidationRoot[],
  env: TypeEnvironment,
  unique: (name: string) => string
) {
  const models = new Map(
    env.models.map(({ identifier, declaration }) => [
      identifier,
      declaration.output,
    ])
  );

  const resolve = (id: string) => {
    const name = env.identifiers.output.get(id);
    const model = name === undefined ? undefined : models.get(name);

    if (model === undefined) {
      throw new Error("Unbound response type");
    }

    return model;
  };

  const entries = new Map<Expression, number>();

  const register = (expr: Expression) => {
    const index = entries.get(expr) ?? entries.size;
    entries.set(expr, index);

    return index;
  };

  const outputs = new Map<ValidationSite, number>();

  for (const { direction, site, expr } of roots) {
    if (direction === "output") {
      outputs.set(site, register(expr));
    }
  }

  const plans: IntegerPlan[] = [];

  for (const expr of entries.keys()) {
    plans.push(integerPlan(expr, register, resolve));
  }

  const { data, needed } = decoderTable(plans);
  const refs = new Map<ValidationSite, RuntimeRef>();
  const declarations: string[] = [];

  if (needed.size) {
    const table = unique("integerFields");

    declarations.push(
      "validation.int64 = true;",
      `const ${table}: Record<number, IntegerPlan> = ${JSON.stringify(data)};`
    );

    const decoders = new Map<number, RuntimeRef>();

    for (const [site, index] of outputs) {
      if (!needed.has(index)) {
        continue;
      }

      let ref = decoders.get(index);

      if (!ref) {
        ref = new RuntimeRef(unique(`decode${decoders.size}`));
        declarations.push(
          `export const ${ref.name} = integerDecoder(${table}, ${index});`
        );
        decoders.set(index, ref);
      }

      refs.set(site, ref);
    }
  }

  return {
    lookup: (site: ValidationSite, direction: Direction) =>
      direction === "output" ? refs.get(site) : undefined,
    imports: [],
    source: declarations.join("\n"),
    named: new Map<string, string>(),
  };
}
