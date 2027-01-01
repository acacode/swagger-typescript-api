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

  if (exclusive && (count !== branches.length || unique !== count)) {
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

export function propertyChoices(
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
