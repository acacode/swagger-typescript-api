import { IntegerBranch } from "./integer-choices.ts";
import type { IntegerPath } from "./integer-choices.ts";
import { isOrdered, matchingParts, propertyPattern } from "./media.ts";
import {
  multipartFile,
  multipartJson,
  multipartMembers,
  orderedMembers,
  unrestrictedPart,
} from "./request.ts";
import type { FormCapture, MultipartField } from "./request.ts";
import type {
  DecodedBody,
  MultipartDescriptor,
  Part,
  PatternSource,
} from "./types.ts";
import {
  decimalInteger,
  duplicateItem,
  exactIntegerToken,
  isBigInt,
  isContainer,
  isIntegerToken,
  isJsonObject,
  isMultiple,
  isNumber,
  isRecord,
  isString,
  jsonDecimalRatio,
  objectEvaluation,
  ownValue,
  readJson,
  wireNumber,
} from "./validation.ts";

// The transport shares these bindings with the schema backend. In a plain
// client only output fields with a different wire representation need a codec.
/** @public */
export const jsonErrors: Parameters<RuntimeValidator["safeParse"]>[1] = null;

/** @public */
export const validation = { int64: false, decimals: false, formInt64: false };

/** @public */
export const parseRequestJson = (text: string) =>
  readJson(text, validation.formInt64, true);

/** @public */
export class JsonNumber {
  readonly value: number;
  readonly source: string;

  constructor(value: number, source: string) {
    this.value = value;
    this.source = source;
  }
}

type TagValue = string | number | boolean | null;

export interface IntegerPlan {
  kind?:
    | "choice"
    | "array"
    | "object"
    | "untyped"
    | "integer"
    | "number"
    | "boolean"
    | "blob"
    | "string";
  integer?: true | readonly number[];
  allowed?: readonly TagValue[];
  literals?: Readonly<Record<number, readonly number[]>>;
  fallback?: true;
  condition?: number;
  numeric?: readonly (readonly [
    "gt" | "gte" | "lt" | "lte" | "multipleOf",
    number | string,
  ])[];
  fields?: readonly (readonly [name: string, child: number, required?: true])[];
  patterns?: readonly (readonly [PatternSource, number])[];
  min?: number;
  max?: number;
  item?: number;
  alternatives?: readonly number[];
  apply?: number;
  keys?: ReadonlySet<string>;
}

export interface BranchPlan<Guard = BranchGuard> extends IntegerPlan {
  guard?: Guard;
  exclusive?: true;
  collect?: true;
  branch?: string;
  ignored?: true | readonly string[];
}

type Conversion =
  | { success: true; data: unknown; error?: never }
  | { success: false; error: unknown; data?: never };

/** @public */
export interface RuntimeValidator {
  safeParse(value: DecodedBody["data"], options?: null): Conversion;
  parse(value: DecodedBody["data"]): DecodedBody["data"];
}

function integerValue(value: DecodedBody["data"]) {
  if (value instanceof JsonNumber) {
    const exact = decimalInteger(value.source, 19);

    if (exact !== null) {
      return exact;
    }
  }

  return isNumber(value) && Number.isSafeInteger(value) ? BigInt(value) : value;
}

type Plans = Readonly<Record<number, IntegerPlan>>;

type Match = (
  index: number,
  value: DecodedBody["data"],
  selected?: Set<string>,
  evaluated?: Set<string>
) => boolean;

function matchesNumber(
  rules: NonNullable<IntegerPlan["numeric"]>,
  value: DecodedBody["data"]
) {
  const number =
    value instanceof JsonNumber
      ? (decimalInteger(value.source, 309) ?? value.value)
      : value;

  if (!isNumber(number) && !isBigInt(number)) {
    return true;
  }

  return rules.every(([kind, raw]) => {
    const limit = isString(raw) ? BigInt(raw) : raw;

    switch (kind) {
      case "gt": {
        return number > limit;
      }

      case "gte": {
        return number >= limit;
      }

      case "lt": {
        return number < limit;
      }

      case "lte": {
        return number <= limit;
      }

      case "multipleOf": {
        return isMultiple(number, jsonDecimalRatio(limit));
      }

      default: {
        kind satisfies never;
        throw new Error("Unknown number constraint");
      }
    }
  });
}

