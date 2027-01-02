import { isNumber, isRecord, isString } from "../input/values.ts";
import type { Direction, JsonValue, Media, NodeRef } from "../ir.ts";
import { jsonDecimalRatio, scalarText } from "../runtime/validation.ts";
import type { TypeBinding, TypeEnvironment } from "./names.ts";
import { allocate, sortedEntries } from "./names.ts";
import type {
  Constraint,
  NumberRule,
  StringRule,
  TypeExpr,
  Enumeration,
} from "./types.ts";
import {
  alternatives,
  childInt64,
  intersect,
  isEnumeration,
  union,
} from "./types.ts";

// Only these compiler-created references can become identifiers in request metadata.
export class RuntimeRef {
  readonly name: string;

  constructor(name: string) {
    this.name = name;
  }
}

interface ValidationField {
  name: string;
  required: boolean;
  validator: string;
}

const fieldValidator = ({ required, validator }: ValidationField) =>
  required ? `z.nonoptional(${validator})` : `z.optional(${validator})`;

function objectSchema(fields: ValidationField[], additional?: string | false) {
  const properties = fields.map((field) =>
    field.name === "__proto__"
      ? '["__proto__"]: z.unknown()'
      : `[${JSON.stringify(field.name)}]: ${fieldValidator(field)}`
  );

  const method = additional === false ? "strictObject" : "object";
  let object = `z.${method}({${properties.join(",")}})`;

  if (isString(additional)) {
    object = `z.catchall(${object},${additional})`;
  }

  // Zod skips __proto__ in both declared fields and catchall validation.
  const proto = fields.find(({ name }) => name === "__proto__");
  const rule = proto ? fieldValidator(proto) : additional;

  if (isString(rule)) {
    object = `withPrototypeField(${object},${rule},${proto?.required === true})`;
  }

  return `objectSchema(${object})`;
}

function constant(
  { value, int64 }: Extract<TypeExpr, { kind: "literal" }>,
  emit: (expr: TypeExpr) => string
): string {
  const child = (item: JsonValue, key: string | number) => {
    const projected = childInt64(int64, key);

    return emit({
      kind: "literal",
      value: item,
      ...(projected !== undefined && { int64: projected }),
    });
  };

  if (Array.isArray(value)) {
    return `z.tuple([${value.map(child).join(",")}])`;
  }

  if (isRecord(value)) {
    const fields = sortedEntries(value).map(([name, item]) => ({
      name,
      required: true,
      validator: child(item, name),
    }));

    return objectSchema(fields, false);
  }

  if (int64 === "conditional" && isNumber(value)) {
    return `integerLiteral(${value})`;
  }

  return isNumber(value)
    ? `z.pipe(z.transform(JsonNumber.literal), z.literal(${scalarText(value)}))`
    : `z.literal(${JSON.stringify(value)})`;
}

// An integer is a multiple of a fraction iff it is a multiple of the
// numerator of that fraction in lowest terms.
function integerDivisor(value: number) {
  const ratio = jsonDecimalRatio(value);
  let { numerator: divisor, denominator } = ratio;

  while (denominator) {
    [divisor, denominator] = [denominator, divisor % denominator];
  }

  return ratio.numerator / divisor;
}

function check(rule: StringRule | NumberRule, int64: boolean) {
  if (rule.kind === "regex") {
    return `z.regex(new RegExp(${JSON.stringify(rule.value)}, "u"))`;
  }

  const value = "exact" in rule ? `${rule.exact}n` : String(rule.value);

  if (rule.kind === "multipleOf") {
    return int64
      ? `z.multipleOf(${rule.exact ?? integerDivisor(rule.value)}n)`
      : `multipleOf(${value})`;
  }

  return `z.${rule.kind}(${value})`;
}

