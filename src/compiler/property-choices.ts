import { isRecord, isString } from "../input/values.ts";
import { typeProductLimit } from "./type-products.ts";
import type { Field, TypeExpr } from "./types.ts";
import { intersect, union } from "./types.ts";

export const objectMethods = new Set<string>([
  "constructor",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "toString",
  "valueOf",
] satisfies (keyof typeof Object.prototype)[]);

type ObjectExpr = Extract<TypeExpr, { kind: "object" }>;

interface Alternative {
  names: Set<string>;
  indexed: boolean;
}

export interface PropertyProjection {
  type: TypeExpr;
  scalarChoice?: true;
  integerPrefix?: string;
}

export function untypedObject(type: TypeExpr): TypeExpr | undefined {
  if (isString(type) || type.kind !== "untyped" || type.object === "unknown") {
    return undefined;
  }

  return type.text === "string" &&
    type.number === "number" &&
    type.array === "unknown"
    ? type.object
    : undefined;
}

function directObject(row: TypeExpr): row is ObjectExpr {
  return (
    !isString(row) && row.kind === "object" && !row.projection && !row.patterns
  );
}

function literalArm(member: TypeExpr) {
  const row = untypedObject(member) ?? member;

  if (
    !directObject(row) ||
    row.fields.length !== 1 ||
    row.conditionalNames !== undefined
  ) {
    return null;
  }

  const additional = row.additional ?? "unknown";

  if (
    (row.index ?? "unknown") !== "unknown" ||
    (additional !== "unknown" && additional !== "never")
  ) {
    return null;
  }

  const [field] = row.fields;

  if (!field || field.trigger || Object.hasOwn(Object.prototype, field.name)) {
    return null;
  }

  const { type } = field;

  if (isString(type) || type.kind !== "literal" || type.int64 !== undefined) {
    return null;
  }

  const { value } = type;

  return isRecord(value) || Array.isArray(value) ? null : { row, field, value };
}

// Omission matches every optional arm. A present key matches every arm
// with that literal, regardless of whether it was required.
function literalObject(members: TypeExpr[], exclusive: boolean) {
  const values = new Map<string | number | boolean | null, TypeExpr>();
  const descriptions = new Set<string>();
  let first: ReturnType<typeof literalArm> = null;
  let optional = 0;

  for (const member of members) {
    const arm = literalArm(member);

    if (!arm) {
      return null;
    }

    first ??= arm;
    const { row, field, value } = arm;

    if (
      field.name !== first.field.name ||
      row.index !== first.row.index ||
      row.additional !== first.row.additional
    ) {
      return null;
    }

    if (field.docs !== undefined && field.docs !== "") {
      descriptions.add(field.docs);
    }

    optional += Number(!field.required);
    values.set(value, exclusive && values.has(value) ? "never" : field.type);
  }

  if (!first || (!optional && values.size === members.length)) {
    return null;
  }

  const required = exclusive ? optional !== 1 : optional === 0;
  const type = union([...values.values()]);

  if (required && type === "never") {
    return "never";
  }

  const docs = [...descriptions].join("\n");

  return { ...first.row, fields: [{ ...first.field, required, type, docs }] };
}

export function literalPropertyChoice(choice: TypeExpr): TypeExpr {
  if (
    isString(choice) ||
    (choice.kind !== "oneOf" && choice.kind !== "anyOf") ||
    choice.members.length * 2 > typeProductLimit
  ) {
    return choice;
  }

  const exclusive = choice.kind === "oneOf";
  const object = literalObject(choice.members, exclusive);

  if (object === null) {
    return choice;
  }

  const untyped = choice.members.flatMap((member) =>
    !isString(member) && member.kind === "untyped" ? [member] : []
  );

  return untyped[0] && (!exclusive || untyped.length === 1)
    ? { ...untyped[0], object }
    : object;
}