function matchesPlan(plan: IntegerPlan, value: DecodedBody["data"]) {
  if (plan.allowed) {
    if (value instanceof JsonNumber) {
      return (
        plan.allowed.includes(value.value) &&
        exactIntegerToken(value.value, value.source)
      );
    }

    if (isBigInt(value)) {
      return plan.allowed.some(
        (candidate) =>
          isNumber(candidate) &&
          Number.isInteger(candidate) &&
          BigInt(candidate) === value
      );
    }

    const allowed: readonly unknown[] = plan.allowed;

    return allowed.includes(value);
  }

  if (plan.kind === "array") {
    return Array.isArray(value);
  }

  if (plan.kind === "object") {
    return isJsonObject(value);
  }

  if (plan.kind === "blob") {
    return value instanceof Blob;
  }

  if (plan.kind === "number" || plan.kind === "integer") {
    if (isNumber(value)) {
      return plan.kind === "number" || Number.isInteger(value);
    }

    return value instanceof JsonNumber
      ? plan.kind === "number" || isIntegerToken(value.source)
      : isBigInt(value);
  }

  if (plan.kind === "boolean") {
    return value === true || value === false;
  }

  return plan.kind !== "string" || isString(value);
}

function childPlans(selected: IntegerPlan[], key: string) {
  const children = new Set<number>();

  for (const plan of selected) {
    const fieldWithPatterns = plan.fields?.find(([name]) => name === key);

    if (fieldWithPatterns) {
      children.add(fieldWithPatterns[1]);
      continue;
    }

    let matched = false;

    for (const [pattern, child] of plan.patterns ?? []) {
      if (propertyPattern(pattern).test(key)) {
        matched = true;
        children.add(child);
      }
    }

    if (!matched && plan.item !== undefined && plan.keys?.has(key) !== false) {
      children.add(plan.item);
    }
  }

  return children;
}

type BranchCheck = Generator<
  [
    index: number,
    value: DecodedBody["data"],
    evaluated?: Set<string> | undefined,
  ],
  boolean,
  boolean
>;

type BranchGuard = (
  value: DecodedBody["data"],
  evaluated?: Set<string>,
  selected?: Set<string>
) => BranchCheck | boolean;

/** @public */
export function guardString({
  minLength = 0,
  maxLength = Infinity,
  regex,
}: {
  minLength?: number;
  maxLength?: number;
  regex?: string;
}): BranchGuard {
  const pattern = regex === undefined ? undefined : new RegExp(regex, "u");

  return (value) => {
    if (!isString(value)) {
      return true;
    }

    if (minLength || maxLength !== Infinity) {
      const length = value.match(/./gsu)?.length ?? 0;

      if (length < minLength || length > maxLength) {
        return false;
      }
    }

    return !pattern || pattern.test(value);
  };
}

/** @public */
export const guardUnique: BranchGuard = (value) =>
  !Array.isArray(value) || !duplicateItem(value);

/** @public */
export function guardNot(schema: number): BranchGuard {
  return function* excluded(value) {
    return !(yield [schema, value]);
  };
}

/** @public */
export function guardRequired(name: string, required: string[]): BranchGuard {
  return (value) =>
    !isJsonObject(value) ||
    !Object.hasOwn(value, name) ||
    required.every((key) => Object.hasOwn(value, key));
}

/** @public */
export function guardNames(schema: number): BranchGuard {
  return function* names(value) {
    return !isJsonObject(value) || (yield [schema, Object.keys(value)]);
  };
}

/** @public */
export function guardContains(
  schema: number,
  min: number,
  max = Infinity
): BranchGuard {
  return function* contains(value, evaluated, selected) {
    if (!Array.isArray(value)) {
      return true;
    }

    let count = 0;

    for (const [index, item] of value.entries()) {
      if (yield [schema, item]) {
        evaluated?.add(String(index));
        selected?.add(String(index));
        count += 1;
      }
    }

    return count >= min && count <= max;
  };
}

/** @public */
export function guardRemaining(
  schema: number,
  kind: "unevaluatedItems" | "unevaluatedProperties"
): BranchGuard {
  const applies = kind === "unevaluatedItems" ? Array.isArray : isJsonObject;

  return function* remaining(value, evaluated, selected) {
    if (!applies(value)) {
      return true;
    }

    for (const key of Object.keys(value)) {
      if (evaluated?.has(key) !== true) {
        if (!(yield [schema, ownValue(value, key)])) {
          return false;
        }

        selected?.add(key);
      }

      evaluated?.add(key);
    }

    return true;
  };
}

