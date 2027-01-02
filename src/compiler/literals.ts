import { schemaLayers } from "../dialects/positions.ts";
import {
  kindAnalysis,
  legacyNullable,
  schemaPredicate,
  typesOf,
  valueMatches,
} from "../dialects/predicate.ts";
import type { Predicate } from "../dialects/predicate.ts";
import { isNumber, isRecord, isString, list } from "../input/values.ts";
import type { Graph, JsonValue, NodeRef, Raw } from "../ir.ts";
import { GenerationError } from "../ir.ts";
import {
  branchGroups,
  conjuncts,
  containerHint,
  literalChildren,
  literalLayers,
  matchingBranches,
} from "./composition.ts";
import { scalarPredicate } from "./constraints.ts";
import type { TranslationContext } from "./containers.ts";
import {
  checkSchemaDepth,
  constraintTarget,
  schemaAliasCycle,
} from "./limits.ts";
import { int64Type, integerDeclaration, unsafeInteger } from "./numbers.ts";
import type { Member, LiteralInt64 } from "./types.ts";
import { getString } from "./types.ts";

export const inferredType = (schema: Raw): string[] => {
  const types = typesOf(schema);

  if (types.length > 0) {
    return types;
  }

  const container = containerHint(schema);

  return container === undefined ? [] : [container];
};

const metadata = (
  values: JsonValue | undefined,
  value: JsonValue,
  index: number,
  nonNullIndex: number,
  length: number
): string => {
  if (isRecord(values) && isString(value)) {
    return getString(values[value]);
  }

  const items = list(values);

  return getString(items[items.length === length ? index : nonNullIndex]);
};

const enumMembers = (schema: Raw): Member[] => {
  const values = list(schema["enum"]);

  const metadataOf = (...keys: string[]) =>
    keys
      .map((key) => schema[key])
      .find((value) => value !== undefined && value !== null);

  const names = metadataOf(
    "x-enumNames",
    "x-enum-varnames",
    "x-enum-names",
    "x-enumnames",
    "xEnumNames"
  );

  const descriptions = metadataOf(
    "x-enumDescriptions",
    "x-enum-descriptions",
    "x-enumdescriptions",
    "xEnumDescriptions"
  );

  let nonNullIndex = 0;

  return values.map((value, index) => {
    const member = {
      value,
      index,
      label: metadata(names, value, index, nonNullIndex, values.length),
      description: metadata(
        descriptions,
        value,
        index,
        nonNullIndex,
        values.length
      ),
    };

    if (value !== null) {
      nonNullIndex += 1;
    }

    return member;
  });
};

const memberOf = (value: JsonValue): Member => ({
  value,
  index: 0,
  label: "",
  description: "",
});

function equalJson(
  left: JsonValue,
  right: JsonValue | undefined,
  comparedPairs = new Map<object, Set<object>>()
): boolean {
  if (left === right) {
    return true;
  }

  if (
    !(Array.isArray(left) || isRecord(left)) ||
    !(Array.isArray(right) || isRecord(right))
  ) {
    return false;
  }

  const matches = comparedPairs.get(left) ?? new Set<object>();

  if (matches.has(right)) {
    return true;
  }

  comparedPairs.set(left, matches.add(right));

  if (Array.isArray(left)) {
    return (
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => equalJson(item, right[index], comparedPairs))
    );
  }

  return (
    !Array.isArray(right) &&
    Object.keys(left).length === Object.keys(right).length &&
    Object.entries(left).every(
      ([key, item]) =>
        Object.hasOwn(right, key) && equalJson(item, right[key], comparedPairs)
    )
  );
}

export function literals(schema: Raw) {
  const constant = schema["const"];

  if (Array.isArray(schema["enum"])) {
    const members = enumMembers(schema);

    return constant === undefined
      ? members
      : members.filter(({ value }) => equalJson(value, constant));
  }

  return constant === undefined ? undefined : [memberOf(constant)];
}

function ownCandidates(schema: Raw) {
  const members = literals(schema);

  if (members) {
    return members;
  }

  const types = typesOf(schema);

  return types.length &&
    types.every((type) => type === "null" || type === "boolean")
    ? [true, false, null].map(memberOf)
    : undefined;
}

const composite = ({ value }: Member) =>
  isRecord(value) || Array.isArray(value);

