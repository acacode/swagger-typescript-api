type Schema = Record<string, unknown>;

export interface ExclusivePropertyGroup {
  /** In the order the schema declares them. */
  properties: string[];
  /** Exactly one member must be set, rather than at most one. */
  required: boolean;
}

const isSchema = (value: unknown): value is Schema =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasOnly = (value: unknown, keyword: string): value is Schema =>
  isSchema(value) &&
  Object.keys(value).length === 1 &&
  Object.hasOwn(value, keyword);

const isDistinctNames = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.every((name) => typeof name === "string") &&
  new Set(value).size === value.length;

const isSameSet = (first: Iterable<string>, second: string[]) => {
  const set = new Set(first);
  return set.size === second.length && second.every((name) => set.has(name));
};

// `[{ required: [a] }, { required: [b] }]`: one "is set" branch per name.
const getPresenceNames = (branches: unknown): string[] | null => {
  if (!Array.isArray(branches)) return null;
  const names = branches.map((branch) =>
    hasOnly(branch, "required") &&
    Array.isArray(branch.required) &&
    branch.required.length === 1
      ? branch.required[0]
      : null,
  );
  return names.length > 0 && isDistinctNames(names) ? names : null;
};

// A violation matching instances that set more than one of the names.
const getManySetNames = (violation: unknown): string[] | null => {
  if (hasOnly(violation, "required")) {
    const names = violation.required;
    return isDistinctNames(names) && names.length === 2 ? names : null;
  }

  // "Some set, but not exactly one" stays linear in size where pairs would
  // grow quadratically.
  if (
    !hasOnly(violation, "allOf") ||
    !Array.isArray(violation.allOf) ||
    violation.allOf.length !== 2
  ) {
    return null;
  }
  const some = violation.allOf.find((item) => hasOnly(item, "anyOf"));
  const notOne = violation.allOf.find((item) => hasOnly(item, "not"));
  if (!some || !notOne || !hasOnly(notOne.not, "oneOf")) return null;
  const names = getPresenceNames(some.anyOf);
  const oneOfNames = getPresenceNames(notOne.not.oneOf);
  return names && oneOfNames && names.length > 1 && isSameSet(names, oneOfNames)
    ? names
    : null;
};

// A violation matching instances that set none of the names.
const getNoneSetNames = (violation: unknown): string[] | null =>
  hasOnly(violation, "not") && hasOnly(violation.not, "anyOf")
    ? getPresenceNames(violation.not.anyOf)
    : null;

/**
 * Finds optional properties that `not` makes mutually exclusive, such as
 * `not: { required: [a, b] }`. A group is recognized only when its members
 * exclude every other member and no other property; any other part of `not`
 * is left out.
 */
export const getExclusivePropertyGroups = (
  schema: Schema,
): ExclusivePropertyGroup[] => {
  const { properties, not } = schema;
  if (!isSchema(properties) || !isSchema(not)) return [];

  const required = Array.isArray(schema.required) ? schema.required : [];
  const areOptionalProperties = (names: string[] | null): names is string[] =>
    !!names?.every(
      (name) => Object.hasOwn(properties, name) && !required.includes(name),
    );

  const violations =
    hasOnly(not, "anyOf") && Array.isArray(not.anyOf) ? not.anyOf : [not];
  const atMostOne = violations
    .map(getManySetNames)
    .filter(areOptionalProperties);
  const atLeastOne = violations
    .map(getNoneSetNames)
    .filter(areOptionalProperties);

  const exclusiveWith = new Map<string, Set<string>>();
  for (const names of atMostOne) {
    for (const name of names) {
      exclusiveWith.set(
        name,
        new Set([...(exclusiveWith.get(name) ?? []), ...names]),
      );
    }
  }
  const isGroup = (names: string[]) =>
    names.every((name) => isSameSet(exclusiveWith.get(name) ?? [name], names));

  const groups: string[][] = [];
  for (const names of [
    ...Array.from(exclusiveWith.values(), (set) => [...set]),
    ...atLeastOne,
  ]) {
    if (isGroup(names) && !groups.some((group) => isSameSet(group, names))) {
      groups.push(names);
    }
  }

  return groups.map((names) => ({
    properties: Object.keys(properties).filter((name) => names.includes(name)),
    required: atLeastOne.some((group) => isSameSet(group, names)),
  }));
};