function* matchesFields(
  plan: BranchPlan,
  value: DecodedBody["data"],
  evaluated?: Set<string>
): BranchCheck {
  if (!plan.fields || !isContainer(value)) {
    return true;
  }

  for (const [key, , required] of plan.fields) {
    if (required && !Object.hasOwn(value, key)) {
      return false;
    }
  }

  for (const key of Object.keys(value)) {
    for (const child of childPlans([plan], key)) {
      if (!(yield [child, ownValue(value, key)])) {
        return false;
      }

      if (
        evaluated &&
        plan.ignored !== true &&
        plan.ignored?.includes(key) !== true
      ) {
        evaluated.add(key);
      }
    }
  }

  return true;
}

function* matchesChoice(
  members: readonly number[],
  value: DecodedBody["data"],
  exclusive = false,
  evaluated?: Set<string>
): BranchCheck {
  let matched = false;

  for (const child of members) {
    if (yield [child, value, evaluated]) {
      if (exclusive && matched) {
        return false;
      }

      if (!exclusive && !evaluated) {
        return true;
      }

      matched = true;
    }
  }

  return matched;
}

function* matchesChildren(
  plan: BranchPlan,
  value: DecodedBody["data"],
  evaluated?: Set<string>
): BranchCheck {
  const members = plan.alternatives;

  if (!members) {
    return yield* matchesFields(plan, value, evaluated);
  }

  if (plan.kind === "untyped") {
    const [number, array, object, text] = members;

    if (isString(value)) {
      return text === undefined || (yield [text, value]);
    }

    if (value instanceof JsonNumber || isNumber(value) || isBigInt(value)) {
      return number === undefined || (yield [number, value]);
    }

    const child = Array.isArray(value) ? array : object;

    return (
      !isContainer(value) ||
      child === undefined ||
      (yield [child, value, evaluated])
    );
  }

  if (plan.kind === "choice") {
    if (plan.condition !== undefined) {
      const selected = (yield [plan.condition, value, evaluated])
        ? members[0]
        : members[1];

      return selected === undefined || (yield [selected, value, evaluated]);
    }

    return yield* matchesChoice(members, value, plan.exclusive, evaluated);
  }

  for (const child of members) {
    if (!(yield [child, value, evaluated])) {
      return false;
    }
  }

  return true;
}

function matchesBounds(plan: IntegerPlan, value: DecodedBody["data"]) {
  if (Array.isArray(value)) {
    const { min = 0, max = Infinity } = plan;

    return value.length >= min && value.length <= max;
  }

  return !plan.numeric || matchesNumber(plan.numeric, value);
}

function includeKeys(
  target: Set<string> | undefined,
  source: Set<string> | boolean | "visiting"
) {
  if (target && source instanceof Set) {
    for (const key of source) {
      target.add(key);
    }
  }

  return source !== false;
}

/** @public */
export function branchMatcher(
  plans: Readonly<Record<number, BranchPlan>>
): Match {
  type Matches = Map<number, boolean | "visiting" | Set<string>>;

  const results = new Map<DecodedBody["data"], Matches>();

  function* check(
    index: number,
    value: DecodedBody["data"],
    evaluated?: Set<string>,
    selected?: Set<string>
  ): BranchCheck {
    const plan = plans[index];

    if (!plan) {
      return true;
    }

    if (!matchesBounds(plan, value) || !matchesPlan(plan, value)) {
      return false;
    }

    if (!plan.alternatives && !plan.fields) {
      return true;
    }

    const cache: Matches = results.get(value) ?? new Map();
    const known = cache.get(index);

    if (!selected && known !== undefined && (known !== true || !evaluated)) {
      return includeKeys(evaluated, known);
    }

    results.set(value, cache);
    cache.set(index, "visiting");

    // Failed branches cannot contribute annotations to unevaluated keys.
    const keys = evaluated || plan.collect ? new Set<string>() : undefined;
    let result = yield* matchesChildren(plan, value, keys);

    if (result && plan.guard) {
      const guard = plan.guard(value, keys, selected);
      result = isRecord(guard) ? yield* guard : guard;
    }

    const entry = result && keys ? keys : result;
    cache.set(index, entry);

    return includeKeys(evaluated, entry);
  }

  return (index, value, selected, evaluated) => {
    const checks = [check(index, value, evaluated, selected)];
    let result = false;

    for (let top = checks.at(-1); top; top = checks.at(-1)) {
      const step = top.next(result);

      if (step.done === true) {
        checks.pop();
        result = step.value;
      } else {
        checks.push(check(...step.value));
      }
    }

    return result;
  };
}