interface LiteralResult<T> {
  value: T;
  height: number;
}

// Both traversals stay on the same instance. A back edge would disappear
// from alias analysis if we replaced the entire schema with its literals.
function foldLiterals<T>(
  expand: (node: NodeRef, visit: (child: NodeRef) => T) => T
) {
  const active = new Set<string>();
  const complete = new Map<string, LiteralResult<T>>();

  function visit(node: NodeRef, depth: number): LiteralResult<T> {
    if (active.has(node.id)) {
      throw schemaAliasCycle(node);
    }

    const previous = complete.get(node.id);
    checkSchemaDepth(node, depth + (previous?.height ?? 0));

    if (previous) {
      return previous;
    }

    active.add(node.id);
    let height = 0;

    const value = expand(node, (child) => {
      const result = visit(child, depth + 1);
      height = Math.max(height, 1 + result.height);

      return result.value;
    });

    active.delete(node.id);

    const result = { value, height };
    complete.set(node.id, result);

    return result;
  }

  return (root: NodeRef) => visit(root, 0).value;
}

// Find a finite upper bound first. A single bounded branch suffices for an
// intersection, whereas every branch of a choice must be bounded.
function candidates(
  graph: Graph,
  node: NodeRef,
  visit: (child: NodeRef) => Member[] | undefined
): Member[] | undefined {
  if (node.value === false) {
    return [];
  }

  const schema = node.value;

  if (!isRecord(schema)) {
    return undefined;
  }

  const ref = schema["$ref"];

  if (isString(ref)) {
    const inherited = visit(constraintTarget(graph, graph.resolve(node, ref)));

    if (
      !graph.dialect.jsonSchema2020 ||
      (inherited && !Array.isArray(schema["enum"]))
    ) {
      return inherited;
    }
  }

  const own = ownCandidates(schema);

  if (own) {
    return own;
  }

  for (const index of list(schema["allOf"]).keys()) {
    const branch = visit(graph.child(node, "allOf", index));

    if (branch) {
      return branch;
    }
  }

  for (const key of ["oneOf", "anyOf"]) {
    if (!Array.isArray(schema[key])) {
      continue;
    }

    const options = new Set<Member>();

    const bounded = schema[key].every((_, index) => {
      const option = visit(graph.child(node, key, index));

      if (!option || option.some(composite)) {
        return false;
      }

      // Repeated paths to the same declaration share its members. The
      // predicate below still counts every branch, including oneOf duplicates.
      for (const member of option) {
        options.add(member);
      }

      return true;
    });

    if (bounded) {
      return [...options];
    }
  }

  // Only a bare inner negation guarantees this bound. For example,
  // not: { type: "string", not: { enum: ["a"] } } also accepts numbers.
  const negative = schema["not"];

  if (
    isRecord(negative) &&
    Object.keys(negative).length === 1 &&
    negative["not"] !== undefined
  ) {
    return visit(graph.child(node, "not", "not"));
  }

  return undefined;
}

function localPredicate(
  graph: Graph,
  node: NodeRef,
  schema: Raw
): Predicate<JsonValue> {
  const types = typesOf(schema);
  const check = scalarPredicate(graph, node, schema);
  const nullable = legacyNullable(graph, schema);
  const values = schema["enum"];
  const allowed = Array.isArray(values) ? new Set(values) : undefined;
  const constant = schema["const"];

  if (
    (unsafeInteger(constant) || list(values).some(unsafeInteger)) &&
    int64Type(conjuncts(graph, node))
  ) {
    throw impreciseLiteral(node);
  }

  return (value) => {
    if (nullable && value === null) {
      return true;
    }

    if (types.length && !types.some((type) => valueMatches(value, type))) {
      return false;
    }

    if (allowed && !allowed.has(value)) {
      return false;
    }

    return (constant === undefined || value === constant) && check(value);
  };
}