function arrayValidator(
  {
    prefix,
    item,
    min,
    max,
    itemsDeclared,
  }: Extract<TypeExpr, { kind: "array" }>,
  emit: (expr: TypeExpr) => string
) {
  let validator: string;

  if (prefix.length === 0) {
    validator = `z.array(${emit(item)})`;
  } else {
    const items = prefix.map((element, index) =>
      index < min
        ? `z.nonoptional(${emit(element)})`
        : `z.optional(${emit(element)})`
    );

    // Avoid recursive Zod tuple inference for long, explicit prefixes.
    const types = "[z.ZodMiniType, ...z.ZodMiniType[]]";
    const entries = `[${items.join(",")}]`;

    validator =
      item === "never"
        ? `z.tuple<${types}>(${entries})`
        : `z.tuple<${types},z.ZodMiniType>(${entries},${emit(item)})`;

    if (min < prefix.length) {
      validator = `z.pipe(tuplePrefix(${min},${prefix.length}),${validator})`;
    }
  }

  const checks = [];

  if (min > 0) {
    checks.push(`z.minLength(${min})`);
  }

  if (max !== undefined) {
    checks.push(`z.maxLength(${max})`);
  }

  if (checks.length) {
    validator = `${validator}.check(${checks.join(",")})`;
  }

  const count = itemsDeclared ? true : prefix.length;

  return count === 0 ? validator : `evaluatedItems(${validator}, ${count})`;
}

function dictionary(expr: TypeExpr, { reference }: ValidatorContext) {
  let levels = 0;
  let current = expr;

  while (!isString(current) && current.kind === "object") {
    const { fields, patterns, index, additional } = current;

    if (
      fields.length ||
      patterns ||
      additional === undefined ||
      index !== additional
    ) {
      break;
    }

    levels += 1;
    current = additional;
  }

  return levels > 1
    ? `dictionarySchema(${levels}, ${reference(current)})`
    : undefined;
}

function objectValidator(
  expr: Extract<TypeExpr, { kind: "object" }>,
  emit: (expr: TypeExpr) => string,
  context: ValidatorContext
) {
  const nested = dictionary(expr, context);

  if (nested !== undefined) {
    return nested;
  }

  const { reference, features } = context;

  const fields = expr.fields.map(({ name, required, type }) => ({
    name,
    required,
    validator: name === "__proto__" ? reference(type) : emit(type),
  }));

  if (expr.patterns) {
    if (expr.patterns.length > 1) {
      features.add("sharedInt64");
    }

    const patterns = expr.patterns.map(
      ({ source, type }) =>
        `[propertyPattern(${JSON.stringify(source)}), ${reference(type)}]`
    );

    const fallback =
      expr.additional === undefined ? "" : `,${reference(expr.additional)}`;

    return `patternProperties(${objectSchema(fields)}, [${patterns.join(",")}]${fallback})`;
  }

  const additional =
    expr.additional === undefined ? undefined : reference(expr.additional);

  return objectSchema(fields, additional);
}

function numericValidator(integer: boolean, rules: NumberRule[] = []) {
  const base = integer
    ? "z.number().check(z.refine(Number.isInteger))"
    : "z.number()";

  if (!rules.length) {
    return `JsonNumber.numeric(${integer},${base})`;
  }

  const ordinary = rules.map((rule) => check(rule, false)).join(",");
  const exact = rules.map((rule) => check(rule, true)).join(",");

  return `JsonNumber.numeric(${integer},${base}.check(${ordinary}),z.bigint().check(${exact}))`;
}

function scalarChecks(
  type: TypeExpr,
  constraint: Extract<Constraint, { kind: "number" | "string" }>,
  emit: (expr: TypeExpr) => string,
  reference: ValidatorContext["reference"]
) {
  if (type === "unknown") {
    const base = constraint.kind;

    const validator = reference({ kind: "checked", type: base, constraint });
    const guard = `typeof value !== "${base}" || z.validate(${validator}, input)`;

    const condition =
      constraint.kind === "number"
        ? `typeof value === "bigint" ? z.validate(z.bigint().check(${constraint.rules.map((rule) => check(rule, true)).join(",")}), value) : ${guard}`
        : guard;

    return `z.unknown().check(z.refine(input => {
      const value = JsonNumber.int64(input) ?? JsonNumber.number(input);
      return ${condition};
    }))`;
  }

  const wire = !isString(type) && type.kind === "mapped" ? type.wire : type;

  if (constraint.kind === "number" && wire !== "int64") {
    return numericValidator(wire === "integer", constraint.rules);
  }

  const rules = constraint.rules
    .map((rule) => check(rule, wire === "int64"))
    .join(",");

  return `${emit(type)}.check(${rules})`;
}

