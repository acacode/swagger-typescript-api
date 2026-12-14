import { isNumber, isRecord, isString } from "../input/values.ts";
import type { Direction, JsonValue, NodeRef } from "../ir.ts";
import type { Binding, Bindings } from "./names.ts";
import { allocate, sortedEntries } from "./names.ts";
import type { NumberRule, StringRule, Expr, Enumeration } from "./types.ts";
import { isEnumeration } from "./types.ts";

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

function objectSchema(fields: ValidationField[], additional?: string | false) {
  const properties = fields.map(({ name, required, validator }) => {
    if (name === "__proto__") {
      return '["__proto__"]: z.unknown()';
    }

    const value = required ? validator : `z.optional(${validator})`;

    return `[${JSON.stringify(name)}]: ${value}`;
  });

  const method = additional === false ? "strictObject" : "object";
  let object = `z.${method}({${properties.join(",")}})`;

  if (isString(additional)) {
    object = `z.catchall(${object},${additional})`;
  }

  // Zod skips __proto__ in both declared fields and catchall validation.
  const proto = fields.find(({ name }) => name === "__proto__");
  const rule = proto?.validator ?? additional;

  const inherited = fields.some(({ name }) =>
    Object.hasOwn(Object.prototype, name)
  );

  const input = inherited
    ? "z.transform(value => isRecord(value) && !(value instanceof JsonNumber) ? { __proto__: null, ...value } : JsonNumber.number(value))"
    : "z.transform(JsonNumber.number)";

  if (isString(rule)) {
    object = `withPrototypeField(${object},${rule},${proto?.required === true})`;
  }

  return `z.pipe(${input}, ${object})`;
}

function constant(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `z.tuple([${value.map(constant).join(",")}])`;
  }

  if (isRecord(value)) {
    const fields = sortedEntries(value).map(([name, child]) => ({
      name,
      required: true,
      validator: constant(child),
    }));

    return objectSchema(fields, false);
  }

  const literal = `z.literal(${JSON.stringify(value)})`;

  return isNumber(value)
    ? `z.pipe(z.transform(JsonNumber.number), ${literal})`
    : literal;
}

// An integer is a multiple of a fraction iff it is a multiple of the
// numerator of that fraction in lowest terms.
function integerDivisor(value: number) {
  if (Number.isInteger(value)) {
    return BigInt(value);
  }

  const [decimal = "", exponent = "0"] = String(value).split("e");
  const [whole = "", fraction = ""] = decimal.split(".");
  const numerator = BigInt(whole + fraction);
  let divisor = numerator;
  let denominator = 10n ** BigInt(fraction.length - Number(exponent));

  while (denominator) {
    [divisor, denominator] = [denominator, divisor % denominator];
  }

  return numerator / divisor;
}

function check(rule: StringRule | NumberRule, int64: boolean) {
  if (rule.kind === "regex") {
    return `z.regex(new RegExp(${JSON.stringify(rule.value)}, "u"))`;
  }

  if (int64 && rule.kind === "multipleOf") {
    return `z.multipleOf(${integerDivisor(rule.value)}n)`;
  }

  return `z.${rule.kind}(${rule.value})`;
}

function arrayValidator(
  { prefix, item, min, max }: Extract<Expr, { kind: "array" }>,
  emit: (expr: Expr) => string
) {
  let validator: string;

  if (prefix.length === 0) {
    validator = `z.array(${emit(item)})`;
  } else {
    // A tuple with a rest validator can pad absent positions with undefined.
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
  }

  const checks = [];

  if (min > 0) {
    checks.push(`z.minLength(${min})`);
  }

  if (max !== undefined) {
    checks.push(`z.maxLength(${max})`);
  }

  return checks.length ? `${validator}.check(${checks.join(",")})` : validator;
}

function objectValidator(
  expr: Extract<Expr, { kind: "object" }>,
  emit: (expr: Expr) => string,
  reference: (expr: Expr) => string
) {
  const fields = expr.fields.map(({ name, required, type }) => ({
    name,
    required,
    validator: name === "__proto__" ? reference(type) : emit(type),
  }));

  // Zod intersections can discard strictObject's unknown-key issues. A lazy
  // never catchall rejects each extra value in the branch that forbids it.
  const additional =
    expr.additional === undefined || expr.additional === "unknown"
      ? undefined
      : reference(expr.additional);

  return objectSchema(fields, additional);
}