function matchingMembers(
  plan: IntegerPlan,
  value: DecodedBody["data"],
  matches: Match | undefined
) {
  const members = plan.alternatives ?? [];

  if (plan.kind !== "choice" || !matches) {
    return members;
  }

  if (plan.condition !== undefined) {
    return matches(plan.condition, value)
      ? members.slice(0, 1)
      : members.slice(1);
  }

  return members.filter((child) => matches(child, value));
}

const repeats = (part: Part) =>
  part.repeated === true || part.repeated === "optional";

const submittedFields = (fields: MultipartField[]) =>
  Object.fromEntries(fields.filter(([, value]) => value !== undefined));

function captureForm(
  fields: MultipartField[],
  ...forms: MultipartDescriptor[]
) {
  const descriptors = forms.flatMap((form) => [form, ...(form.branches ?? [])]);

  function projectPart(
    field: MultipartField,
    parts: Part[]
  ): MultipartField[1] {
    const [, value] = field;

    if (value instanceof Blob) {
      field.file ??= multipartFile(field);

      return field.file;
    }

    if (!isJsonObject(value) && !Array.isArray(value)) {
      return value;
    }

    const nested = parts.flatMap((part) => part.nested ?? []);

    if (nested.length) {
      if (Array.isArray(value)) {
        const ordered = nested.filter(isOrdered);

        return orderedMembers(field).map((member, index) => {
          const positions = ordered.flatMap(
            (plan) => plan.prefix[index] ?? plan.tail ?? []
          );

          if (positions[0]?.name !== undefined && isJsonObject(member[1])) {
            const [child] = multipartMembers(member);

            if (child) {
              const [name] = child;
              const matching = positions.filter((part) => part.name === name);

              return { [name]: projectPart(child, matching) };
            }
          }

          return projectPart(member, positions);
        });
      }

      const named = nested.filter((plan) => !isOrdered(plan));

      return { ...captureForm(multipartMembers(field), ...named) };
    }

    const styled = parts.some(
      ({ style, itemStyle, itemStyles }) =>
        (style ?? itemStyle ?? itemStyles) !== undefined
    );

    if (styled) {
      const members = multipartMembers(field);

      return Array.isArray(value)
        ? members.map(([, member]) => member)
        : submittedFields(members);
    }

    return parts.some((part) => part.kind === "json" || part.kind === "choice")
      ? multipartJson(field).value
      : value;
  }

  function read(field: MultipartField) {
    const [name, value] = field;

    const parts = descriptors.flatMap((descriptor) => [
      ...(ownValue(descriptor.overrides, name) ??
        matchingParts(descriptor, name)),
    ]);

    if (!Array.isArray(value)) {
      return projectPart(field, parts);
    }

    const repeated = parts.filter(repeats);

    if (!repeated.length) {
      for (const form of forms) {
        const fallback = unrestrictedPart(form, name, true);

        if (fallback) {
          repeated.push(fallback);
        }
      }
    }

    return repeated.length
      ? multipartMembers(field).map((member) => projectPart(member, repeated))
      : projectPart(field, parts);
  }

  const input = submittedFields(fields);

  const structured = fields.filter(([, value]) => isContainer(value));

  // Read only as far as the branch needs, in submission order. An earlier
  // part's toJSON can affect a later getter. The writer reuses the same bytes.
  const observed: unknown[] = [];

  for (const [index, [name]] of structured.entries()) {
    Object.defineProperty(input, name, {
      enumerable: true,
      get() {
        while (observed.length <= index) {
          const next = structured[observed.length];
          observed.push(next && read(next));
        }

        return observed[index];
      },
    });
  }

  return input;
}

/** @public */
export function formSelector(
  plans: Readonly<Record<number, BranchPlan>>,
  root: number
): RuntimeValidator & FormCapture {
  function parse(data: DecodedBody["data"]) {
    if (!isJsonObject(data)) {
      return data;
    }

    const matches = branchMatcher(plans);
    const branches = new Map<string, Set<string>>();
    const seen = new Set([root]);

    for (const index of seen) {
      const plan = plans[index] ?? {};

      if (plan.branch !== undefined) {
        const keys = new Set<string>();

        const selected = plan.collect ? keys : undefined;
        const evaluated = plan.collect ? undefined : keys;

        if (!matches(index, data, selected, evaluated)) {
          continue;
        }

        branches.set(plan.branch, keys);
      }

      for (const child of matchingMembers(plan, data, matches)) {
        seen.add(child);
      }
    }

    return objectEvaluation(data, new Set(Object.keys(data)), branches);
  }

  return {
    captureForm,
    parse,
    safeParse(value) {
      return { success: true, data: parse(value) };
    },
  };
}