export function predicates(
  graph: Graph,
  exclude?: (schema: Raw) => boolean
): (node: NodeRef) => Predicate<JsonValue> {
  const test = exclude && predicates(graph);

  return foldLiterals<Predicate<JsonValue>>((node, visit) => {
    const exclusive =
      isRecord(node.value) && Array.isArray(node.value["oneOf"])
        ? test?.(node)
        : undefined;

    const check = schemaPredicate(
      graph,
      node,
      (schema) =>
        exclude?.(schema) === true
          ? () => false
          : localPredicate(graph, node, schema),
      (child) => visit(constraintTarget(graph, child)),
      test
    );

    // Every call in one traversal tests the same candidate. Remember just
    // that verdict so evaluating a shared predicate also takes linear work.
    let last: JsonValue | undefined;
    let result: boolean | null = null;

    return (value) => {
      if (!Object.is(last, value)) {
        result = exclusive?.(value) === false ? false : check(value);
        last = value;
      }

      return result;
    };
  });
}

const int64Format = (schema: Raw) => schema["format"] === "int64";

export function integerLiterals({ graph, rules }: TranslationContext) {
  const values = new Set<number>();

  if (rules?.literals !== true) {
    return values;
  }

  const ordinary = predicates(graph, int64Format);

  const fallback = predicates(
    graph,
    (schema) =>
      int64Format(schema) ||
      schema["const"] !== undefined ||
      Array.isArray(schema["enum"])
  );

  const layers = schemaLayers(graph, rules.roots, "allOf", constraintTarget);

  const integer = kindAnalysis(graph, "integer").evaluate;

  const alternatives = (nodes: NodeRef | NodeRef[]) =>
    schemaLayers(graph, nodes, "alternatives", constraintTarget, integer);

  for (const group of branchGroups(graph, layers)) {
    if (
      !Array.isArray(group) ||
      !alternatives(group).some(({ schema }) => int64Format(schema))
    ) {
      continue;
    }

    for (const branch of group) {
      const declared = alternatives(branch).flatMap(({ schema }) => [
        schema["const"],
        ...list(schema["enum"]),
      ]);

      for (const value of declared) {
        if (
          isNumber(value) &&
          Number.isInteger(value) &&
          ordinary(branch)(value) === true &&
          fallback(branch)(value) === false
        ) {
          values.add(value);
        }
      }
    }
  }

  return values;
}

const impreciseLiteral = (node: NodeRef) =>
  new GenerationError(
    "INPUT_SCHEMA",
    "An int64 constant or enum member is outside the safe integer range.",
    node.location
  );

function checkInt64(node: NodeRef, value: number) {
  if (!Number.isSafeInteger(value)) {
    throw impreciseLiteral(node);
  }
}

function integerConstraints(graph: Graph, node: NodeRef) {
  const layers = [...conjuncts(graph, node)];

  return {
    base: integerDeclaration(layers),
    groups: [...branchGroups(graph, layers)],
  };
}

function literalInt64(
  graph: Graph,
  roots: NodeRef[],
  cache: Map<string, ReturnType<typeof integerConstraints>>,
  matches: Predicate<NodeRef>,
  alternatives?: NodeRef[]
): Member["int64"] {
  const declaration = foldLiterals<ReturnType<typeof integerDeclaration>>(
    (node, visit) => {
      let constraints = cache.get(node.id);

      if (!constraints) {
        constraints = integerConstraints(graph, node);
        cache.set(node.id, constraints);
      }

      const result = { ...constraints.base };

      for (const group of matchingBranches(constraints.groups, matches)) {
        const options = group.map((branch) =>
          visit(constraintTarget(graph, branch))
        );

        result.integer ||= options.every((option) => option.integer);
        result.format ||= options.every((option) => option.format);
      }

      return result;
    }
  );

  const declarations = roots.map(declaration);

  const integer = declarations.some((part) => part.integer);
  const format = declarations.some((part) => part.format);

  if (integer && format) {
    return true;
  }

  for (const arm of alternatives ?? []) {
    if (matches(arm) !== false) {
      const other = declaration(arm);

      if ((integer || other.integer) && (format || other.format)) {
        return "conditional";
      }
    }
  }

  return undefined;
}