function selectedBranch(
  branch: TypeExpr | undefined,
  reference: ValidatorContext["reference"]
) {
  if (branch === undefined) {
    return "undefined";
  }

  let current = branch;

  while (
    !isString(current) &&
    current.kind === "checked" &&
    current.type === "unknown" &&
    current.constraint.kind === "if"
  ) {
    const { condition, consequent, alternative } = current.constraint;

    if (condition === "unknown") {
      current = consequent ?? "unknown";
    } else if (condition === "never") {
      current = alternative;
    } else {
      break;
    }
  }

  return reference(current);
}

function negated(expr: TypeExpr) {
  if (
    !isString(expr) &&
    expr.kind === "checked" &&
    expr.constraint.kind === "not"
  ) {
    return expr.type === "unknown" ? expr.constraint.schema : null;
  }

  return null;
}

// Preserve the outer not so double negation still discards annotations and conversions.
function exclusion(expr: TypeExpr) {
  let current = expr;

  for (;;) {
    const inner = negated(current);
    const next = inner === null ? null : negated(inner);

    if (next === null) {
      return current;
    }

    current = next;
  }
}

// Read the intrinsic size even when a Blob subclass overrides the getter.
export function binaryGuard(max: number) {
  return `(value: unknown) => !(value instanceof Blob) || globalThis.Reflect.get(Blob.prototype, "size", value) <= ${max}`;
}

function conditionalValidator(
  constraint: Extract<Constraint, { kind: "if" }>,
  projection: TypeExpr | undefined,
  { reference, conditionalInteger }: ValidatorContext
) {
  const { condition, consequent, alternative } = constraint;

  const checksConditionalInteger =
    projection === condition &&
    !isString(condition) &&
    condition.kind === "union";

  if (checksConditionalInteger) {
    conditionalInteger();
  }

  return `conditionalSchema(${reference(condition)}, ${selectedBranch(consequent, reference)}, ${selectedBranch(alternative, reference)}${checksConditionalInteger ? ", true" : ""})`;
}

function checked(
  expr: Extract<TypeExpr, { kind: "checked" }>,
  emit: (expr: TypeExpr) => string,
  context: ValidatorContext
) {
  const { reference, features } = context;
  const { constraint, type } = expr;

  if (constraint.kind === "shareRequiredInt64") {
    features.add("sharedInt64");

    return `shareRequiredInt64(${emit(type)})`;
  }

  if (constraint.kind === "propertyNames") {
    return `propertyNames(${reference(constraint.schema)})`;
  }

  if (constraint.kind === "dependent") {
    return `dependentSchema(${JSON.stringify(constraint.name)}, ${reference(constraint.schema)})`;
  }

  if (constraint.kind === "dependentRequired") {
    return `dependentRequired(${JSON.stringify(constraint.name)}, ${JSON.stringify(constraint.required)})`;
  }

  if (constraint.kind === "uniqueItems") {
    return "uniqueItems()";
  }

  if (constraint.kind === "contains") {
    const upper = constraint.max === undefined ? "" : `,${constraint.max}`;

    return `containsItems(${reference(constraint.schema)}, ${constraint.min}${upper})`;
  }

  if (constraint.kind === "unevaluatedItems") {
    features.add("collectItems");

    return `unevaluatedItems(${emit(type)}, ${reference(constraint.schema)})`;
  }

  if (constraint.kind === "if") {
    return conditionalValidator(constraint, expr.projection, context);
  }

  if (constraint.kind === "formBranch") {
    features.add("collectProperties");

    return `formBranch(${emit(type)}, ${JSON.stringify(constraint.id)})`;
  }

  if (constraint.kind === "unevaluatedProperties") {
    features.add("collectProperties");

    const branch =
      constraint.id === undefined ? "" : `,${JSON.stringify(constraint.id)}`;

    return `unevaluatedProperties(${emit(type)}, ${reference(constraint.schema)}${branch})`;
  }

  if (constraint.kind === "binary") {
    return `${emit(type)}.check(z.refine(${binaryGuard(constraint.max)}))`;
  }

  if (constraint.kind === "array") {
    const { min, max } = constraint;
    const upper = max === undefined ? "" : ` && value.length <= ${max}`;

    return `z.unknown().check(z.refine(value => !Array.isArray(value) || (value.length >= ${min}${upper})))`;
  }

  if (constraint.kind === "not") {
    const excluded = reference(exclusion(constraint.schema));

    return `z.pipe(z.unknown().check(z.refine(value => isInt64Probe(value) || !${excluded}.safeParse(JsonNumber.token(value), jsonErrors).success)), ${emit(type)})`;
  }

  return scalarChecks(type, constraint, emit, reference);
}