function checked(
  expr: Extract<Expr, { kind: "checked" }>,
  emit: (expr: Expr) => string,
  reference: (expr: Expr) => string
) {
  const { constraint, type } = expr;

  if (constraint.kind === "array") {
    const { min, max } = constraint;
    const upper = max === undefined ? "" : ` && value.length <= ${max}`;

    return `z.unknown().check(z.refine(value => !Array.isArray(value) || (value.length >= ${min}${upper})))`;
  }

  if ("schema" in constraint) {
    if (constraint.kind === "wire") {
      return emit(constraint.schema);
    }

    const excluded = reference(constraint.schema);

    return `z.pipe(z.unknown().check(z.refine(value => !${excluded}.safeParse(JsonNumber.token(value)).success)), ${emit(type)})`;
  }

  const int64 =
    type === "int64" ||
    (!isString(type) && type.kind === "mapped" && type.wire === "int64");

  const rules = constraint.rules.map((rule) => check(rule, int64)).join(",");

  if (type === "unknown") {
    const base = constraint.kind;

    const validator = reference({ kind: "checked", type: base, constraint });
    const guard = `typeof value !== "${base}" || ${validator}.safeParse(value).success`;

    const condition =
      constraint.kind === "number"
        ? `typeof value === "bigint" ? z.bigint().check(${constraint.rules.map((rule) => check(rule, true)).join(",")}).safeParse(value).success : ${guard}`
        : guard;

    return `z.transform(JsonNumber.number).check(z.refine(value => ${condition}))`;
  }

  return `${emit(type)}.check(${rules})`;
}

// Bounds can sit in a nested allOf or in a separate component. Such branches
// validate the result without contributing a second copy of the raw array.
function checksOnly(
  expr: Expr | Enumeration,
  isCheck: (part: Expr) => boolean
): boolean {
  if (isString(expr)) {
    return expr === "unknown";
  }

  switch (expr.kind) {
    case "checked": {
      return expr.type === "unknown";
    }

    case "array": {
      return (
        expr.prefix.length === 0 && (expr.item === "unknown" || expr.max === 0)
      );
    }

    case "literal": {
      return expr.value === null;
    }

    case "intersection":
    case "union":
    case "oneOf": {
      return expr.members.every(isCheck);
    }

    case "ref": {
      return isCheck(expr);
    }

    case "enum":
    case "mapped":
    case "object": {
      return false;
    }

    default: {
      expr satisfies never;
      throw new Error("Unknown validation expression");
    }
  }
}

function intersection(
  members: Expr[],
  emit: (expr: Expr) => string,
  isCheck: (expr: Expr) => boolean
) {
  let combined = "";
  const checks: Expr[] = [];

  for (const member of members) {
    if (isCheck(member)) {
      checks.push(member);
      continue;
    }

    const part = emit(member);
    combined = combined ? `z.intersection(${combined},${part})` : part;
  }

  // Validate constraints on the resolved value. Zod cannot merge a transformed
  // bigint with the original number returned by an untyped sibling.
  for (const constraint of checks) {
    const part = emit(constraint);
    combined = combined
      ? `${combined}.check(z.refine(value => ${part}.safeParse(value).success))`
      : part;
  }

  return combined || "z.unknown()";
}

type Int64Validator = (schema: string) => string;

interface ValidatorContext {
  reference: (expr: Expr) => string;
  isCheck: (expr: Expr) => boolean;
  int64: Int64Validator;
}

function scalar(expr: Extract<Expr, string>, int64: Int64Validator) {
  if (expr === "Blob") {
    return "z.instanceof(Blob)";
  }

  if (expr === "int64") {
    return int64("z.int64()");
  }

  if (expr === "integer" || expr === "number") {
    const base = "z.pipe(z.transform(JsonNumber.number), z.number())";

    return expr === "integer"
      ? `${base}.check(z.refine(Number.isInteger))`
      : base;
  }

  return `z.${expr}()`;
}

function schema(expr: Expr, context: ValidatorContext): string {
  const { reference, int64, isCheck } = context;

  if (isString(expr)) {
    return scalar(expr, int64);
  }

  const emit = (part: Expr) => schema(part, context);

  switch (expr.kind) {
    case "checked": {
      return checked(expr, emit, reference);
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
        : constant(expr.value);
    }

    case "array": {
      return arrayValidator(expr, emit);
    }

    case "object": {
      return objectValidator(expr, emit, reference);
    }

    case "union":
    case "oneOf": {
      const members = expr.members.map(emit).join(",");

      return expr.kind === "oneOf"
        ? `z.pipe(z.transform(JsonNumber.token), z.xor([${members}]))`
        : `z.union([${members}])`;
    }

    case "intersection": {
      return intersection(expr.members, emit, isCheck);
    }

    default: {
      expr satisfies never;
      throw new Error("Unknown validation expression");
    }
  }
}