function filterMembers(
  graph: Graph,
  node: NodeRef,
  members: Member[] | undefined,
  scope?: TranslationContext["rules"]
): Member[] | undefined {
  // Composite literals need the full object or array validator, including nested constraints.
  if (!members || members.some(composite)) {
    return undefined;
  }

  // A referenced or inherited enum may be nullable even when the enclosing node is not.
  if (
    !graph.dialect.jsonSchema2020 &&
    !members.some(({ value }) => value === null)
  ) {
    members.push(memberOf(null));
  }

  const predicate = predicates(graph);
  const accepts = predicate(node);
  const roots = scope?.roots ?? [node];
  const alternatives = scope?.integerChoice?.literalAlternatives;
  const siblingChecks = scope?.roots.map(predicate) ?? [];
  const cache = new Map<string, ReturnType<typeof integerConstraints>>();
  const allowed: Member[] = [];

  for (const member of members) {
    const { value } = member;

    if (
      accepts(value) === false ||
      siblingChecks.some((check) => check(value) === false)
    ) {
      continue;
    }

    allowed.push(member);

    if (isNumber(value) && Number.isInteger(value)) {
      const matches = (branch: NodeRef) =>
        predicate(constraintTarget(graph, branch))(value);

      const projection =
        scope?.int64 === true ||
        literalInt64(graph, roots, cache, matches, alternatives);

      if (projection !== undefined) {
        checkInt64(node, value);
        member.int64 = projection;
      }
    }
  }

  return allowed;
}

function literalBounds(graph: Graph) {
  return foldLiterals<Member[] | undefined>((node, visit) =>
    candidates(graph, node, visit)
  );
}

// Count repeated references separately for oneOf, while sharing each
// branch's candidate analysis with the final evaluation of the choice.
export function finiteChoice(
  graph: Graph,
  node: NodeRef,
  schema: Raw
): Member[] | undefined {
  const branches = list(schema["oneOf"]);

  if (!branches.length) {
    return undefined;
  }

  const lookup = literalBounds(graph);
  let count = 0;

  try {
    for (const index of branches.keys()) {
      const members = lookup(graph.child(node, "oneOf", index));

      if (!members || members.some(composite)) {
        return undefined;
      }

      count += members.length;

      if (count * branches.length > 65_536) {
        return undefined;
      }
    }

    return filterMembers(graph, node, lookup(node));
  } catch (error) {
    // This proof is optional. Normal translation handles inherited
    // discriminator bases and long aliases, and rejects invalid cycles.
    if (
      error instanceof GenerationError &&
      (error.code === "SCHEMA_ALIAS_CYCLE" || error.code === "SCHEMA_DEPTH")
    ) {
      return undefined;
    }

    throw error;
  }
}

export function finite(
  graph: Graph,
  node: NodeRef,
  scope?: TranslationContext["rules"]
) {
  return filterMembers(graph, node, literalBounds(graph)(node), scope);
}

export function projectLiteral(
  { graph, node, rules }: TranslationContext,
  value: JsonValue
) {
  const predicate = predicates(graph);
  const cache = new Map<string, ReturnType<typeof integerConstraints>>();

  function project(
    item: JsonValue,
    required: NodeRef[],
    possible: NodeRef[],
    depth: number
  ): LiteralInt64 | undefined {
    checkSchemaDepth(node, depth);

    if (isNumber(item)) {
      const matches = (branch: NodeRef) =>
        predicate(constraintTarget(graph, branch))(item);

      const exact =
        int64Type(literalLayers(graph, required, "unconditional")) ||
        literalInt64(graph, required, cache, matches) === true;

      if (
        !exact &&
        !literalLayers(graph, possible, "declarations").some(
          ({ node: option }) => int64Type(conjuncts(graph, option))
        )
      ) {
        return undefined;
      }

      if (!Number.isInteger(item)) {
        return undefined;
      }

      checkInt64(node, item);

      return exact ? true : "conditional";
    }

    if (!(Array.isArray(item) || isRecord(item))) {
      return undefined;
    }

    const definite = literalChildren(graph, required, item, "unconditional");
    const options = literalChildren(graph, possible, item, "declarations");
    const entries: [string, LiteralInt64][] = [];

    for (const [name, child] of Object.entries(item)) {
      const children = options.get(name);

      if (!children || children.length === 0) {
        continue;
      }

      const projected = project(
        child,
        definite.get(name) ?? [],
        children,
        depth + 1
      );

      if (projected !== undefined) {
        entries.push([name, projected]);
      }
    }

    return entries.length ? Object.fromEntries(entries) : undefined;
  }

  const roots = rules?.literals === true ? rules.roots : [node];

  return project(value, roots, roots, 0);
}