type Int64Validator = (schema: string) => string;

interface ValidatorContext {
  depth: number;
  paths: Map<string, number>;
  reference: (expr: TypeExpr) => string;
  inclusive: (members: TypeExpr[]) => {
    members: TypeExpr[];
    preferred: string;
  };
  int64: Int64Validator;
  conditionalInteger: () => void;
  features: Set<
    | "int64"
    | "collectProperties"
    | "collectItems"
    | "sharedInt64"
    | "conditionalIntegers"
  >;
}

function referenceOffsets({ depth, paths }: ValidatorContext) {
  const offsets = [...paths].flatMap(([name, path]) =>
    path < depth ? [`[${name}, ${depth - path}]`] : []
  );

  return offsets.length ? `, new Map([${offsets.join(",")}])` : "";
}

function scalar(expr: Extract<TypeExpr, string>, int64: Int64Validator) {
  if (expr === "Blob") {
    return "z.instanceof(Blob)";
  }

  if (expr === "int64") {
    return int64("z.int64()");
  }

  if (expr === "integer" || expr === "number") {
    return numericValidator(expr === "integer");
  }

  return `z.${expr}()`;
}

function layerDepth(kind: Exclude<TypeExpr, string>["kind"]) {
  if (kind === "mapped" || kind === "untyped") {
    return 0;
  }

  if (kind === "array") {
    return 1;
  }

  return kind === "object" ? 2 : 4;
}

function schema(expr: TypeExpr, context: ValidatorContext, depth = 0): string {
  const { int64, paths } = context;

  if (isString(expr)) {
    return scalar(expr, int64);
  }

  // Keep each generated expression small enough for the TypeScript parser.
  // A plain array adds a single call, objects and compositions add several.
  const next = depth + layerDepth(expr.kind);

  context.depth = Math.max(context.depth, next);

  const reference = (part: TypeExpr) => {
    const name = context.reference(part);
    paths.set(name, Math.max(paths.get(name) ?? 4, next));

    return name;
  };

  const emit = (part: TypeExpr) =>
    next >= 64 && !isString(part)
      ? reference(part)
      : schema(part, context, next);

  switch (expr.kind) {
    case "checked": {
      return checked(expr, emit, { ...context, reference });
    }

    case "ref": {
      return reference(expr);
    }

    case "mapped": {
      return emit(expr.wire);
    }

    case "literal": {
      return expr.int64 === true && isNumber(expr.value)
        ? int64(`z.literal(${expr.value}n)`)
        : constant(expr, emit);
    }

    case "array": {
      return arrayValidator(expr, emit);
    }

    case "object": {
      const object = objectValidator(expr, emit, { ...context, reference });

      const ignored = expr.fields
        .filter((field) => field.evaluated === false)
        .map((field) => field.name);

      const skip = ignored.length ? `,${JSON.stringify(ignored)}` : "";

      return `evaluatedProperties(${object}${skip})`;
    }

    case "untyped": {
      return emit(union(alternatives(expr)));
    }

    case "anyOf": {
      const { members, preferred } = context.inclusive(expr.members);
      const [only] = members;

      return members.length === 1 && only !== undefined
        ? emit(only)
        : `anyOfSchema([${members.map(emit).join(",")}]${preferred})`;
    }

    case "union":
    case "oneOf": {
      const members = expr.members.map(emit).join(",");

      return expr.kind === "oneOf"
        ? `JsonNumber.oneOf([${members}])`
        : `z.union([${members}])`;
    }

    case "intersection": {
      return `allOfSchema(${expr.members.map(emit).join(",")})`;
    }

    default: {
      expr satisfies never;
      throw new Error("Unknown validation expression");
    }
  }
}

export type ValidationSite = Media | NodeRef;

export interface ValidationRoot {
  site: ValidationSite;
  direction: Direction;
  expr: TypeExpr;
}