function openObjectArms(
  members: TypeExpr[]
): { common: ObjectExpr; rows: ObjectExpr[] } | undefined {
  const rows: ObjectExpr[] = [];
  let common: ObjectExpr | undefined;

  for (const row of members) {
    if (!directObject(row)) {
      return undefined;
    }

    if (
      row.index !== undefined ||
      row.additional !== undefined ||
      row.conditionalNames !== undefined
    ) {
      return undefined;
    }

    const plain = row.fields.every(
      (field) => field.required && !field.trigger && field.evaluated !== false
    );

    if (!plain || !row.fields.length) {
      return undefined;
    }

    if (!common || row.fields.length < common.fields.length) {
      common = row;
    }

    rows.push(row);
  }

  return common ? { common, rows } : undefined;
}

// If one open anyOf arm requires only fields that all the others already
// require, it covers the whole union. Names from the narrower arms are
// still valid on fresh literals, with no value constraint on this arm.
function coveringObject(members: TypeExpr[]): ObjectExpr | undefined {
  const arms = openObjectArms(members);

  if (!arms) {
    return undefined;
  }

  const { common, rows } = arms;

  const result = new Map(common.fields.map((field) => [field.name, field]));

  for (const row of rows) {
    let matches = 0;

    for (const field of row.fields) {
      const prior = result.get(field.name);

      if (!prior) {
        result.set(field.name, { ...field, required: false, type: "unknown" });
        continue;
      }

      if (
        prior.docs !== field.docs ||
        (prior.required && prior.type !== field.type)
      ) {
        return undefined;
      }

      matches += Number(prior.required);
    }

    if (matches !== common.fields.length) {
      return undefined;
    }
  }

  return result.size === common.fields.length
    ? undefined
    : { ...common, fields: [...result.values()] };
}

export function anyOfType(members: TypeExpr[]) {
  return coveringObject(members) ?? union(members);
}

function conflictsWithIndex(field: Field, declared?: Field) {
  return (
    declared?.fromIndex === true &&
    declared.type === "string" &&
    (field.type === "integer" || field.type === "number")
  );
}

function requirements(
  arms: ObjectExpr[],
  parent?: ObjectExpr
): { fields: Map<string, Field>; branches: Alternative[] } | undefined {
  const fields = new Map(parent?.fields.map((field) => [field.name, field]));
  const branches: Alternative[] = [];

  for (const arm of arms) {
    const names = new Set<string>();
    let allowed = true;

    for (const field of arm.fields) {
      const { name } = field;
      const known = fields.get(name);

      if (parent?.patterns && !known) {
        return undefined;
      }

      const declared = known?.type ?? parent?.additional ?? "unknown";

      if (declared === "never" || conflictsWithIndex(field, known)) {
        allowed = false;
        break;
      }

      if (field.type !== "unknown" && field.type !== declared) {
        return undefined;
      }

      if (!known) {
        fields.set(name, { ...field, type: declared, required: false });
      }

      names.add(name);
    }

    if (allowed) {
      branches.push({ names, indexed: arm.index === "unknown" });
    }
  }

  return { fields, branches };
}

function excludeOneOf(
  groups: Set<string>[],
  missing: Set<string>,
  limit: number
): Set<string>[] | undefined {
  const only = missing.size === 1 ? missing.values().next().value : undefined;

  if (only !== undefined) {
    for (const absent of groups) {
      absent.add(only);
    }

    return groups;
  }

  const next: Set<string>[] = [];

  for (const absent of groups) {
    if (!missing.isDisjointFrom(absent)) {
      next.push(absent);
      continue;
    }

    if (next.length + missing.size > limit) {
      return undefined;
    }

    for (const name of missing) {
      next.push(new Set(absent).add(name));
    }
  }

  return next;
}

function exclusions(
  others: Alternative[],
  required: Set<string>,
  limit: number
): Set<string>[] | undefined {
  let groups = [new Set<string>()];

  for (const { names } of others) {
    const missing = names.difference(required);

    if (!missing.size) {
      return [];
    }

    const next = excludeOneOf(groups, missing, limit);

    if (!next) {
      return undefined;
    }

    groups = next;
  }

  return groups;
}