// Flatten references at the same location before descending to a child.
// In particular, a recursive model can contribute several paths to an ID.
function integerPlans(
  value: DecodedBody["data"],
  plans: Plans,
  roots: Iterable<number>,
  matches: Match | undefined,
  separate: boolean
) {
  const seen = new Set(roots);
  const result: IntegerPlan[] = [];

  for (const index of seen) {
    const plan = plans[index];

    if (!plan || !matchesPlan(plan, value)) {
      continue;
    }

    if (!plan.alternatives) {
      result.push(plan);
    }

    if (plan.apply !== undefined && matches) {
      const keys = new Set<string>();

      if (matches(index, value, keys) && keys.size) {
        result.push({ item: plan.apply, keys });
      }
    }

    const children = matchingMembers(plan, value, matches);

    if (plan.kind === "choice" && separate && children.length > 1) {
      result.push({ ...plan, alternatives: children });
    } else {
      for (const next of children) {
        seen.add(next);
      }
    }
  }

  return result;
}

function applyIntegers(
  value: DecodedBody["data"],
  projection: DecodedBody["data"]
): DecodedBody["data"] {
  if (isBigInt(projection)) {
    return projection;
  }

  if (isContainer(value) && isRecord(projection)) {
    for (const key of Object.keys(projection)) {
      const item = ownValue(value, key);
      const result = applyIntegers(item, ownValue(projection, key));

      if (result !== item) {
        Reflect.set(value, key, result);
      }
    }
  }

  return value;
}

type ChooseIntegers = (
  value: DecodedBody["data"],
  plans: Plans,
  selected: IntegerPlan[],
  matches: Match
) => DecodedBody["data"];

const incompatibleIntegers =
  "No compatible integer representation for this response.";

function integerRepresentation(plan: IntegerPlan, number: number) {
  if (plan.integer === true || plan.integer?.includes(number) === true) {
    return "bigint";
  }

  if (
    plan.kind === "integer" ||
    plan.kind === "number" ||
    plan.allowed?.includes(number) === true
  ) {
    return "number";
  }

  return null;
}

function requireNumbers(
  target: IntegerBranch,
  path: IntegerPath,
  local: IntegerPlan[],
  data: number | JsonNumber
) {
  const number = isNumber(data) ? data : data.value;

  for (const plan of local) {
    const representation = integerRepresentation(plan, number);

    if (representation === "bigint") {
      const exact = integerValue(data);

      if (isBigInt(exact)) {
        target.requireBigInt(path, exact);
      }
    } else if (representation === "number") {
      target.requireNumber(path, number);
    }
  }
}