interface Entry {
  ref: RuntimeRef;
  direction: Direction;
}

function enumValidator(
  model: Enumeration,
  name: string | null,
  int64: Int64Validator
) {
  // Type-only unions and inlined const enums have no runtime binding.
  const values =
    name === null
      ? `z.literal([${model.members
          .map((m) =>
            m.int64 === true ? `${m.value}n` : JSON.stringify(m.value)
          )
          .join(",")}])`
      : `z.literal(Object.values(${name}))`;

  const choice = name === null ? values : `z.enum(${name})`;
  let validator = `z.pipe(z.transform(JsonNumber.literal), ${choice})`;

  if (model.members.some((member) => member.int64 === true)) {
    const exact = int64(values);

    const ordinary = model.members.some(
      (member) => isNumber(member.value) && member.int64 !== true
    );

    validator = ordinary
      ? `z.union([${exact}, z.pipe(z.transform(JsonNumber.literal), ${values})])`
      : exact;
  }

  return model.nullable ? `z.nullable(${validator})` : validator;
}

const discriminatorHelper = (name: string) => `
function ${name}<S extends z.ZodMiniType, const N extends string = never, const D extends string | undefined = undefined>(
  schema: S, property: string, entries: readonly (readonly [string, N])[], fallback: D,
) {
  const names = new Map(entries);

  return Object.assign(schema, {
    /** Suggests a generated model name. Use parse or safeParse to validate the value. */
    discriminator(value: unknown): N | D {
      const tag = isRecord(value) ? ownValue(value, property) : undefined;

      return (isString(tag) ? names.get(tag) : undefined) ?? fallback;
    },
  });
}`;

function modelValidator(
  model: TypeBinding,
  ref: RuntimeRef,
  env: TypeEnvironment,
  helper: string
) {
  const { identifier, direction, declaration } = model;
  const validator = `/* @__PURE__ */ modelSchema<Contracts.${identifier}>(${ref.name})`;
  const hint = declaration.discriminator;

  if (!hint) {
    return validator;
  }

  const nameOf = (id: string) => {
    const name = env.identifiers[direction].get(id);

    if (name === undefined) {
      throw new Error("Unbound discriminator target");
    }

    return name;
  };

  const mapping = Array.from(hint.mapping, ([key, id]) => [key, nameOf(id)]);

  const fallback =
    hint.fallback === undefined
      ? "undefined"
      : JSON.stringify(nameOf(hint.fallback));

  return `/* @__PURE__ */ ${helper}(${validator}, ${JSON.stringify(hint.property)}, ${JSON.stringify(mapping)}, ${fallback})`;
}

export function numericLiteralGuards(
  member: TypeExpr,
  resolve: (id: string) => TypeExpr | Enumeration
) {
  type Part = TypeExpr | Enumeration;

  interface Choice {
    literal: boolean;
    competingBranches: TypeExpr[];
  }

  const none: Choice = { literal: false, competingBranches: [] };
  const seen = new Map<Part, Choice>();

  function visit(part: Part): Choice {
    if (isString(part)) {
      return part === "number" || part === "integer" || part === "unknown"
        ? { literal: false, competingBranches: [part] }
        : none;
    }

    const previous = seen.get(part);

    if (previous) {
      return previous;
    }

    seen.set(part, none);

    let result: Choice;

    if (part.kind === "ref") {
      result = visit(resolve(part.id));
    } else if (part.kind === "literal") {
      result = {
        literal: isNumber(part.value) && part.int64 === undefined,
        competingBranches: [],
      };
    } else if (part.kind === "enum") {
      result = {
        literal: part.members.some((m) => isNumber(m.value) && !m.int64),
        competingBranches: [],
      };
    } else if (
      part.kind === "anyOf" ||
      part.kind === "intersection" ||
      (part.kind === "union" &&
        part.members.every((m) => !isString(m) && m.kind === "literal"))
    ) {
      const arms = part.members.map(visit);
      const literal = arms.some((arm) => arm.literal);

      if (part.kind === "intersection") {
        const guard = intersect(
          arms.map((arm) => union(arm.competingBranches))
        );

        result = {
          literal,
          competingBranches: guard === "never" ? [] : [guard],
        };
      } else {
        result = {
          literal,
          competingBranches: [
            ...new Set(arms.flatMap((arm) => arm.competingBranches)),
          ],
        };
      }
    } else if (part.kind === "checked" && part.type === "int64") {
      result = none;
    } else {
      result = { literal: false, competingBranches: [part] };
    }

    seen.set(part, result);

    return result;
  }

  const { literal, competingBranches } = visit(member);

  return literal && !competingBranches.some(isString)
    ? competingBranches
    : undefined;
}