function projectedBranch(
  parent: ObjectExpr | undefined,
  fields: Field[],
  branch: Alternative,
  absent: Set<string>,
  open: boolean
): ObjectExpr {
  const index =
    parent?.index ??
    (parent?.additional === undefined && branch.indexed
      ? "unknown"
      : undefined);

  return {
    kind: "object",
    sharedFields: true,
    ...(parent?.patterns && { patterns: parent.patterns }),
    ...(parent?.sharedNumbers && { sharedNumbers: true }),
    fields: fields.map((field) => {
      if (branch.names.has(field.name)) {
        return { ...field, required: true };
      }

      return absent.has(field.name) ? { ...field, type: "never" } : field;
    }),
    ...(index !== undefined && { index }),
    ...(open &&
      index === undefined &&
      parent?.additional === undefined && { conditionalNames: "dynamic" }),
    ...(parent?.additional !== undefined && { additional: parent.additional }),
  };
}

function forbiddenKeys(names: string[]): ObjectExpr {
  return {
    kind: "object",
    additional: "never",
    sharedFields: true,
    fields: names.map((name) => ({ name, required: false, type: "never" })),
  };
}

function requiredKeys(
  names: string[],
  declared: Map<string, Field>
): ObjectExpr {
  return {
    kind: "object",
    sharedFields: true,
    // A required unknown intersected with an optional field can still
    // yield undefined in a mapped request. Use the declared type here too.
    fields: names.map((name) => ({
      name,
      required: true,
      type: declared.get(name)?.type ?? "never",
    })),
  };
}

function oneKey(names: string[], declared: Map<string, Field>): TypeExpr {
  if (names.length < 2) {
    return requiredKeys(names, declared);
  }

  const mid = Math.floor(names.length / 2);
  const left = names.slice(0, mid);
  const right = names.slice(mid);

  return union([
    intersect([oneKey(left, declared), forbiddenKeys(right)]),
    intersect([oneKey(right, declared), forbiddenKeys(left)]),
  ]);
}

function compactChoice(
  parent: ObjectExpr | undefined,
  declared: Map<string, Field>,
  branches: Alternative[],
  exclusive: boolean
): PropertyProjection | undefined {
  const keys = branches.flatMap((branch) => [...branch.names]);
  const count = keys.length;
  const unique = new Set(keys).size;

  if (
    exclusive &&
    (unique !== count || branches.some(({ names }) => names.size !== 1))
  ) {
    return undefined;
  }

  const levels = exclusive ? Math.ceil(Math.log2(count)) : 0;
  const cost = declared.size + count * (levels + 2);

  if (cost >= declared.size * branches.length || cost > typeProductLimit) {
    return undefined;
  }

  const open = branches[0]?.indexed === true;

  if (branches.some((branch) => branch.indexed !== open)) {
    return undefined;
  }

  const base = projectedBranch(
    parent,
    [...declared.values()],
    { names: new Set(), indexed: open },
    new Set(),
    open
  );

  // In an intersection, TypeScript consults Object.prototype before an
  // index signature even when the object has its own key of the same name.
  if (base.index === "unknown" && !base.patterns) {
    base.conditionalNames = [...objectMethods.difference(declared)];
  }

  const active = exclusive
    ? oneKey(keys, declared)
    : union(branches.map(({ names }) => requiredKeys([...names], declared)));

  const type = intersect([base, active]);

  if (
    base.additional === "never" &&
    base.index === undefined &&
    unique === declared.size &&
    base.fields.every(
      ({ name, type: value }) =>
        isString(value) &&
        ["boolean", "string", "number", "integer", "int64"].includes(value) &&
        !Object.hasOwn(Object.prototype, name)
    )
  ) {
    return { type, scalarChoice: true };
  }

  return { type };
}