/** @public */
export function chooseIntegers(
  value: DecodedBody["data"],
  plans: Plans,
  selected: IntegerPlan[],
  matches: Match
) {
  const root: IntegerPath = {};
  const branch = new IntegerBranch();
  let remaining = 1_000_000;

  function charge(work: number) {
    remaining -= work;

    if (remaining < 0) {
      throw new TypeError(
        "Integer conversion exceeds the maximum number of checks."
      );
    }
  }

  function collect(
    data: DecodedBody["data"],
    local: IntegerPlan[],
    path: IntegerPath,
    target: IntegerBranch,
    active?: Set<number>
  ) {
    const number = data instanceof JsonNumber ? data.value : data;

    const isLiteral = (plan: IntegerPlan, index: number) =>
      plan.literals?.[index]?.every((other) => !matches(other, data)) === true;

    if (isNumber(number) && local.length > 1 && local.some((p) => p.literals)) {
      const scalarPriority = (plan: IntegerPlan) => {
        if (plan.fallback) {
          return 2;
        }

        return plan.alternatives?.some((id) => isLiteral(plan, id)) === true
          ? 1
          : 0;
      };

      local.sort((a, b) => scalarPriority(a) - scalarPriority(b));
    }

    for (const plan of local) {
      if (plan.kind !== "choice" || !plan.alternatives) {
        continue;
      }

      const visiting = active ?? new Set<number>();
      let literal: number | undefined;
      let exact: number | undefined;

      const options = plan.alternatives.map((index, position) => {
        charge(1);
        const option = new IntegerBranch();

        if (!visiting.has(index)) {
          visiting.add(index);
          const member = integerPlans(data, plans, [index], matches, true);

          if (isNumber(number)) {
            if (
              member.some(
                (part) => integerRepresentation(part, number) === "bigint"
              )
            ) {
              exact ??= position;
            } else if (isLiteral(plan, index)) {
              literal ??= position;
            }
          }

          collect(data, member, path, option, visiting);
          visiting.delete(index);
        }

        return option;
      });

      target.anyOf(path, options, literal ?? exact);
    }

    if (isNumber(data) || data instanceof JsonNumber) {
      requireNumbers(target, path, local, data);

      return;
    }

    if (!isContainer(data) || data instanceof Blob) {
      return;
    }

    for (const key of Object.keys(data)) {
      const children = childPlans(local, key);

      if (children.size) {
        path.fields ??= new Map();
        const child = path.fields.get(key) ?? {};
        path.fields.set(key, child);
        const item = ownValue(data, key);
        collect(
          item,
          integerPlans(item, plans, children, matches, true),
          child,
          target
        );
      }
    }
  }

  collect(value, selected, root, branch);
  const projection = branch.solve(root, charge, (result) => result);

  if (projection === null) {
    throw new TypeError(incompatibleIntegers);
  }

  return applyIntegers(value, projection);
}

function projectIntegers(
  value: DecodedBody["data"],
  plans: Plans,
  roots: Iterable<number>,
  matches: Match | undefined,
  choose?: ChooseIntegers
): DecodedBody["data"] {
  const selected = integerPlans(
    value,
    plans,
    roots,
    matches,
    choose !== undefined
  );

  if (!selected.length) {
    return value;
  }

  if (matches && choose && selected.some((plan) => plan.kind === "choice")) {
    return choose(value, plans, selected, matches);
  }

  if (isNumber(value) || value instanceof JsonNumber) {
    const number = isNumber(value) ? value : value.value;

    const wide = selected.some(
      (plan) => integerRepresentation(plan, number) === "bigint"
    );

    if (
      wide &&
      selected.some((plan) => integerRepresentation(plan, number) === "number")
    ) {
      throw new TypeError(incompatibleIntegers);
    }

    return wide ? integerValue(value) : value;
  }

  if (!isContainer(value) || value instanceof Blob) {
    return value;
  }

  for (const key of Object.keys(value)) {
    const children = childPlans(selected, key);

    if (children.size) {
      const item = ownValue(value, key);
      const projected = projectIntegers(item, plans, children, matches, choose);

      if (item !== projected) {
        Reflect.set(value, key, projected);
      }
    }
  }

  return value;
}

/** @public */
export function integerDecoder(
  plans: Plans,
  root: number,
  matcher?: (plans: Plans) => Match,
  choose?: ChooseIntegers
): RuntimeValidator {
  function parse(value: DecodedBody["data"]) {
    return projectIntegers(value, plans, [root], matcher?.(plans), choose);
  }

  return {
    parse,
    safeParse(value): Conversion {
      try {
        return { success: true, data: parse(value) };
      } catch (error) {
        return { success: false, error };
      }
    },
  };
}

function unwrapNumbers(value: DecodedBody["data"]): DecodedBody["data"] {
  if (value instanceof JsonNumber) {
    return wireNumber(value.value, value.source);
  }

  if (isContainer(value) && !(value instanceof Blob)) {
    for (const key of Object.keys(value)) {
      const item = ownValue(value, key);
      const unwrapped = unwrapNumbers(item);

      if (item !== unwrapped) {
        Reflect.set(value, key, unwrapped);
      }
    }
  }

  return value;
}

/** @public */
export function decodedData(data: DecodedBody["data"], projections: unknown[]) {
  return validation.int64 ? unwrapNumbers(projections[0] ?? data) : data;
}

/** @public */
export function sequenceBuffer(
  validator: RuntimeValidator | undefined,
  itemValidator: RuntimeValidator | undefined
) {
  const values: unknown[] = [];

  return {
    values,
    append(value: DecodedBody["data"]) {
      const item = itemValidator?.safeParse(value);
      values.push(item?.success === true ? item.data : value);

      return item;
    },
    finish(): Conversion {
      return validator?.safeParse(values) ?? { success: true, data: values };
    },
  };
}
