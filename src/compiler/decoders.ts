import { isNumber, isRecord, isString } from "../input/values.ts";
import type { Direction, JsonValue } from "../ir.ts";
import type { BranchPlan, IntegerPlan } from "../runtime/decoding.ts";
import { matchOnly, requireBranchFields } from "./containers.ts";
import type { TypeEnvironment } from "./names.ts";
import { childInt64 } from "./types.ts";
import type { ArrayTypeExpr, Enumeration, TypeExpr } from "./types.ts";
import { binaryGuard, numericLiteralGuards, RuntimeRef } from "./validators.ts";
import type { ValidationRoot, ValidationSite } from "./validators.ts";

type Expression = TypeExpr | Enumeration;

type Plan = BranchPlan<{ source: string; schema?: number }>;

const untypedBranches = ["number", "array", "object", "text"] as const;

function literalPlan(
  { int64, value }: Extract<TypeExpr, { kind: "literal" }>,
  child: (expr: Expression) => number
): Plan {
  if (isRecord(value) || Array.isArray(value)) {
    return {
      kind: Array.isArray(value) ? "array" : "object",
      ignored: true,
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
): Plan {
  const ignored = expr.fields
    .filter((field) => field.evaluated === false)
    .map((field) => field.name);

  const dictionary = (type: TypeExpr) => {
    let scalar = type;

    if (!isString(type)) {
      if (type.kind === "untyped") {
        scalar = type.number;
      } else if (type.kind === "checked") {
        scalar = type.type;
      }
    }

    const sharedNumber =
      expr.sharedNumbers === true &&
      (scalar === "integer" || scalar === "number");

    return child(sharedNumber ? matchOnly(type) : type);
  };

  return {
    kind: "object",
    fields: expr.fields.map(({ name, type, required }) =>
      required ? [name, child(type), true] : [name, child(type)]
    ),
    ...(ignored.length && { ignored }),
    ...(expr.additional !== undefined && { item: dictionary(expr.additional) }),
    ...(expr.patterns && {
      patterns: expr.patterns.map(({ source, type }) => [
        source,
        dictionary(type),
      ]),
    }),
  };
}

const scalarPlans: Record<Extract<TypeExpr, string>, IntegerPlan> = {
  int64: {
    kind: "integer",
    integer: true,
    numeric: [
      ["gte", "-9223372036854775808"],
      ["lte", "9223372036854775807"],
    ],
  },
  integer: { kind: "integer" },
  number: { kind: "number" },
  boolean: { kind: "boolean" },
  string: { kind: "string" },
  never: { allowed: [] },
  Blob: { kind: "blob" },
  unknown: {},
};

function checkedPlan(
  { constraint, type }: Extract<TypeExpr, { kind: "checked" }>,
  child: (expr: Expression) => number
): Plan {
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

  const alternatives = [child(type)];

  function guard(name: string, ...args: JsonValue[]): Plan {
    const schema =
      "schema" in constraint ? child(constraint.schema) : undefined;

    const values = args.map((value) => JSON.stringify(value));

    if (schema !== undefined) {
      values.unshift(String(schema));
    }

    return {
      alternatives,
      guard: {
        source: `${name}(${values.join(",")})`,
        ...(schema !== undefined && { schema }),
      },
    };
  }

  switch (constraint.kind) {
    case "number": {
      return {
        alternatives,
        numeric: constraint.rules.map(({ kind, exact, value }) => [
          kind,
          exact ?? value,
        ]),
      };
    }

    case "string": {
      const checks = Object.fromEntries(
        constraint.rules.map(({ kind, value }) => [kind, value])
      );

      return guard("guardString", checks);
    }

    case "uniqueItems": {
      return { alternatives, guard: { source: "guardUnique" } };
    }

    case "dependentRequired": {
      return guard("guardRequired", constraint.name, constraint.required);
    }

    case "contains": {
      const { min, max, schema } = constraint;

      const matchOrOriginal = child({
        kind: "union",
        members: [schema, "unknown"],
      });

      return {
        ...guard("guardContains", min, ...(max === undefined ? [] : [max])),
        apply: matchOrOriginal,
      };
    }

    case "not": {
      return guard("guardNot");
    }

    case "propertyNames": {
      return guard("guardNames");
    }

    case "dependent": {
      const trigger = requireBranchFields([constraint.name], undefined);

      return {
        kind: "choice",
        condition: child(trigger.object),
        alternatives: [child(constraint.schema), child("unknown")],
      };
    }

    case "unevaluatedProperties":
    case "unevaluatedItems": {
      return {
        ...guard("guardRemaining", constraint.kind),
        ...("id" in constraint && { branch: constraint.id }),
        collect: true,
        apply: child(constraint.schema),
      };
    }

    case "formBranch": {
      return { alternatives, branch: constraint.id };
    }

    case "binary": {
      return { alternatives, guard: { source: binaryGuard(constraint.max) } };
    }

    case "shareRequiredInt64": {
      return { alternatives };
    }

    default: {
      constraint satisfies never;
      throw new Error("Unknown response constraint");
    }
  }
}

function choicePlan(
  { kind, members }: Extract<TypeExpr, { members: TypeExpr[] }>,
  child: (expr: Expression) => number,
  resolve: (id: string) => Expression
): Plan {
  const alternatives = members.map(child);

  const literals: Record<number, number[]> = {};

  if (kind === "anyOf") {
    for (const member of members) {
      const guards = numericLiteralGuards(member, resolve);

      if (guards) {
        literals[child(member)] = guards.map(child);
      }
    }
  }

  return {
    alternatives,
    ...(Object.keys(literals).length && { literals }),
    ...(kind === "union" && { fallback: true }),
    ...(kind !== "intersection" && { kind: "choice" }),
    ...(kind === "oneOf" && { exclusive: true }),
  };
}

function integerPlan(
  expr: Expression,
  child: (expr: Expression) => number,
  resolve: (id: string) => Expression
): Plan {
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
        alternatives: untypedBranches.map((key) => child(expr[key])),
      };
    }

    case "union":
    case "intersection":
    case "anyOf":
    case "oneOf": {
      return choicePlan(expr, child, resolve);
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
        ...((expr.itemsDeclared ?? expr.item !== "unknown") && {
          item: child(expr.item),
        }),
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

function children(plan: Plan) {
  return [
    ...(plan.alternatives ?? []),
    ...(plan.fields ?? []).map(([, child]) => child),
    ...(plan.patterns ?? []).map(([, child]) => child),
    ...(plan.item === undefined ? [] : [plan.item]),
    ...(plan.apply === undefined ? [] : [plan.apply]),
  ];
}

const requiresNumber = ({ kind, allowed }: Plan) =>
  kind === "integer" || kind === "number" || allowed?.some(isNumber) === true;

// Trace backwards from integer leaves. A cycle without an int64 field never
// needs a decoder, even if a different model in this document does.
function integerPaths(plans: Plan[], outputs: Iterable<number>) {
  const parents = new Map<number, number[]>();
  const wide = new Set<number>();
  const plain = new Set<number>();

  const paths = new Set(outputs);

  for (const index of paths) {
    const plan = plans[index] ?? {};

    if (plan.integer !== undefined) {
      wide.add(index);
    } else if (requiresNumber(plan)) {
      plain.add(index);
    }

    for (const child of children(plan)) {
      paths.add(child);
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

  const guards = new Set(branches);

  for (const index of needed) {
    const apply = plans[index]?.apply;

    if (apply !== undefined && needed.has(apply)) {
      guards.add(index);
    }
  }

  const matching = ancestors(guards);

  const choices = ancestors(
    branches.filter((index) => plans[index]?.condition === undefined)
  ).intersection(ancestors(plain));

  for (const index of choices) {
    const plan = plans[index];

    if ((plan?.alternatives?.length ?? 0) > 1 || plan?.patterns) {
      guards.add(index);
    }
  }

  return { needed, guards, matching, choices };
}

function textPlan(plan: Plan): Plan {
  if (plan.kind === "object" || plan.kind === "array") {
    return { kind: plan.kind };
  }

  if (plan.kind === "untyped") {
    const text = plan.alternatives?.[untypedBranches.indexOf("text")];

    return { alternatives: text === undefined ? [] : [text] };
  }

  return plan;
}

function includeChecks(
  checks: Map<number, Plan>,
  roots: Set<number>,
  select: (index: number) => Plan
) {
  for (const index of roots) {
    if (checks.has(index)) {
      continue;
    }

    const plan = select(index);
    checks.set(index, plan);

    if (plan.condition !== undefined) {
      roots.add(plan.condition);
    }

    if (plan.guard?.schema !== undefined) {
      roots.add(plan.guard.schema);
    }

    for (const guard of Object.values(plan.literals ?? {}).flat()) {
      roots.add(guard);
    }

    for (const child of children(plan)) {
      roots.add(child);
    }
  }
}

function conversionPlan(plan: Plan, needed: Set<number>): Plan {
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

function decoderTable(
  plans: Plan[],
  outputs: Iterable<number>,
  text: Iterable<number>,
  forms: Iterable<number>
) {
  const { needed, guards, matching, choices } = integerPaths(plans, outputs);
  const checks = new Map<number, Plan>();

  includeChecks(checks, new Set(forms), (index) => plans[index] ?? {});
  const formInt64 = checks.values().some((plan) => plan.integer !== undefined);

  includeChecks(checks, guards, (index) => plans[index] ?? {});
  includeChecks(checks, new Set(text), (index) => {
    const plan = plans[index] ?? {};

    return needed.has(index) ? plan : textPlan(plan);
  });

  const type = checks.size ? "BranchPlan" : "IntegerPlan";
  const data: string[] = [];

  for (const [index, plan] of plans.entries()) {
    if (!checks.has(index) && !needed.has(index)) {
      continue;
    }

    const { guard, ...fields } =
      checks.get(index) ?? conversionPlan(plan, needed);

    const entries = Object.entries(fields).map(
      ([key, value]) => `${key}:${JSON.stringify(value)}`
    );

    if (guard) {
      entries.push(`guard:${guard.source}`);
    }

    data.push(`"${index}":{${entries.join(",")}}`);
  }

  function decoder(table: string, index: number) {
    const match = matching.has(index) ? ", branchMatcher" : "";
    const choose = choices.has(index) ? ", chooseIntegers" : "";

    return `integerDecoder(${table}, ${index}${match}${choose})`;
  }

  return { data, needed, decoder, type, formInt64 };
}

function combineSequenceSchemas(
  plans: Plan[],
  outputs: Map<ValidationSite, number>
) {
  const items = new Set<ValidationSite>();

  for (const [site, whole] of outputs) {
    if ("itemSchema" in site) {
      const item = outputs.get(site.itemSchema);

      if (item !== undefined) {
        const array = plans.length;
        plans.push({ kind: "array", fields: [], item });
        outputs.set(site, plans.length);
        plans.push({ alternatives: [whole, array] });
        items.add(site.itemSchema);
      }
    }
  }

  for (const item of items) {
    outputs.delete(item);
  }
}

function compilePlans(
  roots: ValidationRoot[],
  env: TypeEnvironment,
  direction: Direction,
  plans: Plan[]
) {
  const sites = new Map<ValidationSite, number>();

  if (!roots.length) {
    return sites;
  }

  const models = new Map(
    env.models.map(({ declaration }) => [
      declaration.id,
      declaration[direction],
    ])
  );

  const resolve = (id: string) => {
    const model = models.get(id);

    if (model === undefined) {
      throw new Error("Unbound schema type");
    }

    return model;
  };

  const entries = new Map<Expression, number>();
  const start = plans.length;

  const register = (expr: Expression) => {
    const index = entries.get(expr) ?? start + entries.size;
    entries.set(expr, index);

    return index;
  };

  for (const { site, expr } of roots) {
    sites.set(site, register(expr));
  }

  for (const expr of entries.keys()) {
    plans.push(integerPlan(expr, register, resolve));
  }

  return sites;
}

export function emitDecoders(
  roots: ValidationRoot[],
  env: TypeEnvironment,
  unique: (name: string) => string,
  textMatchers: ReadonlyMap<ValidationSite, RuntimeRef>,
  formSites: ReadonlySet<ValidationSite>
) {
  const plans: Plan[] = [];

  const outputs = compilePlans(
    roots.filter((root) => root.direction === "output"),
    env,
    "output",
    plans
  );

  const forms = compilePlans(
    roots.filter(
      (root) => root.direction === "input" && formSites.has(root.site)
    ),
    env,
    "input",
    plans
  );

  const text = new Map<RuntimeRef, number>();

  for (const [site, index] of outputs) {
    const matcher = textMatchers.get(site);

    if (matcher) {
      text.set(matcher, index);
    }
  }

  combineSequenceSchemas(plans, outputs);

  const { data, needed, decoder, type, formInt64 } = decoderTable(
    plans,
    outputs.values(),
    text.values(),
    forms.values()
  );

  const refs = new Map<ValidationSite, RuntimeRef>();
  const selectors = new Map<ValidationSite, RuntimeRef>();
  const declarations: string[] = [];

  if (needed.size || text.size || forms.size) {
    const table = unique("integerFields");

    if (needed.size) {
      declarations.push("validation.int64 = true;");
    }

    if (formInt64) {
      declarations.push("validation.formInt64 = true;");
    }

    declarations.push(
      `const ${table}: Record<number, ${type}> = {${data.join(",")}};`
    );

    for (const [matcher, index] of text) {
      declarations.push(
        `export const ${matcher.name} = (text: string) => branchMatcher(${table})(${index}, text);`
      );
    }

    for (const [site, index] of forms) {
      const ref = new RuntimeRef(unique("selectForm"));
      declarations.push(
        `export const ${ref.name} = formSelector(${table}, ${index});`
      );
      selectors.set(site, ref);
    }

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
      direction === "output" ? refs.get(site) : selectors.get(site),
    imports: [],
    source: declarations.join("\n"),
    named: new Map<string, string>(),
  };
}