interface ValidatorSource {
  ref: RuntimeRef;
  code: string;
  depth: number;
  offsets: string;
}

function requestValidators(
  inputs: Map<ValidationSite, RuntimeRef>,
  conditional: Set<RuntimeRef>,
  parents: Map<RuntimeRef, Set<RuntimeRef>>,
  unique: ReturnType<typeof allocate>
) {
  for (const ref of conditional) {
    for (const parent of parents.get(ref) ?? []) {
      conditional.add(parent);
    }
  }

  const requests = new Map<RuntimeRef, RuntimeRef>();

  for (const [site, ref] of inputs) {
    if (!conditional.has(ref)) {
      continue;
    }

    const request =
      requests.get(ref) ?? new RuntimeRef(unique(`${ref.name}Request`));

    requests.set(ref, request);
    inputs.set(site, request);
  }

  return requests;
}

function validatorDeclarations(
  validators: ValidatorSource[],
  exposed: Set<RuntimeRef>,
  requests: Map<RuntimeRef, RuntimeRef>,
  unique: ReturnType<typeof allocate>
) {
  const declarations: string[] = [];

  for (const { ref, code, depth, offsets } of validators) {
    const request = requests.get(ref);

    if (request) {
      const shared = unique(`${ref.name}Schema`);
      const create = unique(`${ref.name}Validator`);
      declarations.push(
        `let ${shared}: z.ZodMiniType | undefined;`,
        `function ${create}(target: z.ZodMiniType | "request"): z.ZodMiniType {
          ${shared} ??= ${code};
          return boundedSchema(${shared}, ${depth}, target${offsets});
        }`,
        `export const ${ref.name} = /* @__PURE__ */ z.lazy((): z.ZodMiniType => ${create}(${ref.name}));`,
        `export const ${request.name} = /* @__PURE__ */ z.lazy(() => ${create}("request"));`
      );
      continue;
    }

    const prefix = exposed.has(ref) ? "export " : "";
    declarations.push(
      `${prefix}const ${ref.name} = /* @__PURE__ */ z.lazy((): z.ZodMiniType => boundedSchema(${code}, ${depth}, ${ref.name}${offsets}));`
    );
  }

  return declarations;
}

