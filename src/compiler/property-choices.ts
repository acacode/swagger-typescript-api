import { isString } from "../input/values.ts";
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
}

function openObjectArms(
  members: TypeExpr[]
): { common: ObjectExpr; rows: ObjectExpr[] } | undefined {
  const rows: ObjectExpr[] = [];
  let common: ObjectExpr | undefined;

  for (const row of members) {
    if (
      isString(row) ||
      row.kind !== "object" ||
      row.projection ||
      row.patterns
    ) {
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

      const declared =
        fields.get(name)?.type ?? parent?.additional ?? "unknown";

      if (declared === "never") {
        allowed = false;
        break;
      }

      // Presence proves a match only if the parent already checks the value.
      if (field.type !== "unknown" && field.type !== declared) {
        return undefined;
      }

      if (!fields.has(name)) {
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

// Each competing branch must lack at least one of its required keys.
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

function keyTest(names: string[], declared?: Map<string, Field>): ObjectExpr {
  return {
    kind: "object",
    // A group of excluded keys constrains just those names. The parent
    // already decides whether a custom iterable is a valid object.
    ...(declared === undefined && { additional: "never" }),
    sharedFields: true,
    // A required unknown intersected with an optional field can still
    // yield undefined in a mapped request. Use the declared type here too.
    fields: names.map((name) => ({
      name,
      required: declared !== undefined,
      type: declared?.get(name)?.type ?? "never",
    })),
  };
}

// Exactly one key is present when it is in one half and all the
// keys in the other half are absent. Emit each key once per level.
function oneKey(names: string[], declared: Map<string, Field>): TypeExpr {
  if (names.length < 2) {
    return keyTest(names, declared);
  }

  const mid = Math.floor(names.length / 2);
  const left = names.slice(0, mid);
  const right = names.slice(mid);

  return union([
    intersect([oneKey(left, declared), keyTest(right)]),
    intersect([oneKey(right, declared), keyTest(left)]),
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
  if (base.index === "unknown") {
    base.conditionalNames = [...objectMethods.difference(declared)];
  }

  const active = exclusive
    ? oneKey(keys, declared)
    : union(branches.map(({ names }) => keyTest([...names], declared)));

  const type = intersect([base, active]);

  // The request can omit undefined fields only when every name is
  // required in at least one alternative.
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

  let limit = Math.floor(
    (typeProductLimit - 1) / Math.max(branches.length, fields.length + 3)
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

// If all arms have the same scalar test on a key, that key cannot
// distinguish them. Keep predicates such as patterns and references opaque.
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

function closedChoice(
  arms: ObjectExpr[],
  parent: ObjectExpr
): PropertyProjection | undefined {
  if (parent.index === "never") {
    const matches = arms.filter(
      (arm) => !arm.fields.some((field) => field.required)
    );

    return { type: matches.length === 1 ? parent : "never" };
  }

  const declared = new Map(parent.fields.map((field) => [field.name, field]));
  const value = (name: string) => declared.get(name)?.type ?? "never";

  // Forbidden keys are absent. Other optional tests only matter if the
  // parent permits a value that could fail the test.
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
    fields: arm.fields.filter(
      ({ required, name, type }) =>
        required ||
        (value(name) !== "never" && type !== "unknown" && type !== value(name))
    ),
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

  // Without a distinguishing key all arms match, or none do.
  const keys = distinguishingKeys(branches);

  const positive = unconditional.some((arm) => arm.index === undefined)
    ? "unknown"
    : union(branches);

  // An unconditional winner must defeat every other arm. If each tests
  // just one key, every one of those keys must be present.
  if (unconditional.length && branches.every((arm) => arm.fields.length <= 1)) {
    return { type: intersect([parent, positive, keyTest(keys, declared)]) };
  }

  if (
    keys.length * branches.length > typeProductLimit ||
    keys.some((name) => declared.get(name)?.required === true)
  ) {
    return undefined;
  }

  const needed = union(keys.map((name) => keyTest([name], declared)));

  return { type: intersect([parent, positive, needed]) };
}

export function propertyChoices(
  arms: ObjectExpr[],
  exclusive: boolean,
  parent?: ObjectExpr
): PropertyProjection | undefined {
  if (
    exclusive &&
    parent?.additional === "never" &&
    arms.some(
      (arm) => !arm.fields.length || arm.fields.some((field) => !field.required)
    )
  ) {
    const size = arms.reduce((n, arm) => n + arm.fields.length + 1, 0);

    return size > typeProductLimit ? undefined : closedChoice(arms, parent);
  }

  return requiredChoices(arms, exclusive, parent);
}
