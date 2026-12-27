import { isNumber, isString } from "../input/values.ts";
import type { Direction } from "../ir.ts";
import type { IntegerPlan } from "../runtime/decoding.ts";
import { typeProjection } from "./names.ts";
import type { TypeEnvironment } from "./names.ts";
import type { Enumeration, TypeExpr } from "./types.ts";
import { RuntimeRef } from "./validators.ts";
import type { ValidationRoot, ValidationSite } from "./validators.ts";

type Expression = TypeExpr | Enumeration;

function literalPlan(
  { int64, value }: Extract<TypeExpr, { kind: "literal" }>,
  child: (expr: Expression) => number
): IntegerPlan {
  if (int64 === true) {
    return { integer: isNumber(value) ? [value] : true };
  }

  if (int64 === undefined || int64 === "conditional") {
    return {};
  }

  return {
    fields: Object.entries(int64).map(([key, projection]) => [
      key,
      child({ kind: "literal", value: null, int64: projection }),
    ]),
  };
}

function objectPlan(
  expr: Extract<TypeExpr, { kind: "object" }>,
  child: (expr: Expression) => number
): IntegerPlan {
  const extra = expr.additional ?? expr.index;
  const tags: [string, string][] = [];

  for (const field of expr.fields) {
    const type = typeProjection(field.type);

    if (
      field.required &&
      !isString(type) &&
      type.kind === "literal" &&
      isString(type.value)
    ) {
      tags.push([field.name, type.value]);
    }
  }

  return {
    kind: "object",
    ...(tags.length && { tags }),
    fields: expr.fields.map(({ name, type, required }) =>
      required ? [name, child(type), true] : [name, child(type)]
    ),
    ...(extra !== undefined && { item: child(extra) }),
    ...(expr.patterns && {
      patterns: expr.patterns.map(({ source, type }) => [source, child(type)]),
    }),
  };
}

function integerPlan(
  expr: Expression,
  child: (expr: Expression) => number,
  resolve: (id: string) => Expression
): IntegerPlan {
  if (isString(expr)) {
    return expr === "int64" ? { integer: true } : {};
  }

  switch (expr.kind) {
    case "checked": {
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

      // A sibling alternative may admit other numbers without an int64 conversion.
      return wide.length ? { integer: wide } : {};
    }

    case "literal": {
      return literalPlan(expr, child);
    }

    case "array": {
      return {
        kind: "array",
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

// Trace backwards from integer leaves. A cycle without an int64 field never
// needs a decoder, even if a different model in this document does.
function integerPaths(plans: IntegerPlan[]) {
  const parents = new Map<number, number[]>();
  const needed = new Set<number>();

  for (const [index, plan] of plans.entries()) {
    if (plan.integer !== undefined) {
      needed.add(index);
    }

    const links = [...(plan.fields ?? []), ...(plan.patterns ?? [])].map(
      ([, child]) => child
    );

    for (const child of [...links, ...(plan.alternatives ?? []), plan.item]) {
      if (child !== undefined) {
        const list = parents.get(child) ?? [];
        list.push(index);
        parents.set(child, list);
      }
    }
  }

  for (const child of needed) {
    for (const parent of parents.get(child) ?? []) {
      needed.add(parent);
    }
  }

  return needed;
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

  const needed = integerPaths(plans);
  const refs = new Map<ValidationSite, RuntimeRef>();
  const declarations: string[] = [];

  if (needed.size) {
    const table = unique("integerFields");

    const data = Object.fromEntries(
      Array.from(needed, (index) => [index, plans[index]])
    );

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