export function emitValidators(
  roots: ValidationRoot[],
  env: TypeEnvironment,
  client: boolean,
  reserved: readonly string[]
) {
  const refs = {
    input: new Map<ValidationSite, RuntimeRef>(),
    output: new Map<ValidationSite, RuntimeRef>(),
  };

  const lookup = (site: ValidationSite, direction: Direction) =>
    refs[direction].get(site);

  const named = new Map<string, string>();

  if (!client || (!roots.length && !env.models.length)) {
    return { imports: [], source: "", lookup, named };
  }

  const models = new Map(env.models.map((model) => [model.identifier, model]));

  const unique = allocate([...reserved, ...models.keys()]);

  const entries = new Map<TypeExpr | TypeBinding, Entry>();
  const enums: string[] = [];

  function enumImport({ enumStyle, identifier }: TypeBinding) {
    if (enumStyle === "union" || enumStyle === "const-enum") {
      return null;
    }

    const alias = unique(`enum${enums.length}`);
    enums.push(`${identifier} as ${alias}`);

    return alias;
  }

  function binding(id: string, direction: Direction) {
    const name = env.identifiers[direction].get(id);
    const model = name === undefined ? undefined : models.get(name);

    if (!model) {
      throw new Error("Unbound validation reference");
    }

    return model;
  }

  function resolve(expr: TypeExpr, direction: Direction) {
    return !isString(expr) && expr.kind === "ref"
      ? binding(expr.id, direction)
      : expr;
  }

  function inclusiveBranches(
    members: TypeExpr[],
    direction: Direction,
    reference: (part: TypeExpr) => string
  ) {
    const seen = new Map<TypeBinding, number>();
    const selected: TypeExpr[] = [];

    function visit(part: TypeExpr): number {
      const start = seen.size;
      const target = resolve(part, direction);
      let model: TypeExpr | Enumeration = part;

      if (!isString(target) && "declaration" in target) {
        const previous = seen.get(target);

        if (previous !== undefined) {
          return previous;
        }

        seen.set(target, start);
        model = target.declaration[direction];
      }

      const offset = selected.length;
      let earliest = start;

      if (!isString(model) && model.kind === "ref") {
        earliest = Math.min(earliest, visit(model));
      } else if (!isString(model) && model.kind === "anyOf") {
        for (const branch of model.members) {
          earliest = Math.min(earliest, visit(branch));
        }
      }

      const hasNoEarlierReferences = earliest === start;

      if (hasNoEarlierReferences) {
        selected.length = offset;
        selected.push(part);
      }

      return earliest;
    }

    for (const member of members) {
      visit(member);
    }

    const declaration = (id: string) =>
      binding(id, direction).declaration[direction];

    const literals = selected.flatMap((member, index) => {
      const guards = numericLiteralGuards(member, declaration);

      if (!guards) {
        return [];
      }

      return [`${index}:[${guards.map(reference).join(",")}]`];
    });

    return {
      members: selected,
      preferred: literals.length ? `, {${literals.join(",")}}` : "",
    };
  }

  function register(target: TypeExpr | TypeBinding, direction: Direction) {
    const existing = entries.get(target);

    if (existing) {
      return existing.ref;
    }

    const ref = new RuntimeRef(unique(`v${entries.size}`));
    entries.set(target, { direction, ref });

    return ref;
  }

  const helper = unique("withDiscriminator");

  for (const model of env.models) {
    const ref = register(model, model.direction);
    named.set(model.identifier, modelValidator(model, ref, env, helper));
  }

  for (const { site, direction, expr } of roots) {
    if (!refs[direction].has(site)) {
      refs[direction].set(site, register(resolve(expr, direction), direction));
    }
  }

  const exposed = new Set([...refs.input.values(), ...refs.output.values()]);
  const validators: ValidatorSource[] = [];
  const conditional = new Set<RuntimeRef>();
  const parents = new Map<RuntimeRef, Set<RuntimeRef>>();
  const features: ValidatorContext["features"] = new Set();

  const int64: Int64Validator = (validator) => {
    features.add("int64");

    return `z.pipe(z.transform(JsonNumber.int64), ${validator})`;
  };

  // Direct references let bundlers drop unrelated schemas. Lazy callbacks defer cycles.
  for (const [target, { ref, direction }] of entries) {
    const reference = (part: TypeExpr) => {
      const child = register(resolve(part, direction), direction);
      const users = parents.get(child) ?? new Set<RuntimeRef>();
      users.add(ref);
      parents.set(child, users);

      return child.name;
    };

    const context = {
      depth: 4,
      paths: new Map<string, number>(),
      reference,
      int64,
      features,
      conditionalInteger() {
        conditional.add(ref);
        features.add("conditionalIntegers");
      },
      inclusive: (members: TypeExpr[]) =>
        inclusiveBranches(members, direction, reference),
    };

    let code: string;

    if (!isString(target) && "declaration" in target) {
      const model = target.declaration[direction];

      code = isEnumeration(model)
        ? enumValidator(model, enumImport(target), int64)
        : schema(model, context);
    } else {
      code = schema(target, context);
    }

    validators.push({
      ref,
      code,
      depth: context.depth,
      offsets: referenceOffsets(context),
    });
  }

  const requests = requestValidators(refs.input, conditional, parents, unique);

  const declarations = validatorDeclarations(
    validators,
    exposed,
    requests,
    unique
  );

  if (env.models.some(({ declaration }) => declaration.discriminator)) {
    declarations.unshift(discriminatorHelper(helper));
  }

  const imports: string[] = [];

  if (enums.length) {
    imports.push(`import { ${enums.join(", ")} } from "./contracts.ts";`);
  }

  for (const feature of features) {
    declarations.unshift(`validation.${feature} = true;`);
  }

  return { lookup, named, imports, source: declarations.join("\n") };
}