function requiredChoices(
  arms: ObjectExpr[],
  exclusive: boolean,
  parent?: ObjectExpr
): PropertyProjection | undefined {
  const requirementsByName = requirements(arms, parent);

  if (!requirementsByName || parent?.conditionalNames === "dynamic") {
    return undefined;
  }

  if (
    parent?.conditionalNames?.some(
      (name) => !requirementsByName.fields.has(name)
    ) === true
  ) {
    return undefined;
  }

  const { fields: declared, branches } = requirementsByName;

  if (parent?.index === "never" || !branches.length) {
    return { type: "never" };
  }

  const compact = compactChoice(parent, declared, branches, exclusive);

  if (compact !== undefined) {
    return compact;
  }

  const fields = [...declared.values()];
  const width = fields.length + (parent?.patterns?.length ?? 0) + 3;

  let limit = Math.floor(
    (typeProductLimit - 1) / Math.max(branches.length, width)
  );

  if (limit < branches.length) {
    return undefined;
  }

  const required = new Set(
    fields.flatMap((field) => (field.required ? [field.name] : []))
  );

  const open = branches.some((branch) => branch.indexed);
  const variants: TypeExpr[] = [];

  for (const branch of branches) {
    const others = exclusive
      ? branches.filter((other) => other !== branch)
      : [];

    const groups = exclusions(others, required.union(branch.names), limit);

    if (!groups || groups.length > limit) {
      return undefined;
    }

    limit -= groups.length;

    for (const absent of groups) {
      variants.push(projectedBranch(parent, fields, branch, absent, open));
    }
  }

  return { type: union(variants) };
}

function distinguishingKeys(arms: ObjectExpr[]) {
  const tests = new Map<string, { type: TypeExpr; count: number }>();

  for (const arm of arms) {
    for (const { name, type } of arm.fields) {
      const test = tests.get(name);

      if (!test) {
        tests.set(name, { type, count: 1 });
      } else if (isString(type) && test.type === type) {
        test.count += 1;
      }
    }
  }

  return [...tests].flatMap(([name, test]) =>
    test.count === arms.length ? [] : [name]
  );
}

export interface AnnotationGroup<T> {
  names: string[];
  owners: T[];
}

// Keys declared by the same set of branches need only one presence test.
export function annotationGroups<T>(
  declarations: { name: string; owner: T; index: number }[]
) {
  const keys = Map.groupBy(declarations, (field) => field.name);

  const groups = Map.groupBy(keys, ([, fields]) =>
    fields.map(({ index }) => index).join(",")
  );

  return groups.values().map<AnnotationGroup<T>>((group) => ({
    names: group.map(([name]) => name),
    owners: group[0]?.[1].map(({ owner }) => owner) ?? [],
  }));
}

// Even when anyOf always succeeds, a key introduced by a branch needs
// a successful declaration. Keep siblings together for that test.
function coveredChoice(
  parent: ObjectExpr,
  arms: ObjectExpr[],
  needsTest: (field: Field) => boolean
): TypeExpr {
  const names = new Set(
    parent.fields.flatMap((field) =>
      field.evaluated === false ? [field.name] : []
    )
  );

  const groups = annotationGroups(
    arms.flatMap((arm, index) =>
      arm.fields.flatMap(({ name, evaluated }) =>
        evaluated !== false && names.has(name)
          ? [{ name, owner: arm, index }]
          : []
      )
    )
  );

  const linked = groups.filter(
    ({ owners }) =>
      owners.some((arm) => arm.fields.length > 1) &&
      owners.every((arm) => arm.fields.some(needsTest))
  );

  let cost = parent.fields.length;
  const guards: TypeExpr[] = [];

  for (const { names: keys, owners } of linked) {
    cost *= owners.length + 1;

    if (cost > typeProductLimit) {
      break;
    }

    const active = owners.map<ObjectExpr>((arm) => ({
      kind: "object",
      additional: "never",
      fields: arm.fields,
      sharedFields: true,
    }));

    guards.push(union([forbiddenKeys(keys), ...active]));
  }

  return intersect([parent, ...guards]);
}

function sameFieldType(left: TypeExpr, right: TypeExpr) {
  if (isString(left) || isString(right)) {
    return left === right;
  }

  return (
    left === right ||
    (left.kind === "ref" && right.kind === "ref" && left.id === right.id)
  );
}

