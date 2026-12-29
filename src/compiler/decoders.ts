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

function checkedPlan(
  { constraint, projection, type }: Extract<TypeExpr, { kind: "checked" }>,
  child: (expr: Expression) => number
): IntegerPlan {
  if (constraint.kind === "array") {
    return arrayBounds(constraint);
  }

  if (constraint.kind === "if") {
    return {
      kind: "choice",
      condition: child(constraint.condition),
      alternatives: [
        child(constraint.consequent ?? "unknown"),
        child(constraint.alternative),
      ],
    };
  }

  return {
    alternatives: [child(projection ?? type)],
    ...(constraint.kind === "number" && {
      numeric: constraint.rules.map(
        ({ kind, exact, value }) => [kind, exact ?? value] as const
      ),
    }),
  };
}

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
      return checkedPlan(expr, child);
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

const requiresNumber = ({ kind, allowed }: IntegerPlan) =>
  kind === "integer" || kind === "number" || allowed?.some(isNumber) === true;

// Trace backwards from integer leaves. A cycle without an int64 field never
// needs a decoder, even if a different model in this document does.
function integerPaths(plans: IntegerPlan[]) {
  const parents = new Map<number, number[]>();
  const wide = new Set<number>();
  const plain = new Set<number>();

  for (const [index, plan] of plans.entries()) {
    if (plan.integer !== undefined) {
      wide.add(index);
    } else if (requiresNumber(plan)) {
      plain.add(index);
    }

    for (const child of children(plan)) {
      const list = parents.get(child) ?? [];
      list.push(index);
      parents.set(child, list);
    }
  }

  function ancestors(indices: Iterable<number>) {
    const result = new Set(indices);

    for (const child of result) {
      for (const parent of parents.get(child) ?? []) {
        result.add(parent);
      }
    }

    return result;
  }

  const needed = ancestors(wide);

  const branches = [...needed].filter(
    (index) => plans[index]?.kind === "choice"
  );

  const matching = ancestors(branches);

  const choices = ancestors(
    branches.filter((index) => plans[index]?.condition === undefined)
  ).intersection(ancestors(plain));

  // A sibling can require an ordinary number on a path where an
  // alternative allows bigint. Retain its constraints too.
  const guards = new Set(branches);

  for (const index of choices) {
    const plan = plans[index];

    if ((plan?.alternatives?.length ?? 0) > 1 || plan?.patterns) {
      guards.add(index);
    }
  }

  for (const index of guards) {
    const plan = plans[index] ?? {};

    if (plan.condition !== undefined) {
      guards.add(plan.condition);
    }

    for (const child of children(plan)) {
      guards.add(child);
    }
  }

  return { needed, guards, matching, choices };
}

function conversionPlan(plan: IntegerPlan, needed: Set<number>): IntegerPlan {
  if (plan.integer !== undefined) {
    return { integer: plan.integer };
  }

  if (plan.alternatives) {
    return {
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
  const { needed, guards, matching, choices } = integerPaths(plans);
  const data: Record<number, IntegerPlan> = {};

  for (const [index, plan] of plans.entries()) {
    if (guards.has(index)) {
      data[index] = plan;
    } else if (needed.has(index)) {
      data[index] = conversionPlan(plan, needed);
    }
  }

  function decoder(table: string, index: number) {
    const match = matching.has(index) ? ", branchMatcher" : "";
    const choose = choices.has(index) ? ", chooseIntegers" : "";

    return `integerDecoder(${table}, ${index}${match}${choose})`;
  }

  return { data, needed, decoder };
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

  const { data, needed, decoder } = decoderTable(plans);
  const refs = new Map<ValidationSite, RuntimeRef>();
  const declarations: string[] = [];

  if (outputs.values().some((index) => needed.has(index))) {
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
          `export const ${ref.name} = ${decoder(table, index)};`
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
