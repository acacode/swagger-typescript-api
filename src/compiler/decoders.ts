import { isNumber, isRecord, isString } from "../input/values.ts";
import type { Direction } from "../ir.ts";
import type { IntegerPlan, TagValue } from "../runtime/decoding.ts";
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

type Tags = Set<TagValue> | null;

// A single finite constraint bounds an intersection. A choice needs a
// finite bound for every alternative before it can act as a discriminator.
function memberTags(
  expr: Extract<TypeExpr, { members: TypeExpr[] }>,
  visit: (expr: Expression) => Tags
): Tags {
  if (expr.kind === "intersection") {
    let common: Tags = null;

    for (const member of expr.members) {
      const tags = visit(member);

      if (tags) {
        common = common === null ? tags : common.intersection(tags);
      }
    }

    return common;
  }

  const values = new Set<TagValue>();

  for (const member of expr.members) {
    const tags = visit(member);

    if (!tags) {
      return null;
    }

    for (const tag of tags) {
      values.add(tag);
    }
  }

  return values;
}

function tagLookup(resolve: (id: string) => Expression) {
  const cache = new Map<Expression, Tags>();

  function collect(expr: Expression, read: (child: Expression) => Tags): Tags {
    if (isString(expr)) {
      return expr === "never" ? new Set() : null;
    }

    if (expr.kind === "ref") {
      return read(resolve(expr.id));
    }

    if (expr.kind === "checked") {
      return read(expr.projection ?? expr.type);
    }

    if (expr.kind === "enum") {
      const values = new Set<TagValue>(expr.members.map(({ value }) => value));

      if (expr.nullable) {
        values.add(null);
      }

      return values;
    }

    if (expr.kind === "literal") {
      return isRecord(expr.value) || Array.isArray(expr.value)
        ? null
        : new Set([expr.value]);
    }

    return "members" in expr ? memberTags(expr, read) : null;
  }

  function visit(expr: Expression): Tags {
    const known = cache.get(expr);

    if (known !== undefined) {
      return known;
    }

    // A back edge supplies no additional bound.
    cache.set(expr, null);
    const tags = collect(expr, visit);
    cache.set(expr, tags);

    return tags;
  }

  return visit;
}

// A tag and the int64 it selects can live in separate allOf members.
// Inspect the whole branch before discarding paths without conversions.
function branchFields(
  root: Expression,
  resolve: (id: string) => Expression,
  tags: (expr: Expression) => Tags
) {
  const pending = new Set<Expression>([root]);
  const fields: [string, boolean, TagValue[]?][] = [];

  for (const expr of pending) {
    if (isString(expr)) {
      continue;
    }

    if (expr.kind === "ref") {
      pending.add(resolve(expr.id));
    } else if (expr.kind === "checked") {
      pending.add(expr.projection ?? expr.type);
    } else if (expr.kind === "untyped") {
      pending.add(expr.object);
    } else if (expr.kind === "intersection") {
      for (const member of expr.members) {
        pending.add(member);
      }
    } else if (expr.kind === "object") {
      for (const { name, required, type } of expr.fields) {
        const values = tags(type);

        if (values) {
          fields.push([name, required, [...values]]);
        } else if (required) {
          fields.push([name, true]);
        }
      }
    }
  }

  return fields;
}

function objectPlan(
  expr: Extract<TypeExpr, { kind: "object" }>,
  child: (expr: Expression) => number
): IntegerPlan {
  const extra = expr.additional ?? expr.index;

  return {
    kind: "object",
    fields: expr.fields.map(({ name, type }) => [name, child(type)]),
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

function decoderTable(
  plans: IntegerPlan[],
  entries: Map<Expression, number>,
  resolve: (id: string) => Expression
) {
  const needed = integerPaths(plans);
  const table = new Map<number, IntegerPlan>();
  const tags = tagLookup(resolve);

  const branches = new Set(
    plans.flatMap((plan) =>
      plan.kind === "choice" ? (plan.alternatives ?? []) : []
    )
  );

  for (const [expr, index] of entries) {
    const plan = plans[index];

    if (!plan || !needed.has(index)) {
      continue;
    }

    const guards = branches.has(index) ? branchFields(expr, resolve, tags) : [];
    table.set(index, guards.length ? { ...plan, guards } : plan);
  }

  return table;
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

  const needed = decoderTable(plans, entries, resolve);
  const refs = new Map<ValidationSite, RuntimeRef>();
  const declarations: string[] = [];

  if (needed.size) {
    const table = unique("integerFields");

    const data = Object.fromEntries(needed);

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