function closedChoice(
  arms: ObjectExpr[],
  exclusive: boolean,
  parent: ObjectExpr
): PropertyProjection | undefined {
  const declared = new Map(parent.fields.map((field) => [field.name, field]));
  const value = (name: string) => declared.get(name)?.type ?? "never";

  function needsTest({ required, name, type }: Field) {
    const allowed = value(name);

    const implied =
      sameFieldType(type, allowed) ||
      (type === "number" && allowed === "integer");

    return required || (allowed !== "never" && type !== "unknown" && !implied);
  }

  if (!exclusive) {
    // A present key needs a successful owner. If all its owners test
    // just that key, an optional owner also covers its absence.
    const independent = arms.every((arm) => arm.fields.length === 1);

    const covered = arms.some((arm) => {
      if (arm.index !== undefined) {
        return false;
      }

      const [field] = arm.fields;

      return (
        !arm.fields.some(needsTest) ||
        (independent &&
          field?.required === false &&
          declared.get(field.name)?.evaluated === false)
      );
    });

    return covered
      ? { type: coveredChoice(parent, arms, needsTest) }
      : undefined;
  }

  if (parent.index === "never") {
    const matches = arms.filter(
      (arm) => !arm.fields.some((field) => field.required)
    );

    return { type: matches.length === 1 ? parent : "never" };
  }

  const possible = arms.filter(
    (arm) =>
      !arm.fields.some(
        ({ required, name }) => required && value(name) === "never"
      )
  );

  if (possible.length === 1) {
    return undefined;
  }

  const branches = possible.map<ObjectExpr>((arm) => ({
    ...arm,
    sharedFields: true,
    fields: arm.fields.filter(needsTest),
  }));

  const unconditional = branches.filter((arm) => !arm.fields.length);

  if (unconditional.length > 1) {
    return { type: "never" };
  }

  if (branches.every((arm) => arm.fields.every((field) => field.required))) {
    return requiredChoices(branches, true, parent);
  }

  if (branches.some((arm) => arm.fields.some((field) => field.required))) {
    return undefined;
  }

  const keys = distinguishingKeys(branches);

  const positive = unconditional.some((arm) => arm.index === undefined)
    ? "unknown"
    : union(branches);

  if (unconditional.length && branches.every((arm) => arm.fields.length <= 1)) {
    return {
      type: intersect([parent, positive, requiredKeys(keys, declared)]),
    };
  }

  if (
    keys.length * branches.length > typeProductLimit ||
    keys.some((name) => declared.get(name)?.required === true)
  ) {
    return undefined;
  }

  const needed = union(keys.map((name) => requiredKeys([name], declared)));

  return { type: intersect([parent, positive, needed]) };
}

// A name introduced solely by a choice must be evaluated by one of its
// successful arms. Reuse the translated field types, including references.
function choiceFields(arms: ObjectExpr[], parent?: ObjectExpr) {
  if (
    parent?.additional !== "never" ||
    !parent.fields.some(({ evaluated }) => evaluated === false)
  ) {
    return parent;
  }

  const declared = Map.groupBy(
    arms
      .flatMap((arm) => arm.fields)
      .filter((field) => field.evaluated !== false),
    (field) => field.name
  );

  const fields = parent.fields.map((field) => {
    const values = declared.get(field.name);

    if (field.evaluated !== false || !values) {
      return field;
    }

    const [first] = values;
    const docs = first?.docs;

    const type =
      first && values.every((value) => sameFieldType(value.type, first.type))
        ? first.type
        : union(values.map((value) => value.type));

    return docs === undefined ? { ...field, type } : { ...field, type, docs };
  });

  return { ...parent, fields };
}

export function propertyChoices(
  arms: ObjectExpr[],
  exclusive: boolean,
  source?: ObjectExpr
): PropertyProjection | undefined {
  const parent = choiceFields(arms, source);

  if (
    arms.every(
      (arm) =>
        arm.fields.length > 0 && arm.fields.every((field) => field.required)
    )
  ) {
    return requiredChoices(arms, exclusive, parent);
  }

  const size = arms.reduce((n, arm) => n + arm.fields.length + 1, 0);

  if (size > typeProductLimit) {
    return undefined;
  }

  if (parent?.additional === "never") {
    return closedChoice(arms, exclusive, parent);
  }

  if (!exclusive || arms.length < 2) {
    return undefined;
  }

  const optional = arms.every((arm) =>
    arm.fields.every((field) => !field.required)
  );

  return optional && !distinguishingKeys(arms).length
    ? { type: "never" }
    : undefined;
}