export interface ValidationRoot {
  node: NodeRef;
  direction: Direction;
  expr: Expr;
}

export type ValidatorLookup = (
  node: NodeRef,
  direction: Direction
) => RuntimeRef | undefined;

interface Entry {
  ref: RuntimeRef;
  direction: Direction;
}

function enumValidator(
  model: Enumeration,
  name: string,
  int64: Int64Validator
) {
  const validator = model.members.some((member) => member.int64 === true)
    ? int64(`z.literal(Object.values(${name}))`)
    : `z.pipe(z.transform(JsonNumber.number), z.enum(${name}))`;

  return model.nullable ? `z.nullable(${validator})` : validator;
}

export function emitValidators(
  roots: ValidationRoot[],
  bindings: Bindings,
  client: boolean,
  reserved: readonly string[]
) {
  const refs = {
    input: new Map<NodeRef, RuntimeRef>(),
    output: new Map<NodeRef, RuntimeRef>(),
  };

  const lookup: ValidatorLookup = (node, direction) =>
    refs[direction].get(node);

  const named = new Map<string, RuntimeRef>();

  if (!client || (!roots.length && !bindings.models.length)) {
    return { imports: [], source: "", lookup, named };
  }

  const models = new Map(
    bindings.models.map((model) => [model.identifier, model])
  );

  const unique = allocate([...reserved, ...models.keys()]);

  const entries = new Map<Expr | Binding, Entry>();
  const enums = new Set<string>();

  // The same bound model shares a validator across input and output.
  function resolve(expr: Expr, direction: Direction) {
    if (isString(expr) || expr.kind !== "ref") {
      return expr;
    }

    const name = bindings.identifiers[direction].get(expr.id);
    const model = name === undefined ? undefined : models.get(name);

    if (!model) {
      throw new Error("Unbound validation reference");
    }

    return model;
  }

  function register(target: Expr | Binding, direction: Direction) {
    const existing = entries.get(target);

    if (existing) {
      return existing.ref;
    }

    const ref = new RuntimeRef(unique(`v${entries.size}`));
    entries.set(target, { direction, ref });

    return ref;
  }

  for (const model of bindings.models) {
    named.set(model.identifier, register(model, model.direction));
  }

  for (const { node, direction, expr } of roots) {
    // Several operations can share one parameter or response component.
    if (!refs[direction].has(node)) {
      refs[direction].set(node, register(resolve(expr, direction), direction));
    }
  }

  const exposed = new Set([...refs.input.values(), ...refs.output.values()]);
  const declarations: string[] = [];
  let preserveIntegers = false;

  const int64: Int64Validator = (validator) => {
    preserveIntegers = true;

    return `z.pipe(z.transform(JsonNumber.int64), ${validator})`;
  };

  const refinements = new Map<Binding, boolean>();

  // Direct references let bundlers drop unrelated schemas. Lazy callbacks defer cycles.
  for (const [target, { ref, direction }] of entries) {
    const reference = (part: Expr) =>
      register(resolve(part, direction), direction).name;

    const isCheck = (part: Expr): boolean => {
      const resolved = resolve(part, direction);

      if (isString(resolved) || !("declaration" in resolved)) {
        return checksOnly(resolved, isCheck);
      }

      const result =
        refinements.get(resolved) ??
        checksOnly(resolved.declaration[direction], isCheck);

      refinements.set(resolved, result);

      return result;
    };

    const context = { reference, int64, isCheck };
    let code: string;

    if (!isString(target) && "declaration" in target) {
      const model = target.declaration[direction];

      if (isEnumeration(model)) {
        enums.add(target.identifier);

        code = enumValidator(model, target.identifier, int64);
      } else {
        code = schema(model, context);
      }
    } else {
      code = schema(target, context);
    }

    const prefix = exposed.has(ref) ? "export " : "";
    declarations.push(
      `${prefix}const ${ref.name} = /* @__PURE__ */ z.lazy((): z.ZodMiniType => ${code});`
    );
  }

  const imports: string[] = [];

  if (enums.size) {
    imports.push(`import { ${[...enums].join(", ")} } from "./contracts.ts";`);
  }

  if (preserveIntegers) {
    declarations.unshift("JsonNumber.options.int64 = true;");
  }

  return { lookup, named, imports, source: declarations.join("\n") };
}
