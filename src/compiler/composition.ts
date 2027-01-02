import {
  arrayPositions,
  arrayPrefix,
  fallbackKeyword,
  fields,
  itemsKeyword,
  schemaLayers,
} from "../dialects/positions.ts";
import {
  conditionalBranches,
  constantMatch,
  evaluateSchema,
  kindAnalysis,
  legacyNullable,
  scalarChecks,
  typesOf,
} from "../dialects/predicate.ts";
import type { Predicate } from "../dialects/predicate.ts";
import {
  inheritIntegerDigits,
  isBoolean,
  isNumber,
  isRecord,
  isString,
  list,
  strings,
} from "../input/values.ts";
import type { Direction, Graph, JsonValue, NodeRef, Raw } from "../ir.ts";
import type { TranslationContext } from "./containers.ts";
import { emptyObjectWitness } from "./discriminator.ts";
import { checkSchemaDepth, constraintTarget } from "./limits.ts";
import {
  canOverlap,
  checkPatternBounds,
  checkSharedBounds,
  predicateScope,
  hasUncertainBounds,
  int64Type,
  integerDeclaration,
  numericChecks,
  unsafeInteger,
} from "./numbers.ts";
import type { PatternScope } from "./numbers.ts";
import type { AnnotationGroup } from "./property-choices.ts";
import { annotationGroups } from "./property-choices.ts";
import { typeProductLimit } from "./type-products.ts";
import type { AnnotationKeys, TypeExpr } from "./types.ts";

// Only references and allOf constrain the same value unconditionally.
export const conjuncts = (graph: Graph, root: NodeRef) =>
  schemaLayers(graph, root, "allOf", constraintTarget);

export const hasPatterns = (schema: Raw) =>
  isRecord(schema["patternProperties"]) &&
  Object.keys(schema["patternProperties"]).length > 0;

const propertyNames = ({ properties }: Raw) =>
  isRecord(properties) ? Object.keys(properties) : [];

// Accept literal text, escaped regexp punctuation and optional anchors.
const literalPattern =
  /^(?<start>\^)?(?<text>(?:[^\\^$.*+?()[\]{}|]|\\[\\^$.*+?()[\]{}|/])*)(?<end>\$)?$/u;

export function patternKey(
  source: string
): { name: string; prefix: boolean; suffix: boolean } | undefined {
  const parts = literalPattern.exec(source === "(?:)" ? "" : source)?.groups;
  const text = parts?.["text"];

  const prefix = parts?.["end"] === undefined;
  const suffix = parts?.["start"] === undefined;

  // Unicode regexps cannot match half of a surrogate pair at a wildcard.
  if (text === undefined || ((prefix || suffix) && !text.isWellFormed())) {
    return undefined;
  }

  return {
    name: text.replaceAll(/\\(?<char>.)/gu, "$<char>"),
    prefix,
    suffix,
  };
}

function literalPatternName(source: string) {
  const key = patternKey(source);

  return key && !key.prefix && !key.suffix ? key.name : undefined;
}

export function groupPatterns<T extends { key: string; pattern: RegExp }>(
  patterns: T[]
) {
  const groups = Map.groupBy(patterns, ({ key }) => literalPatternName(key));
  const others = groups.get(undefined) ?? [];
  const names = new Set(groups.keys().filter(isString));

  function matching(name: string) {
    return [
      ...(groups.get(name) ?? []),
      ...others.filter(({ pattern }) => pattern.test(name)),
    ];
  }

  return { names, others, matching };
}

function patternNames(schema: Raw) {
  const patterns = schema["patternProperties"];

  return isRecord(patterns)
    ? Object.keys(patterns).map(literalPatternName)
    : [];
}

function closedKeys(schema: Raw) {
  if (schema[fallbackKeyword(schema)] !== false) {
    return null;
  }

  const names = patternNames(schema);

  return names.every(isString) ? [...propertyNames(schema), ...names] : null;
}

// An open arm cannot fail if it only tests optional keys forbidden by
// the parent. Count occurrences, even when two references share a target.
export function closedObjectOverlap(
  { graph, schema }: TranslationContext,
  branches: NodeRef[]
) {
  if (schema["type"] !== "object" || legacyNullable(graph, schema)) {
    return false;
  }

  const keys = closedKeys(schema);

  if (!keys) {
    return false;
  }

  const allowed = new Set(keys);
  const known = new Map<string, boolean>();

  function covers(value: JsonValue | undefined) {
    if (!isRecord(value)) {
      return value === true && graph.dialect.jsonSchema2020;
    }

    const { type, additionalProperties } = value;

    if (type !== undefined && type !== "object") {
      return false;
    }

    return (
      (additionalProperties === undefined || additionalProperties === true) &&
      onlyKeywords(value, ["type", "properties", "additionalProperties"]) &&
      propertyNames(value).every((name) => !allowed.has(name))
    );
  }

  let found = false;

  for (const branch of branches) {
    const { id, value } = constraintTarget(graph, branch);
    const match = known.get(id) ?? covers(value);
    known.set(id, match);

    if (match && found) {
      return true;
    }

    found ||= match;
  }

  return false;
}

export function parameterObjects(graph: Graph) {
  const objects = kindAnalysis(graph, "object");
  const results = new Map<string, boolean | null>();

  // Consider objects with a name absent from every declaration. The same
  // fact applies to each use of a shared schema, including choice branches.
  const other = (schema: Raw) =>
    closedKeys(schema) ? false : objects.local(schema);

  return (node: NodeRef) => {
    if (objects.evaluate(node) === false) {
      return null;
    }

    if (evaluateSchema(graph, node, other, results) !== false) {
      return "open";
    }

    // keyof (A & B) includes names from either side. A closed conjunct
    // allows only its own names, even beside an open index signature.
    let allowed: Set<string> | undefined;

    for (const { schema } of conjuncts(graph, node)) {
      const names = closedKeys(schema);

      if (names) {
        const keys = new Set(names);

        allowed = allowed?.intersection(keys) ?? keys;
      }
    }

    // Without a common bound, check the keys of each closed alternative.
    return allowed ? [...allowed].toSorted() : "closed";
  };
}

type ClosedKeys = string[] | "closed";

export type ClosedBound = ClosedKeys | { exclusive: ClosedKeys };

export function closedBodyKeys(
  graph: Graph,
  node: NodeRef,
  bound: ClosedKeys
): ClosedBound {
  const names = bound === "closed" ? undefined : new Set(bound);

  const possible = (arm: JsonValue) =>
    arm !== false &&
    (!names ||
      !isRecord(arm) ||
      strings(arm["required"]).every((key) => names.has(key)));

  // A union cannot check the match count of oneOf. A required key
  // forbidden by the enclosing object can rule out an entire branch.
  const layers = schemaLayers(graph, node, "declarations", constraintTarget);

  const exclusive = layers.some(
    ({ schema }) => list(schema["oneOf"]).filter(possible).length > 1
  );

  return exclusive ? { exclusive: bound } : bound;
}

export function hidden(node: NodeRef, graph: Graph, direction: Direction) {
  const key = direction === "input" ? "readOnly" : "writeOnly";

  if (isRecord(node.value) && node.value[key] === true) {
    return true;
  }

  for (const { schema } of conjuncts(graph, node)) {
    if (schema[key] === true) {
      return true;
    }
  }

  return false;
}

export function unicodePattern(pattern: string) {
  try {
    return new RegExp(pattern, "u");
  } catch {
    return null;
  }
}

export function propertyPatterns(graph: Graph, node: NodeRef) {
  const patterns = graph.child(node, "patternProperties");

  return Object.keys(fields(patterns))
    .toSorted()
    .map((key) => ({
      key,
      pattern: unicodePattern(key),
      child: graph.child(patterns, key),
    }));
}

export function containerHint(schema: Raw) {
  if (
    [
      "properties",
      "patternProperties",
      "unevaluatedProperties",
      "additionalProperties",
      "propertyNames",
    ].some((key) => schema[key] !== undefined) ||
    list(schema["required"]).length
  ) {
    return "object";
  }

  return schema[itemsKeyword(schema)] !== undefined ||
    schema["prefixItems"] !== undefined
    ? "array"
    : undefined;
}

export const hasUntypedContainer = (schema: Raw) =>
  schema["type"] === undefined && containerHint(schema) !== undefined;

export const remainingItems = Symbol("items");
export const matchingProperties = Symbol("patternProperties");
export const otherProperties = Symbol("additionalProperties");

type Position =
  | string
  | number
  | typeof remainingItems
  | NodeRef
  | typeof matchingProperties
  | typeof otherProperties;

interface ConditionalPositions {
  selected: Map<Position, NodeRef[]>;
  candidates: NodeRef[];
  prefixLength: number;
}

interface ObjectKeys {
  declared: Set<string>;
  restricted: boolean;
  required: Set<string>;
  hidden: Set<string>;
  exclusive: { id: string; name: string; required: boolean } | undefined;
  conditions: NodeRef[];
  forcedBranches: Set<string> | null;
  directional: {
    object: boolean;
    branches: Map<string, string[]>;
    alternatives: Map<string, HiddenArm[]>;
    siblings: Map<string, HiddenFields>;
    parent: Composition | undefined;
    selected: string | undefined;
    project: boolean;
    annotationBudget: number;
    active: Set<string>;
  } | null;
}

type DictionaryAssignments = Map<string, Map<string, boolean>>;

export interface Composition {
  oneOfWinner?: { id: string; index: number };
  key: string;
  roots: NodeRef[];
  namedTargets: Set<string>;
  literals: boolean;
  integerLiterals: boolean;
  int64: boolean;
  integerChoice:
    | {
        types: string[] | undefined;
        canEmitBigInt: boolean;
        conditional: boolean;
        literalAlternatives?: NodeRef[];
      }
    | undefined;
  selectedInteger: string[] | undefined;
  sharedInt64Root?: string;
  objectBranches: Map<string, NodeRef[]> | null;
  taggedIntegers?: TaggedInteger[];
  inheritedTags?: Map<NodeRef, ReturnType<typeof inheritedTagIndex>>;
  arrayBranches?: Map<string, Composition | undefined>;
  projectKeys: boolean;
  dictionaryFields: Map<string, boolean> | null;
  dictionaryExceptions: Set<string> | null;
  dictionaryAssignments: DictionaryAssignments | undefined;
  int64Index: Set<string> | "all" | undefined;
  plainPatterns?: Set<string>;
  patternNumbers?: Map<string, PatternNumber>;
  container: "array" | "object" | "mixed" | undefined;
  declared: Set<string>;
  keys: ObjectKeys | undefined;
  branch: boolean;
  localSelectors?: true;
  inactiveIntegers?: Map<string, IntegerFallback>;
  projections: Map<string, TypeExpr>;
  prefixLength: number;
  dictionaries?: Map<string, Composition>;
  children: Map<Position, Composition>;
}

const restrictsKeys = (schema: Raw) =>
  schema["additionalProperties"] === false ||
  schema["propertyNames"] !== undefined;

const projectable = (value: JsonValue | undefined) =>
  isNumber(value) || isRecord(value) || Array.isArray(value);

const hasProjectableLiteral = (schema: Raw) =>
  projectable(schema["const"]) || list(schema["enum"]).some(projectable);

type LiteralMode = "unconditional" | "declarations";

export function literalLayers(
  graph: Graph,
  roots: NodeRef[],
  mode: LiteralMode,
  purpose: "projection" | "annotations" = "projection"
) {
  const layers = new Map<string, Layer>();
  const pending = [roots];

  for (const batch of pending) {
    for (const { node, schema } of schemaLayers(
      graph,
      batch,
      mode,
      constraintTarget
    )) {
      if (layers.has(node.id)) {
        continue;
      }

      layers.set(node.id, { node, schema });

      // JSON Schema Core §10.2.2.1 collects if annotations even without then.
      const includeGuard =
        purpose === "annotations" || schema["then"] !== undefined;

      if (
        includeGuard &&
        isRecord(schema["if"]) &&
        (mode === "declarations" || schema["else"] === false)
      ) {
        pending.push([graph.child(node, "if")]);
      }
    }
  }

  return [...layers.values()];
}

const declaresLiteral = ({ schema }: Layer) =>
  schema["enum"] !== undefined || schema["const"] !== undefined;

const declaresIntegerLiteral = ({ schema }: Layer) =>
  Number.isInteger(schema["const"]) ||
  list(schema["enum"]).some(Number.isInteger);

function literalScope(
  graph: Graph,
  roots: NodeRef[],
  rules?: Pick<Composition, "int64" | "integerChoice">,
  atBranchRoot = false
) {
  if (rules?.integerChoice?.literalAlternatives) {
    return { literals: true, integerLiterals: true };
  }

  const declarations = literalLayers(graph, roots, "declarations");

  const literals = declarations.some(({ schema }) =>
    hasProjectableLiteral(schema)
  );

  const integerLiterals =
    rules?.int64 === true
      ? !atBranchRoot || declarations.some(declaresLiteral)
      : literals && int64Type(declarations);

  return { literals, integerLiterals };
}

function mixedArrayChoice(graph: Graph, roots: NodeRef | NodeRef[]) {
  const arrays = kindAnalysis(graph, "array");
  const objects = kindAnalysis(graph, "object");

  const layers = schemaLayers(
    graph,
    roots,
    "alternatives",
    constraintTarget,
    objects.evaluate
  );

  return layers.some(({ node, schema }) => {
    const branches = list(schema["oneOf"]).map((_, index) =>
      graph.child(node, "oneOf", index)
    );

    const winners = branches.filter(
      (branch) => objects.evaluate(branch) !== false
    );

    return (
      winners.length === 1 &&
      branches.filter((branch) => arrays.evaluate(branch) !== false).length > 1
    );
  });
}

function hasSiblings(graph: Graph, root: NodeRef, schema: Raw) {
  if (!graph.dialect.jsonSchema2020 || !isString(schema["$ref"])) {
    return false;
  }

  const count =
    schema["minProperties"] !== undefined ||
    schema["maxProperties"] !== undefined;

  if (count && mixedArrayChoice(graph, root)) {
    return true;
  }

  return (
    [
      "type",
      "format",
      "properties",
      "patternProperties",
      "unevaluatedProperties",
      "required",
      "prefixItems",
      "unevaluatedItems",
      "contains",
      "if",
      "dependentRequired",
      "dependentSchemas",
      "oneOf",
      "anyOf",
      "not",
      "items",
      "additionalProperties",
    ].some((key) => schema[key] !== undefined) ||
    restrictsKeys(schema) ||
    hasProjectableLiteral(schema)
  );
}

interface Layer {
  node: NodeRef;
  schema: Raw;
}

function containerScope(
  graph: Graph,
  layers: Layer[],
  roots: NodeRef[]
): Composition["container"] {
  let container: Composition["container"];
  let untyped = 0;

  for (const { schema } of layers) {
    const { type } = schema;

    if (
      (type === "object" || type === "array") &&
      !legacyNullable(graph, schema)
    ) {
      container = type;
    } else if (
      !container &&
      typesOf(schema).some((name) => name === "object" || name === "array")
    ) {
      container = "mixed";
    } else if (hasUntypedContainer(schema)) {
      untyped += 1;
    }
  }

  if (!untyped) {
    return undefined;
  }

  // An x-nullable reference or enclosing allOf can admit null even when
  // its expanded target has an explicit container type.
  if (!graph.dialect.jsonSchema2020 && container && container !== "mixed") {
    const nullable = kindAnalysis(graph, "null");

    if (roots.every((root) => nullable.evaluate(root) !== false)) {
      return "mixed";
    }
  }

  if (container || untyped === 1) {
    return container;
  }

  const references = layers.flatMap(({ schema }) =>
    list(schema["allOf"]).filter(
      (part) => isRecord(part) && isString(part["$ref"])
    )
  );

  return references.length > 1 ? "mixed" : undefined;
}

function namedTargets(graph: Graph, layers: Layer[]) {
  const seen = new Set<string>();
  const named = new Set<string>();

  for (const { node, schema } of layers) {
    if (isString(schema["$ref"]) && schema["not"] !== undefined) {
      const target = graph.resolve(node, schema["$ref"]);

      if (mixedArrayChoice(graph, target)) {
        named.add(constraintTarget(graph, target).id);
      }
    }

    for (const index of list(schema["allOf"]).keys()) {
      let child = graph.child(node, "allOf", index);

      while (isRecord(child.value) && isString(child.value["$ref"])) {
        child = constraintTarget(
          graph,
          graph.resolve(child, child.value["$ref"])
        );

        if (seen.has(child.id)) {
          named.add(child.id);
          break;
        }

        seen.add(child.id);
      }
    }
  }

  return named;
}

function groupProperties(
  graph: Graph,
  layers: Layer[],
  properties: Map<string, NodeRef[]>,
  assignments?: DictionaryAssignments
) {
  const extras: NodeRef[] = [];
  const dynamic: PatternScope[] = [];
  let dictionaries = 0;

  for (const { node, schema } of layers) {
    const patterns = propertyPatterns(graph, node).flatMap(
      ({ key, pattern, child }) =>
        pattern === null ? [] : [{ key, pattern, child }]
    );

    const keyword = fallbackKeyword(schema);

    const extra = isRecord(schema[keyword])
      ? graph.child(node, keyword)
      : undefined;

    dynamic.push(...patterns);

    if (extra) {
      if (patterns.length) {
        dynamic.push({ child: extra });
      } else {
        extras.push(extra);
      }
    }

    if (!extra && !patterns.length) {
      continue;
    }

    dictionaries += 1;

    const local = fields(graph.child(node, "properties"));
    const { matching } = groupPatterns(patterns);

    const names = assignments?.get(node.id) ?? properties;

    for (const name of names.keys()) {
      const matches = matching(name).map(({ child }) => child);

      if (extra && !matches.length && !Object.hasOwn(local, name)) {
        matches.push(extra);
      }

      properties.get(name)?.push(...matches);
    }
  }

  return { extras, dynamic, dictionaries };
}

function groupItems(graph: Graph, layers: Layer[], prefix: NodeRef[][]) {
  const items: NodeRef[] = [];

  const positions = layers.map(({ node, schema }) =>
    arrayPositions(graph, node, schema)
  );

  for (const { at, count } of positions) {
    for (const [index, group] of prefix.slice(0, count).entries()) {
      group.push(at(index));
    }
  }

  for (const { count, tail } of positions) {
    if (tail && isRecord(tail.value)) {
      items.push(tail);

      for (const group of prefix.slice(count)) {
        group.push(tail);
      }
    }
  }

  return items;
}

const containsSchema = (graph: Graph, schema: Raw) =>
  graph.dialect.jsonSchema2020 ? schema["contains"] : undefined;

function literalPositions(
  graph: Graph,
  layers: Layer[],
  value: JsonValue[] | Raw,
  mode: LiteralMode
) {
  const groups = new Map<string, NodeRef[]>();

  if (Array.isArray(value)) {
    const items = value.map((): NodeRef[] => []);
    groupItems(graph, layers, items);

    for (const { node, schema } of layers) {
      const contains = containsSchema(graph, schema);

      if (contains !== true && !isRecord(contains)) {
        continue;
      }

      const child = graph.child(node, "contains");
      const required = (schema["minContains"] ?? 1) === value.length;

      if (
        required ||
        mode === "declarations" ||
        constantMatch(graph, child) === true
      ) {
        for (const group of items) {
          group.push(child);
        }
      }
    }

    for (const [index, group] of items.entries()) {
      groups.set(String(index), group);
    }
  } else {
    const applicable = layers.filter(({ schema }) =>
      strings(schema["required"]).every((name) => Object.hasOwn(value, name))
    );

    for (const name of Object.keys(value)) {
      groups.set(
        name,
        applicable.flatMap(({ node, schema }) => {
          const { properties } = schema;

          return isRecord(properties) && Object.hasOwn(properties, name)
            ? [graph.child(node, "properties", name)]
            : [];
        })
      );
    }

    groupProperties(graph, applicable, groups);
  }

  return groups;
}

export function literalChildren(
  graph: Graph,
  roots: NodeRef[],
  value: JsonValue[] | Raw,
  mode: LiteralMode
) {
  const layers = literalLayers(graph, roots, mode);
  const groups = literalPositions(graph, layers, value, mode);

  const keyword = Array.isArray(value)
    ? "unevaluatedItems"
    : "unevaluatedProperties";

  const fallback = Array.isArray(value) ? "items" : "additionalProperties";

  const coverage = mode === "unconditional" ? "declarations" : "unconditional";

  for (const { node } of layers.filter(({ schema }) =>
    isRecord(schema[keyword])
  )) {
    const scope = literalLayers(graph, [node], coverage, "annotations");

    if (
      scope.some(
        (layer) =>
          layer.schema[fallback] !== undefined ||
          (layer.node.id !== node.id && layer.schema[keyword] !== undefined)
      )
    ) {
      continue;
    }

    const evaluated = literalPositions(graph, scope, value, coverage);
    const child = graph.child(node, keyword);

    for (const [name, group] of groups) {
      if (evaluated.get(name)?.length === 0) {
        group.push(child);
      }
    }
  }

  return groups;
}

function formattedDictionaries(
  graph: Graph,
  layers: Layer[],
  keys = new Map<string, NodeRef[]>()
) {
  const { dynamic, extras } = groupProperties(graph, layers, keys);
  dynamic.push(...extras.map((child) => ({ child })));

  return dynamic.filter(({ child }) =>
    hasInt64Format(graph, [child], "projectedDeclarations")
  );
}

function branchDictionaries(
  graph: Graph,
  branches: NodeRef[],
  properties: Map<string, NodeRef[]>,
  selected: Map<Position, NodeRef[]>,
  targets: PatternScope[]
) {
  const dictionaries = schemaLayers(
    graph,
    branches,
    "declarations",
    constraintTarget
  )
    .filter(({ schema }) => dictionary(schema))
    .toArray();

  if (!dictionaries.length) {
    return;
  }

  const keys = new Map<string, NodeRef[]>(
    properties.keys().map((name) => [name, []])
  );

  const sources = formattedDictionaries(graph, dictionaries, keys);

  if (!sources.length) {
    return;
  }

  const eligible = new Set(sources.map(({ child }) => child));
  selected.set(otherProperties, [...eligible]);

  for (const [name, group] of keys) {
    if (group.some((child) => eligible.has(child))) {
      selected.set(name, [...(selected.get(name) ?? []), ...group]);
    }
  }

  for (const { pattern, child } of targets) {
    const matches = sources.flatMap((source) =>
      canOverlap(pattern, source.pattern) ? [source.child] : []
    );

    if (matches.length) {
      selected.set(child, matches);
    }
  }
}

function int64Index(graph: Graph, layers: Layer[]): Composition["int64Index"] {
  if (!layers.some(({ schema }) => hasPatterns(schema))) {
    return undefined;
  }

  let exceptions: Set<string> | undefined;

  for (const { node, schema } of layers) {
    const values =
      isRecord(schema["additionalProperties"]) && !hasPatterns(schema)
        ? [...conjuncts(graph, graph.child(node, "additionalProperties"))]
        : [];

    if (!int64Type(values)) {
      continue;
    }

    const names = new Set(propertyNames(schema));

    if (
      !names.size &&
      values.some(
        (part) =>
          part.schema["type"] === "integer" &&
          !legacyNullable(graph, part.schema)
      )
    ) {
      return "all";
    }

    exceptions = exceptions?.intersection(names) ?? names;
  }

  return exceptions;
}

function selectedFormat(
  graph: Graph,
  siblings: NodeRef[],
  selected?: NodeRef[]
) {
  if (!selected || !selected.length) {
    return false;
  }

  const { integer, format } = integerDeclaration(
    schemaLayers(graph, selected, "allOf", constraintTarget)
  );

  return (
    (integer || format) &&
    int64Type(schemaLayers(graph, siblings, "allOf", constraintTarget))
  );
}

function selectedDictionaryKeys(
  graph: Graph,
  layers: Layer[],
  forced: Set<string> | null,
  names: Set<string>
) {
  const selected = new Map<string, NodeRef[]>();

  if (names.size && forced && forced.size > 0) {
    const roots = layers.flatMap(({ node }) =>
      forced.has(node.id) ? [node] : []
    );

    const active = [...schemaLayers(graph, roots, "allOf", constraintTarget)];

    for (const name of names) {
      selected.set(name, []);
    }

    groupProperties(graph, active, selected);
  }

  return selected;
}

// Optional literal patterns have names in the generated types but are not
// runtime declarations. A selected arm can supply an integer or its format.
function projectedProperties(
  graph: Graph,
  layers: Layer[],
  properties: Map<string, NodeRef[]>,
  indexed: Map<string, boolean> | null,
  forced: Set<string> | null
) {
  const names = new Set<string>();

  if (indexed) {
    for (const { schema } of layers) {
      for (const name of patternNames(schema).filter(isString)) {
        if (indexed.has(name) && !properties.has(name)) {
          names.add(name);
          properties.set(name, []);
        }
      }
    }
  }

  const selected = selectedDictionaryKeys(graph, layers, forced, names);

  return (position: Position, siblings: NodeRef[]): "pattern" | undefined =>
    isString(position) &&
    names.has(position) &&
    !selectedFormat(graph, siblings, selected.get(position))
      ? "pattern"
      : undefined;
}

function plainNumberPatterns(
  graph: Graph,
  sources: PatternScope[],
  plain: Set<string>
) {
  let remaining = typeProductLimit;
  const groups = Map.groupBy(sources, ({ pattern }) => pattern?.source);
  const int64Sources: PatternScope[] = [];

  for (const group of groups.values()) {
    const nodes = group.map(({ child }) => child);

    const layers = schemaLayers(graph, nodes, "validation", constraintTarget)
      .take(remaining + 1)
      .toArray();

    remaining -= layers.length;

    if (remaining < 0) {
      return;
    }

    if (int64Type(layers)) {
      int64Sources.push(...group);
    }
  }

  if (sources.length * int64Sources.length > remaining) {
    return;
  }

  for (const { child, pattern } of sources) {
    if (
      pattern &&
      !int64Sources.some((other) => canOverlap(pattern, other.pattern))
    ) {
      plain.add(child.id);
    }
  }
}

function* childGroups(
  graph: Graph,
  layers: Layer[],
  properties: Map<string, NodeRef[]>,
  prefix: NodeRef[][],
  conditional?: ConditionalPositions,
  exceptions: Set<string> | null = null,
  plainPatterns?: Set<string>,
  assignments?: DictionaryAssignments
): Generator<[Position, NodeRef[]]> {
  const indexed = exceptions
    ? new Map(properties.entries().filter(([name]) => exceptions.has(name)))
    : properties;

  const { extras, dynamic, dictionaries } = groupProperties(
    graph,
    layers,
    indexed,
    assignments
  );

  if (
    conditional &&
    conditional.candidates.length &&
    (indexed.size || dictionaries)
  ) {
    branchDictionaries(
      graph,
      conditional.candidates,
      indexed,
      conditional.selected,
      dynamic
    );
  }

  if (conditional && dynamic.length) {
    // Equal patterns constrain the same keys. Each fallback has its own exclusions.
    const patterns = Map.groupBy(
      dynamic,
      ({ pattern, child }) => pattern?.source ?? child
    );

    for (const group of patterns.values()) {
      const siblings = group.map(({ child }) => child);

      const shared =
        siblings.length > 1 &&
        hasInt64Format(graph, siblings, "projectedDeclarations");

      for (const child of siblings) {
        if (shared || conditional.selected.has(child)) {
          yield [child, siblings];
        }
      }
    }
  }

  yield* properties;

  // Only catchalls without patterns are shared unconditionally. Other
  // overlaps depend on the key and must be resolved during validation.
  if (dynamic.length && (dictionaries > 1 || dynamic.length > 1)) {
    const sources = [...dynamic, ...extras.map((child) => ({ child }))];
    checkPatternBounds(graph, sources);

    if (plainPatterns && conditional?.candidates.length === 0) {
      plainNumberPatterns(graph, sources, plainPatterns);
    }

    yield [
      matchingProperties,
      [...dynamic.map(({ child }) => child), ...extras],
    ];
  }

  yield [otherProperties, extras];
  const items = groupItems(graph, layers, prefix);
  yield* prefix.entries();
  yield [remainingItems, items];
}

function declaredPositions(graph: Graph, layers: Layer[], minimum = 0) {
  const properties = new Map<string, NodeRef[]>();
  const contains: NodeRef[] = [];
  let length = minimum;

  for (const { node, schema } of layers) {
    for (const name of Object.keys(fields(graph.child(node, "properties")))) {
      const declarations = properties.get(name) ?? [];

      declarations.push(graph.child(node, "properties", name));
      properties.set(name, declarations);
    }

    if (isRecord(containsSchema(graph, schema))) {
      contains.push(graph.child(node, "contains"));
    }

    length = Math.max(length, arrayPrefix(graph, schema).count);
  }

  const prefix = Array.from({ length }, (): NodeRef[] => []);

  return { properties, prefix, contains };
}

function* predicateGroups(graph: Graph, layers: Layer[]) {
  const { properties, prefix, contains } = declaredPositions(graph, layers);

  for (const [position, group] of childGroups(
    graph,
    layers,
    properties,
    prefix
  )) {
    if (isNumber(position) || position === remainingItems) {
      group.push(...contains);
    }

    if (group.length > 1 && position !== matchingProperties) {
      yield group;
    }
  }
}

function checkConditionalBounds(graph: Graph, roots: NodeRef[]) {
  if (!hasUncertainBounds(graph, roots)) {
    return;
  }

  const scope = predicateScope(graph);
  const pending = [roots];
  const visited = new Set<string>();

  for (const nodes of pending) {
    const layers = [
      ...schemaLayers(scope.graph, nodes, "predicates", constraintTarget),
    ];

    const key = JSON.stringify(layers.map(({ node }) => node.id).toSorted());

    if (visited.has(key)) {
      continue;
    }

    visited.add(key);
    scope.check(layers);

    for (const group of predicateGroups(scope.graph, layers)) {
      pending.push(group);
    }
  }
}

const hasBoundPredicate = (graph: Graph, schema: Raw) =>
  isRecord(schema["not"]) || isRecord(containsSchema(graph, schema));

function intersectsPredicates(graph: Graph, layers: Layer[]) {
  return (
    layers.some(({ schema }) => hasBoundPredicate(graph, schema)) ||
    layers.filter(
      ({ schema }) =>
        schema["anyOf"] !== undefined || schema["oneOf"] !== undefined
    ).length > 1
  );
}

const hasAlternatives = (schema: Raw) =>
  ["anyOf", "oneOf", "dependentSchemas"].some(
    (key) => schema[key] !== undefined
  );

export const hasChoice = (schema: Raw) =>
  schema["if"] !== undefined || hasAlternatives(schema);

interface ChoiceKeys extends AnnotationKeys {
  direct: boolean;
}

type EvaluatedKeys =
  | "open"
  | string[]
  | { patternFields: string[] }
  | ChoiceKeys;

function presenceOnly(schema: Raw) {
  if (schema["if"] !== undefined || schema["dependentSchemas"] !== undefined) {
    return false;
  }

  return ["oneOf", "anyOf"].every((keyword) =>
    list(schema[keyword]).every(
      (arm) => isRecord(arm) && onlyKeywords(arm, ["required"])
    )
  );
}

function directChoice(parent: Raw) {
  const keys = [
    "type",
    "properties",
    "patternProperties",
    "required",
    "unevaluatedProperties",
  ];

  return (
    (parent["type"] === "object" || parent["type"] === undefined) &&
    ["anyOf", "oneOf"].some((keyword) =>
      onlyKeywords(parent, [...keys, keyword])
    )
  );
}

function wrappedChoice(graph: Graph, root: NodeRef) {
  let found = false;

  for (const { schema } of conjuncts(graph, root)) {
    if (schema["anyOf"] !== undefined) {
      if (found || !onlyKeywords(schema, ["anyOf"])) {
        return false;
      }

      found = true;
    } else if (
      !onlyKeywords(schema, [
        "$ref",
        "allOf",
        "type",
        "unevaluatedProperties",
      ]) ||
      (schema["type"] !== undefined && schema["type"] !== "object")
    ) {
      return false;
    }
  }

  return found;
}

// Several successful branches can evaluate keys together. Bound their
// union without treating a presence test as a property annotation.
export function propertyAnnotations(graph: Graph, scope: NodeRef | NodeRef[]) {
  const names = new Set<string>();
  const patterns = new Set<string>();
  let choice: "presence" | "conditional" | undefined;

  for (const { node, schema } of schemaLayers(
    graph,
    scope,
    "annotations",
    constraintTarget
  )) {
    const catchall = ["additionalProperties", "unevaluatedProperties"].some(
      (keyword) =>
        (keyword !== "unevaluatedProperties" || node !== scope) &&
        schema[keyword] !== undefined &&
        schema[keyword] !== false
    );

    if (catchall || schema["$dynamicRef"] !== undefined) {
      return null;
    }

    if (choice !== "conditional" && hasChoice(schema)) {
      choice = presenceOnly(schema) ? "presence" : "conditional";
    }

    const declared = schema["patternProperties"];

    if (isRecord(declared)) {
      for (const source of Object.keys(declared)) {
        patterns.add(source);
      }
    }

    for (const name of propertyNames(schema)) {
      names.add(name);
    }
  }

  const matches = [...patterns].toSorted().map(patternKey);

  const keys = matches.every((key) => key !== undefined)
    ? { possible: [...names].toSorted(), patterns: matches, choice }
    : null;

  return { names, patterns, keys };
}

export function annotationKeys(graph: Graph, scope: NodeRef | NodeRef[]) {
  return propertyAnnotations(graph, scope)?.keys ?? null;
}

export function scalarFallback(type: TypeExpr | undefined) {
  return isString(type) && !["never", "unknown", "Blob"].includes(type);
}

function finiteAnnotations(keys: AnnotationKeys | null) {
  if (!keys || keys.patterns.some((key) => key.prefix || key.suffix)) {
    return null;
  }

  return new Set([...keys.possible, ...keys.patterns.map((key) => key.name)]);
}

export function presenceName(graph: Graph, predicate: NodeRef) {
  const condition = fields(constraintTarget(graph, predicate));
  const names = strings(condition["required"]);

  return Object.keys(condition).length === 1 && names.length === 1
    ? names[0]
    : undefined;
}

// A successful if contributes its own annotations alongside then. Only
// names absent from every sibling and the selected outcome are forbidden.
export function conditionalAnnotations({
  graph,
  schema,
  node,
}: TranslationContext) {
  if (
    schema["unevaluatedProperties"] !== false ||
    !graph.dialect.jsonSchema2020
  ) {
    return null;
  }

  const { if: test, then: consequent, else: alternative, ...value } = schema;
  const common = { ...node, value };
  const child = (key: string) => graph.child(node, key);
  const trigger = presenceName(graph, child("if"));

  const positive = finiteAnnotations(
    annotationKeys(graph, [common, child("if"), child("then")])
  );

  // A failed presence test also disables the dependency on that key.
  if (trigger !== undefined && isRecord(value["dependentSchemas"])) {
    const { [trigger]: inactive, ...others } = value["dependentSchemas"];
    value["dependentSchemas"] = others;
  }

  const negative = finiteAnnotations(
    annotationKeys(graph, [common, child("else")])
  );

  if (!positive || !negative) {
    return null;
  }

  const predicate = finiteAnnotations(annotationKeys(graph, [child("if")]));

  return {
    impossible: trigger !== undefined && !positive.has(trigger),
    tested: predicate !== null && !predicate.isSubsetOf(negative),
    positive: [...negative.difference(positive)],
    negative: [...positive.difference(negative)],
  };
}

// Test each group on the absent arm of its first trigger. Any other
// active trigger in the group can still evaluate those properties.
export function dependencyAnnotations({
  graph,
  node,
  schema,
  rules,
}: TranslationContext) {
  const { dependentSchemas, ...value } = schema;

  const empty = {
    groups: new Map<string, AnnotationGroup<string>[]>(),
    impossible: new Set<string>(),
  };

  if (
    rules?.keys?.directional?.project !== true ||
    !graph.dialect.jsonSchema2020 ||
    schema["unevaluatedProperties"] !== false ||
    !isRecord(dependentSchemas)
  ) {
    return empty;
  }

  const shared = finiteAnnotations(annotationKeys(graph, { ...node, value }));

  if (!shared) {
    return empty;
  }

  const declarations = [];
  const triggers = Object.keys(dependentSchemas).toSorted();
  const impossible = new Set(triggers).difference(shared);

  for (const [index, trigger] of triggers.entries()) {
    const child = graph.child(node, "dependentSchemas", trigger);
    const names = finiteAnnotations(annotationKeys(graph, [child]));

    if (!names) {
      return empty;
    }

    if (names.has(trigger)) {
      shared.add(trigger);
    }

    for (const name of names) {
      impossible.delete(name);
      declarations.push({ name, owner: trigger, index });
    }
  }

  const groups = annotationGroups(
    declarations.filter(({ name }) => !shared.has(name))
  );

  let remaining = rules.keys.directional.annotationBudget;

  for (const { others } of rules.inactiveIntegers?.values() ?? []) {
    remaining /= 1 + others.length;
  }

  const bounded = groups.filter(({ owners }) => {
    if (owners.length > remaining) {
      return false;
    }

    remaining /= owners.length;

    return true;
  });

  return {
    groups: Map.groupBy(bounded, (group) => group.owners[0]),
    impossible,
  };
}

export function evaluatedKeys(graph: Graph, root: NodeRef): EvaluatedKeys {
  const scope = conjuncts(graph, constraintTarget(graph, root)).find(
    ({ schema }) => schema["unevaluatedProperties"] === false
  );

  const keys = scope && annotationKeys(graph, scope.node);

  if (!scope || !keys) {
    return "open";
  }

  const { possible: properties, patterns: matches, choice } = keys;
  const { schema: parent } = scope;

  if (choice === "conditional" || (!properties.length && !matches.length)) {
    const names = finiteAnnotations(keys);

    return {
      possible: names ? [...names].toSorted() : properties,
      patterns: names ? [] : matches,
      direct: directChoice(parent) || wrappedChoice(graph, scope.node),
    };
  }

  if (matches.length) {
    return matches.some((key) => key.prefix || key.suffix)
      ? { possible: properties, patterns: matches, direct: false }
      : { patternFields: properties };
  }

  const choiceNeedsFullModel =
    choice === "presence" &&
    (parent["allOf"] !== undefined || parent["$ref"] !== undefined);

  return choiceNeedsFullModel ? "open" : properties;
}

const introducesKeys = (schema: Raw) =>
  hasChoice(schema) || isRecord(schema["dependentRequired"]);

const declaresFields = (schema: Raw) =>
  (isRecord(schema["properties"]) &&
    Object.keys(schema["properties"]).length > 0) ||
  strings(schema["required"]).length > 0;

// Typed objects and conjuncts with their own fields expose their alternatives
// directly. Bare guards need another conjunct to carry their names.
function sharedConditions(layers: Iterable<Layer>) {
  const conditions: NodeRef[] = [];

  for (const { node, schema } of layers) {
    if (
      introducesKeys(schema) &&
      schema["type"] !== "object" &&
      !declaresFields(schema)
    ) {
      conditions.push(node);
    }
  }

  return conditions;
}

export function conditionRoots({
  graph,
  node,
  schema,
  rules,
}: TranslationContext) {
  if (introducesKeys(schema)) {
    return rules?.keys ? [node, ...rules.keys.conditions] : [node];
  }

  if (rules?.keys) {
    return rules.keys.conditions;
  }

  if (!Array.isArray(schema["allOf"]) && !isString(schema["$ref"])) {
    return [];
  }

  return sharedConditions(conjuncts(graph, node));
}

interface Guard {
  condition: NodeRef;
  positive?: NodeRef;
  negative?: NodeRef;
}

export function* branchGroups(
  graph: Graph,
  layers: Iterable<Layer>
): Generator<NodeRef[] | Guard> {
  for (const { node, schema } of layers) {
    for (const key of ["oneOf", "anyOf"]) {
      const options = list(schema[key]);

      if (options.length) {
        yield options.map((_, index) => graph.child(node, key, index));
      }
    }

    if (schema["if"] !== undefined) {
      yield {
        condition: graph.child(node, "if"),
        ...(schema["then"] !== undefined && {
          positive: graph.child(node, "then"),
        }),
        ...(schema["else"] !== undefined && {
          negative: graph.child(node, "else"),
        }),
      };
    }
  }
}

export function* matchingBranches(
  groups: Iterable<NodeRef[] | Guard>,
  match: (child: NodeRef) => boolean | null
) {
  for (const group of groups) {
    if (Array.isArray(group)) {
      const matching = group.filter((child) => match(child) !== false);

      if (matching.length) {
        yield matching;
      }

      continue;
    }

    const { condition, positive, negative } = group;
    const result = match(condition);

    if (result === true || negative?.value === false) {
      if (positive) {
        yield [condition];
        yield [positive];
      }
    } else if ((result === false || positive?.value === false) && negative) {
      yield [negative];
    }
  }
}

// A successful value must satisfy the sole alternative compatible with its
// kind. Keep the original choice in the validator for errors and annotations.
function includeRequiredBranches(graph: Graph, layers: Map<string, Layer>) {
  const parents = [...layers.values()];

  if (!parents.some(({ schema }) => hasChoice(schema))) {
    return null;
  }

  const integer = parents.some(({ schema }) => {
    const types = typesOf(schema);

    return types.includes("integer") && !types.includes("number");
  });

  const [analysis, ...others] = [
    integer ? "integer" : "number",
    "object",
    "array",
    "string",
    "boolean",
    "null",
  ]
    .values()
    .map((kind) => kindAnalysis(graph, kind))
    .filter(({ local }) =>
      parents.every(({ schema }) => local(schema) !== false)
    );

  if (!analysis || others.length) {
    return null;
  }

  const branches = new Set<string>();

  const groups = branchGroups(graph, layers.values());

  for (const options of matchingBranches(groups, analysis.evaluate)) {
    const [branch] = options;

    if (!branch || options.length !== 1) {
      continue;
    }

    branches.add(branch.id);

    for (const layer of conjuncts(graph, branch)) {
      layers.set(layer.node.id, layer);
    }
  }

  return branches;
}

const dictionary = (schema: Raw) =>
  isRecord(schema["patternProperties"]) ||
  isRecord(schema[fallbackKeyword(schema)]);

function sharedBranchFields(graph: Graph, choices: Layer[]) {
  const plain = new Set<string>();
  const formatted = new Set<string>();
  let dynamic = false;

  for (const { node } of choices) {
    const layers = [
      ...schemaLayers(graph, node, "declarations", constraintTarget),
    ];

    const { properties } = declaredPositions(graph, layers);

    for (const [name, group] of properties) {
      const target = hasInt64Format(graph, group) ? formatted : plain;
      target.add(name);
    }

    const hasDictionary = layers.some(({ schema }) => dictionary(schema));
    dynamic ||= hasDictionary;

    if (hasDictionary && hasInt64Format(graph, [node])) {
      return true;
    }
  }

  return (dynamic && formatted.size > 0) || !formatted.isDisjointFrom(plain);
}

// A shared field may only become visible after entering a branch. Retain
// the enclosing constraints until the branch supplies the second schema.
function branchContext(graph: Graph, layers: Layer[]) {
  const choices = layers.filter(({ schema }) => hasChoice(schema));

  if (!choices.length) {
    return "local";
  }

  const roots = layers.map(({ node }) => node);
  let dynamic = false;
  let exact = false;

  for (const { schema } of schemaLayers(
    graph,
    roots,
    "projection",
    constraintTarget
  )) {
    dynamic ||= dictionary(schema);
    exact ||= schema["format"] === "int64";

    if (dynamic && exact) {
      return "dictionary";
    }
  }

  if (
    choices.length > 1 &&
    (sharedBranchFields(graph, choices) ||
      int64Type(
        schemaLayers(
          graph,
          roots,
          "alternatives",
          constraintTarget,
          kindAnalysis(graph, "integer").evaluate
        )
      ))
  ) {
    return "container";
  }

  if (layers.length < 2) {
    return "local";
  }

  if (exact) {
    return "container";
  }

  const object = kindAnalysis(graph, "object");

  const constrained = layers.some(
    ({ schema }) =>
      schema["not"] !== undefined ||
      schema["if"] !== undefined ||
      object.local(schema) === null
  );

  const competing = choices.filter(({ node, schema }) => {
    if (Array.isArray(schema["oneOf"])) {
      return true;
    }

    if (choices.length < 2 || !Array.isArray(schema["anyOf"])) {
      return false;
    }

    return schemaLayers(graph, node, "alternatives", constraintTarget).some(
      ({ schema: branch }) => (closedKeys(branch)?.length ?? 0) > 0
    );
  });

  return (competing.length > 1 || constrained) && mixedArrayChoice(graph, roots)
    ? "objectGuard"
    : "local";
}

// The integer declarations refine number siblings, regardless of allOf order.
function numericTypes(layers: Layer[]) {
  const declarations = layers.map(({ schema }) => typesOf(schema));
  const integers = declarations.filter((types) => types.includes("integer"));

  const [first, ...others] = integers.length
    ? integers
    : declarations.filter((types) => types.includes("number"));

  return first?.filter((type) => others.every((types) => types.includes(type)));
}

function sharedInt64(graph: Graph, layers: Layer[]) {
  const { integer, format } = integerDeclaration(layers);

  if (!format || integer) {
    return format && integer;
  }

  const groups = branchGroups(graph, layers).filter(Array.isArray);
  const numeric = kindAnalysis(graph, "number").evaluate;

  return matchingBranches(groups, numeric).some((options) =>
    options.every((arm) => integerDeclaration(conjuncts(graph, arm)).integer)
  );
}

function integerChoice(
  graph: Graph,
  layers: Layer[],
  conditional: NodeRef[]
): Composition["integerChoice"] {
  const types = numericTypes(layers);
  const literal = conditional.length > 0 && layers.some(declaresIntegerLiteral);

  // An untyped container also accepts scalars, but has no numeric
  // declaration to distribute into the selected alternatives.
  if (
    !types &&
    !literal &&
    layers.length &&
    !layers.some(
      ({ schema }) =>
        hasUntypedContainer(schema) ||
        (conditional.length > 0 && hasAlternatives(schema))
    )
  ) {
    return undefined;
  }

  const hasFormat = ({ schema }: Layer) => schema["format"] === "int64";

  const roots = layers.flatMap((layer) =>
    hasChoice(layer.schema) || hasFormat(layer) ? [layer.node] : []
  );

  roots.push(...conditional);

  if (!roots.length) {
    return undefined;
  }

  const alternatives = (include?: Predicate<NodeRef>) =>
    schemaLayers(graph, roots, "alternatives", constraintTarget, include);

  const compatible = alternatives(kindAnalysis(graph, "integer").evaluate);
  const integer = types?.includes("integer") === true;

  const canEmitBigInt = integer
    ? compatible.some(hasFormat)
    : int64Type(compatible);

  if (!canEmitBigInt && (!integer || !alternatives().some(hasFormat))) {
    return undefined;
  }

  return {
    types,
    canEmitBigInt,
    ...(literal && canEmitBigInt && { literalAlternatives: conditional }),
    conditional:
      conditional.length > 0 ||
      layers.some(({ schema }) => schema["if"] !== undefined),
  };
}

export interface HiddenArm {
  branch: NodeRef;
  group?: NodeRef[];
  trigger?: string;
  condition?: NodeRef;
  negative?: true;
  nested?: HiddenArm[];
}

export function* selectors(
  graph: Graph,
  layers: Layer[]
): Generator<HiddenArm> {
  for (const layer of layers) {
    const { node, schema } = layer;

    for (const group of branchGroups(graph, [layer])) {
      if (Array.isArray(group)) {
        for (const branch of group) {
          yield { branch, group };
        }
      } else {
        const { condition } = group;
        const positive = graph.child(node, "then");
        const negative = graph.child(node, "else");
        const pair = [positive, negative];

        yield { branch: positive, group: pair, condition };
        yield { branch: negative, group: pair, condition, negative: true };
      }
    }

    if (isRecord(schema["dependentSchemas"])) {
      for (const trigger of Object.keys(schema["dependentSchemas"])) {
        yield {
          branch: graph.child(node, "dependentSchemas", trigger),
          trigger,
        };
      }
    }
  }
}

type HiddenFields = Map<string, HiddenArm[]>;

const alwaysHidden = (): HiddenArm[] => [];

interface BranchVisibility {
  parent: Composition;
  selected: string;
  fields: HiddenFields;
}

interface ArmFields {
  required: Set<string>;
  excluded: HiddenFields;
  nested: boolean;
  int64: boolean;
  formats: string[];
  arms?: Map<HiddenArm, ArmFields>;
}

interface IntegerTrigger {
  selector: string;
  name: string;
  negative: boolean;
}

export interface IntegerFallback {
  selector: string;
  when: "present" | "absent" | "always";
  others: IntegerTrigger[][];
  names: string[];
}

type TagValue = string | number | boolean | null;

export const isTagValue = (value: JsonValue): value is TagValue =>
  value === null || (typeof value !== "object" && !unsafeInteger(value));

function selectorDeclaration(graph: Graph, field: NodeRef, composed: boolean) {
  const local = fields(constraintTarget(graph, field));

  if (!composed || !Array.isArray(local["allOf"])) {
    return local;
  }

  return (
    conjuncts(graph, field).find(
      ({ schema }) =>
        schema["const"] !== undefined || Array.isArray(schema["enum"])
    )?.schema ?? local
  );
}

function selectorTags(
  graph: Graph,
  node: NodeRef,
  direction: Direction,
  required: Set<string>,
  composed = false
) {
  const tags = new Map<string, Set<TagValue>>();

  for (const { node: layer } of conjuncts(graph, node)) {
    const properties = graph.child(layer, "properties");

    const names = Object.keys(fields(properties))
      .values()
      .filter((name) => required.has(name));

    for (const name of names) {
      const field = graph.child(properties, name);
      const declaration = selectorDeclaration(graph, field, composed);

      if (
        isString(declaration["$ref"]) ||
        legacyNullable(graph, declaration) ||
        hidden(field, graph, direction)
      ) {
        continue;
      }

      const constant = declaration["const"];

      const values =
        graph.dialect.jsonSchema2020 && constant !== undefined
          ? [constant]
          : list(declaration["enum"]);

      if (values.length && values.every(isTagValue)) {
        tags.set(name, new Set(values));
      }
    }
  }

  return tags;
}

function selectorFields(
  graph: Graph,
  layers: Layer[],
  direction: Direction,
  requiredKeys: Set<string>
) {
  const cache = new Map<string, ArmFields>();
  const hiddenFormats = new Set<string>();
  const local = new Map<HiddenArm, ArmFields>();
  let conditional = false;

  function direct(parts: Layer[]): ArmFields {
    const excluded: HiddenFields = new Map();
    const required = new Set<string>();
    let int64 = false;
    const formats: string[] = [];

    for (const { node, schema } of parts) {
      for (const name of strings(schema["required"])) {
        required.add(name);
      }

      const properties = graph.child(node, "properties");

      for (const name of Object.keys(fields(properties))) {
        const field = graph.child(properties, name);
        const invisible = hidden(field, graph, direction);

        if (invisible) {
          excluded.set(name, alwaysHidden());
        }

        const { integer, format } = integerDeclaration(conjuncts(graph, field));

        if (format) {
          int64 ||= integer && !invisible;
          formats.push(field.id);

          if (invisible) {
            hiddenFormats.add(field.id);
          }
        }
      }
    }

    if (parts.some(({ schema }) => dictionary(schema))) {
      for (const { child } of formattedDictionaries(graph, parts)) {
        formats.push(child.id);
      }
    }

    const nested = parts.some(
      ({ schema }) => isRecord(schema["if"]) || hasAlternatives(schema)
    );

    return { excluded, required, nested, int64, formats };
  }

  function collectArms(
    parts: Layer[],
    result: HiddenFields,
    depth: number,
    parent?: ArmFields
  ) {
    for (const arm of selectors(graph, parts)) {
      conditional ||= arm.condition !== undefined || arm.trigger !== undefined;
      const target = constraintTarget(graph, arm.branch);
      let child = cache.get(target.id);

      if (!child) {
        checkSchemaDepth(target, depth);
        const children = [...conjuncts(graph, target)];
        child = direct(children);
        cache.set(target.id, direct([]));
        collectArms(children, child.excluded, depth + 1, child);
        cache.set(target.id, child);
      }

      if (parent) {
        parent.nested ||= child.nested;
        parent.arms ??= new Map();
        parent.arms.set(arm, child);

        for (const name of child.required) {
          parent.required.add(name);
        }
      } else {
        local.set(arm, child);
      }

      for (const [name, path] of child.excluded) {
        const arms = result.get(name);

        if (arms?.length === 0) {
          continue;
        }

        const choices = arms ?? [];
        choices.push(path.length ? { ...arm, nested: path } : arm);
        result.set(name, choices);
      }
    }
  }

  const alternatives: HiddenFields = new Map();
  collectArms(layers, alternatives, 0);

  const untagged = new Map<string, Set<TagValue>>();
  const tags = new Map<string, typeof untagged>();

  function values(arm: HiddenArm) {
    if (!requiredKeys.size || !arm.group || arm.negative) {
      return untagged;
    }

    const node = constraintTarget(graph, arm.condition ?? arm.branch);

    const known =
      tags.get(node.id) ?? selectorTags(graph, node, direction, requiredKeys);

    tags.set(node.id, known);

    return known;
  }

  function overlap(left: HiddenArm, right: HiddenArm) {
    const first = values(left);
    const second = values(right);

    return !first
      .entries()
      .some(
        ([name, allowed]) =>
          !alternatives.has(name) &&
          second.get(name)?.isDisjointFrom(allowed) === true
      );
  }

  return { alternatives, local, conditional, overlap, hiddenFormats };
}

function siblingVisibility(
  { local, alternatives, overlap }: ReturnType<typeof selectorFields>,
  excluded: Set<string>
) {
  const siblings = new Map<string, HiddenFields>();

  for (const [arm, child] of local) {
    let shared: HiddenFields | undefined;

    for (const name of child.required) {
      if (excluded.has(name)) {
        shared ??= new Map();
        shared.set(name, alwaysHidden());
        continue;
      }

      const others = alternatives
        .get(name)
        ?.filter(
          (other) =>
            other.branch !== arm.branch &&
            (!arm.group || other.group !== arm.group)
        );

      if (others && others.length) {
        shared ??= new Map();
        const compatible = others.filter((other) => overlap(arm, other));

        if (compatible.length) {
          shared.set(name, compatible);
        }
      }
    }

    if (shared) {
      siblings.set(arm.branch.id, shared);
    }
  }

  return siblings;
}

function distributeRequirements(
  graph: Graph,
  required: Set<string>,
  alternatives: HiddenFields,
  inherited?: BranchVisibility
) {
  const branches = new Map<string, string[]>();
  const objects = kindAnalysis(graph, "object");

  for (const [name, arms] of alternatives) {
    const group = arms[0]?.group;

    if (!required.delete(name)) {
      alternatives.delete(name);
    } else if (
      group &&
      inherited?.fields.has(name) !== true &&
      arms.every((arm) => arm.nested === undefined && arm.group === group)
    ) {
      alternatives.delete(name);
      const excluded = new Set(arms.map((arm) => arm.branch));

      for (const branch of group) {
        if (!excluded.has(branch) && objects.evaluate(branch) !== false) {
          const names = branches.get(branch.id) ?? [];
          names.push(name);
          branches.set(branch.id, names);
        }
      }
    }
  }

  return branches;
}

export function branchPaths() {
  const cache = new Map<HiddenArm[], number>();
  const paths = new Map<string, number>();

  return function path(arms: HiddenArm[] | undefined): number | undefined {
    const known = arms && cache.get(arms);

    if (!arms || known !== undefined) {
      return known;
    }

    const key = JSON.stringify(
      arms.map(({ branch, nested }) => [branch.id, path(nested)])
    );

    const id = paths.get(key) ?? paths.size;
    paths.set(key, id);
    cache.set(arms, id);

    return id;
  };
}

const activationAndVisibility = 2 * 2;

function selectorBudget(
  local: Map<HiddenArm, ArmFields>,
  siblings: Map<string, HiddenFields>,
  inherited?: BranchVisibility
) {
  if (inherited?.parent.keys?.directional?.project === false) {
    return 0;
  }

  const path = branchPaths();
  const groups = new Map<NodeRef[] | NodeRef, number>();
  let product = 1;

  for (const [{ group, branch }, child] of local) {
    const paths = new Set<number | undefined>();
    let width = 1;

    for (const arms of siblings.get(branch.id)?.values() ?? []) {
      const key = path(arms);

      if (!paths.has(key)) {
        paths.add(key);
        width *= 1 + arms.length;
      }
    }

    if (child.nested) {
      product *= activationAndVisibility ** 2;
    }

    const key = group ?? branch;
    groups.set(key, (groups.get(key) ?? (group ? 0 : 1)) + width);
  }

  for (const width of groups.values()) {
    product *= Math.max(activationAndVisibility, width);

    if (product > typeProductLimit) {
      return 0;
    }
  }

  return groups.size ? typeProductLimit / product : 0;
}

function selectorWidth(value: TypeExpr): number {
  if (isString(value)) {
    return 1;
  }

  if (value.kind === "checked") {
    return selectorWidth(value.projection ?? value.type);
  }

  if (value.kind === "untyped") {
    return selectorWidth(value.object);
  }

  if (value.kind === "intersection") {
    return value.members.reduce((size, item) => size * selectorWidth(item), 1);
  }

  return value.kind === "union"
    ? value.members.reduce((size, item) => size + selectorWidth(item), 0)
    : 1;
}

export function limitSelectorProducts(
  rules: Composition | undefined,
  type: TypeExpr
) {
  if (
    rules?.keys?.directional?.project !== true ||
    selectorWidth(type) <= typeProductLimit
  ) {
    return type;
  }

  const root = { projection: type };
  const pending = [root];

  let remaining = Math.floor(
    Math.log2(typeProductLimit) / Math.log2(activationAndVisibility)
  );

  function project(member: TypeExpr): TypeExpr {
    if (isString(member)) {
      return member;
    }

    if (member.kind === "intersection" || member.kind === "union") {
      return { ...member, members: member.members.map(project) };
    }

    if (member.kind === "untyped") {
      return { ...member, object: project(member.object) };
    }

    if (
      member.kind !== "checked" ||
      member.projection === undefined ||
      (member.constraint.kind !== "dependent" &&
        member.constraint.kind !== "if")
    ) {
      return member;
    }

    if (remaining === 0) {
      return { ...member, projection: member.type };
    }

    remaining -= 1;
    const guard = { ...member, projection: member.projection };
    pending.push(guard);

    return guard;
  }

  function projectSibling(projection: TypeExpr, siblings: number) {
    const share = Math.ceil(remaining / siblings);
    const reserved = remaining - share;
    remaining = share;
    const result = project(projection);
    remaining += reserved;

    return result;
  }

  while (pending.length) {
    const level = pending.splice(0);

    for (const [index, guard] of level.entries()) {
      guard.projection = projectSibling(guard.projection, level.length - index);
    }
  }

  return root.projection;
}

function needsIntegerFallback(graph: Graph, child: Composition) {
  const choice = child.integerChoice;

  if (choice?.canEmitBigInt !== true || hasInt64Format(graph, child.roots)) {
    return false;
  }

  if (choice.types) {
    return true;
  }

  const layers = literalLayers(graph, child.roots, "declarations");

  return (
    !layers.some(declaresIntegerLiteral) && numericTypes(layers) !== undefined
  );
}

function integerFallbacks(
  graph: Graph,
  { local, hiddenFormats }: ReturnType<typeof selectorFields>,
  { integerBudget: budget, project }: ReturnType<typeof selectorScope>,
  object: boolean
) {
  const triggers = new Map<string, IntegerTrigger[][]>();
  const skipped = new Set<Map<HiddenArm, ArmFields>>();
  let remainingPaths = budget;

  function collectTriggers(
    arms: Map<HiddenArm, ArmFields>,
    path: IntegerTrigger[]
  ) {
    if (path.length) {
      if (remainingPaths < arms.size) {
        skipped.add(arms);

        return true;
      }

      remainingPaths -= arms.size;
    }

    for (const [arm, child] of arms) {
      const name =
        arm.trigger ?? (arm.condition && presenceName(graph, arm.condition));

      if (name === undefined) {
        return false;
      }

      const source = [
        ...path,
        {
          selector: (arm.condition ?? arm.branch).id,
          name,
          negative: arm.negative === true,
        },
      ];

      for (const id of child.formats) {
        const sources = triggers.get(id) ?? [];
        sources.push(source);
        triggers.set(id, sources);
      }

      if (child.arms && !collectTriggers(child.arms, source)) {
        return false;
      }
    }

    return true;
  }

  if (!collectTriggers(local, [])) {
    return null;
  }

  function discardSkippedSources() {
    for (const arms of skipped) {
      for (const child of arms.values()) {
        for (const id of child.formats) {
          triggers.delete(id);
        }

        if (child.arms) {
          skipped.add(child.arms);
        }
      }
    }
  }

  discardSkippedSources();

  function inactiveInteger(
    alternatives: NodeRef[]
  ): Omit<IntegerFallback, "names"> | undefined {
    const sources = new Set<IntegerTrigger[]>();
    let owner: IntegerTrigger | undefined;

    for (const alternative of alternatives) {
      const matches = triggers.get(alternative.id);

      if (!matches && hasInt64Format(graph, [alternative])) {
        return undefined;
      }

      for (const source of matches ?? []) {
        owner ??= source[0];

        if (!hiddenFormats.has(alternative.id)) {
          sources.add(source);
        }
      }
    }

    if (!owner) {
      return undefined;
    }

    const directTrigger = project
      ? sources.values().find((path) => path.length === 1)
      : undefined;

    if (directTrigger?.[0]) {
      sources.delete(directTrigger);

      return {
        selector: directTrigger[0].selector,
        when: directTrigger[0].negative ? "present" : "absent",
        others: [...sources],
      };
    }

    return object
      ? { selector: owner.selector, when: "always", others: [...sources] }
      : undefined;
  }

  let remaining = budget;

  return (
    parent: Composition,
    position: Position,
    alternatives: NodeRef[],
    child: Composition
  ) => {
    if (!isString(position) || !alternatives.length || child.literals) {
      return;
    }

    if (!needsIntegerFallback(graph, child)) {
      return;
    }

    const guard = inactiveInteger(alternatives);

    if (!guard || (skipped.size > 0 && guard.others.length > 0)) {
      return;
    }

    const key = JSON.stringify(guard);
    const known = parent.inactiveIntegers?.get(key);

    if (known) {
      known.names.push(position);
    } else if (remaining >= 1 + guard.others.length) {
      remaining /= 1 + guard.others.length;
      parent.inactiveIntegers ??= new Map();
      parent.inactiveIntegers.set(key, { ...guard, names: [position] });
    }
  };
}

function selectorScope(
  graph: Graph,
  layers: Layer[],
  selection: ReturnType<typeof selectorFields>,
  hiddenKeys: Set<string>,
  inherited?: BranchVisibility
) {
  const { local, alternatives, conditional } = selection;

  if (!conditional && !alternatives.size && !hiddenKeys.size && !inherited) {
    return {
      siblings: new Map<string, HiddenFields>(),
      project: false,
      shared: false,
      integerBudget: 0,
    };
  }

  const siblings = siblingVisibility(selection, hiddenKeys);

  const required =
    inherited !== undefined ||
    local.values().some((child) => child.required.size > 0);

  const guarded = local
    .entries()
    .some(
      ([{ trigger, condition }, child]) =>
        child.int64 && (trigger !== undefined || condition !== undefined)
    );

  const budget = selectorBudget(local, siblings, inherited);

  const annotations = () =>
    conditional &&
    layers.some(
      ({ node, schema }) =>
        schema["unevaluatedProperties"] === false &&
        finiteAnnotations(annotationKeys(graph, node)) !== null
    );

  const project = budget > 0 && (required || guarded || annotations());

  if (project && required) {
    for (const [{ branch }, child] of local) {
      const needsEnclosingScope =
        child.nested && (child.required.size > 0 || child.excluded.size > 0);

      if (needsEnclosingScope && !siblings.has(branch.id)) {
        siblings.set(branch.id, new Map());
      }
    }
  }

  const shared =
    inherited !== undefined || (project && required) || siblings.size > 0;

  return { siblings, project, shared, integerBudget: conditional ? budget : 0 };
}

function optionalObject(arm: Raw) {
  if (arm["type"] !== "object" || list(arm["required"]).length) {
    return false;
  }

  return (
    !choiceKeys.some((key) => arm[key] !== undefined) &&
    ["not", "if", "then", "else"].every((key) => {
      const child = arm[key];

      return !isRecord(child) || onlyKeywords(child, ["required"]);
    })
  );
}

function exclusiveKey(
  graph: Graph,
  layers: Layer[],
  selection: ReturnType<typeof selectorFields>,
  required: Set<string>,
  hiddenKeys: Set<string>,
  inherited?: BranchVisibility
): ObjectKeys["exclusive"] {
  if (inherited || required.size || hiddenKeys.size) {
    return undefined;
  }

  if (
    !graph.dialect.jsonSchema2020 ||
    selection.alternatives.size ||
    selection.local.size !== 2
  ) {
    return undefined;
  }

  const choice = layers.find(
    ({ schema }) =>
      list(schema["oneOf"]).length === 2 &&
      (schema["type"] === undefined || schema["type"] === "object") &&
      onlyKeywords(schema, ["type", "oneOf"])
  );

  if (!choice) {
    return undefined;
  }

  const arms = list(choice.schema["oneOf"]);
  const plain = ["type", "properties"];

  if (
    !arms.every(isRecord) ||
    !arms.every(optionalObject) ||
    arms.every((arm) => onlyKeywords(arm, plain))
  ) {
    return undefined;
  }

  for (const { node, schema } of layers) {
    const keys = closedKeys(schema);

    const name =
      keys?.length === 1 && schema["type"] === "object" ? keys[0] : undefined;

    if (name === undefined || Object.hasOwn(Object.prototype, name)) {
      continue;
    }

    const empty = evaluateSchema(graph, choice.node, emptyObjectWitness);

    if (empty === false) {
      return { id: node.id, name, required: true };
    }

    const acceptsOne = (arm: Raw) => {
      const minimum = arm["minProperties"] ?? 0;

      return (
        onlyKeywords(arm, [...plain, "minProperties"]) &&
        !propertyNames(arm).includes(name) &&
        (minimum === 0 || minimum === 1)
      );
    };

    return empty === true && arms.every(acceptsOne)
      ? { id: node.id, name, required: false }
      : undefined;
  }

  return undefined;
}

function branchRequirements(
  graph: Graph,
  layers: Layer[],
  direction: Direction,
  required: Set<string>,
  hiddenKeys: Set<string>,
  conditional: NodeRef[],
  inherited?: BranchVisibility
) {
  if (!inherited && !layers.some(({ schema }) => hasChoice(schema))) {
    return { directional: null, projectKeys: false };
  }

  const selection = selectorFields(graph, layers, direction, required);
  const { alternatives, local } = selection;

  const exclusive = exclusiveKey(
    graph,
    layers,
    selection,
    required,
    hiddenKeys,
    inherited
  );

  for (const [name, arms] of inherited?.fields ?? []) {
    if (arms.length) {
      alternatives.set(name, [...arms, ...(alternatives.get(name) ?? [])]);
    } else {
      hiddenKeys.add(name);
      required.delete(name);
    }
  }

  const object =
    inherited?.parent.keys?.directional?.object === true ||
    layers.some(({ schema }) => schema["type"] === "object");

  const scope = selectorScope(graph, layers, selection, hiddenKeys, inherited);
  const { siblings, project } = scope;

  const initial = required.size;

  const branches = distributeRequirements(
    graph,
    required,
    alternatives,
    inherited
  );

  const active = new Set(
    local
      .keys()
      .flatMap(({ trigger }) =>
        object && trigger !== undefined && required.has(trigger)
          ? [trigger]
          : []
      )
  );

  const projectKeys =
    scope.shared || initial !== required.size || active.size > 0;

  const directional =
    !projectKeys && !project
      ? null
      : {
          object,
          branches,
          alternatives,
          active,
          siblings,
          parent: inherited?.parent,
          selected: inherited?.selected,
          project,
          annotationBudget: scope.integerBudget,
        };

  return {
    directional,
    exclusive,
    projectKeys,
    projectInteger:
      !conditional.length && scope.integerBudget
        ? integerFallbacks(graph, selection, scope, object)
        : undefined,
  };
}

const hasInt64Format = (
  graph: Graph,
  nodes: NodeRef[],
  traversal: "validation" | "projectedDeclarations" = "validation"
) =>
  schemaLayers(graph, nodes, traversal, constraintTarget).some(
    ({ schema }) => schema["format"] === "int64"
  );

function conditionalChildren(
  graph: Graph,
  layers: Layer[],
  inherited: NodeRef[],
  minimum: number
): ConditionalPositions {
  const selected = new Map<Position, NodeRef[]>();
  const roots = [...inherited];
  const conditions = new Map<string, boolean | null>();
  const guards = new Map<NodeRef, NodeRef>();

  function reachable(test: NodeRef, positive: boolean) {
    return ["object", "array"].some((kind) => {
      const { local, evaluate } = kindAnalysis(graph, kind);

      if (layers.some(({ schema }) => local(schema) === false)) {
        return false;
      }

      const result = evaluate(test);

      return result === null || result === positive;
    });
  }

  for (const { node, schema } of layers) {
    for (const child of conditionalBranches(graph, node, schema, conditions)) {
      if (isRecord(schema["if"])) {
        const test = graph.child(node, "if");
        const positive = child.id === graph.child(node, "then").id;

        if (!reachable(test, positive)) {
          continue;
        }

        if (positive) {
          guards.set(child, test);
        }
      }

      roots.push(child);
    }
  }

  if (!roots.length || !hasInt64Format(graph, [...roots, ...guards.values()])) {
    return { selected, prefixLength: minimum, candidates: [] };
  }

  function positions(nodes: NodeRef[], length = 0) {
    const branches = [
      ...schemaLayers(graph, nodes, "declarations", constraintTarget),
    ];

    const { properties, prefix } = declaredPositions(graph, branches, length);
    const items = groupItems(graph, branches, prefix);

    return { properties, prefix, items };
  }

  const { properties, prefix, items } = positions(roots, minimum);

  const projects = (child: NodeRef) =>
    schemaLayers(graph, child, "declarations", constraintTarget).some(
      ({ schema }) =>
        schema["type"] !== undefined ||
        schema["format"] === "int64" ||
        hasUntypedContainer(schema) ||
        hasProjectableLiteral(schema)
    );

  function includeGuard(arm: NodeRef, test: NodeRef) {
    const matching = positions([arm]);
    const predicates = positions([test]);

    for (const name of matching.properties.keys()) {
      properties.get(name)?.push(...(predicates.properties.get(name) ?? []));
    }

    if (!predicates.prefix.length && !predicates.items.length) {
      return;
    }

    const tail = matching.items.some(projects);

    if (tail) {
      while (prefix.length < predicates.prefix.length) {
        prefix.push([...items]);
      }
    }

    for (const [index, group] of prefix.entries()) {
      const source = predicates.prefix[index] ?? predicates.items;

      if (source.length && (matching.prefix[index]?.some(projects) ?? tail)) {
        group.push(...source);
      }
    }

    if (tail) {
      items.push(...predicates.items);
    }
  }

  for (const [arm, test] of guards) {
    includeGuard(arm, test);
  }

  for (const [name, group] of properties) {
    selected.set(name, group);
  }

  selected.set(remainingItems, items);

  for (const [index, group] of prefix.entries()) {
    selected.set(index, group);
  }

  return { selected, prefixLength: prefix.length, candidates: roots };
}

function commonIntegerFields(
  graph: Graph,
  branches: Iterable<Map<string, NodeRef[]>>
) {
  let common: Set<string> | undefined;

  for (const arm of branches) {
    common ??= new Set(arm.keys());

    for (const name of common) {
      const parts = schemaLayers(
        graph,
        arm.get(name) ?? [],
        "allOf",
        constraintTarget
      );

      if (!parts.some(({ schema }) => schema["type"] === "integer")) {
        common.delete(name);
      }
    }
  }

  return common ?? new Set<string>();
}

function ordinaryFields(
  graph: Graph,
  branches: Map<NodeRef, Map<string, NodeRef[]>>,
  required: Set<string>
) {
  const integers = kindAnalysis(graph, "integer");
  const objects = kindAnalysis(graph, "object");
  const common = commonIntegerFields(graph, branches.values());

  function accepts(
    { properties, required: keys, ...rest }: Raw,
    node: NodeRef
  ) {
    if (strings(keys).some((key) => !required.has(key))) {
      return null;
    }

    for (const key of Object.keys(isRecord(properties) ? properties : {})) {
      const field = graph.child(node, "properties", key);

      const result = evaluateSchema(graph, field, (schema) => {
        const { format, ...part } = schema;

        return integers.local(format === "int64" ? part : schema);
      });

      if (result !== true) {
        return null;
      }
    }

    return objects.local(rest);
  }

  const ordinary = new Map<NodeRef, Set<string>>();

  for (const [branch, arm] of branches) {
    const names = new Set(arm.keys());
    const unshared = names.difference(common);

    const acceptsOrdinaryInteger =
      unshared.size <= 1 && evaluateSchema(graph, branch, accepts) === true;

    if (acceptsOrdinaryInteger) {
      ordinary.set(branch, unshared.size ? unshared : names);
    }
  }

  return ordinary;
}

function requiredTagNames(graph: Graph, node: NodeRef) {
  const schema = fields(constraintTarget(graph, node));

  const composed =
    schema["$ref"] !== undefined ||
    schema["$dynamicRef"] !== undefined ||
    schema["allOf"] !== undefined ||
    hasChoice(schema);

  return new Set(
    schema["type"] === "object" && !legacyNullable(graph, schema) && !composed
      ? strings(schema["required"])
      : []
  );
}

function singleTaggedArm(arms: Set<NodeRef>) {
  return arms.size === 1 ? arms.values().next().value : undefined;
}

interface TaggedArm {
  branch: NodeRef;
  tags: Map<string, Set<TagValue>>;
}

function distinctTags(arms: TaggedArm[], name: string) {
  const index = new Map<TagValue, NodeRef>();

  const distinct = arms.every(({ branch, tags }) => {
    const values = tags.get(name);

    if (!values || values.values().some((value) => index.has(value))) {
      return false;
    }

    for (const value of values) {
      index.set(value, branch);
    }

    return true;
  });

  return distinct ? index : null;
}

function tagIndex(
  graph: Graph,
  direction: Direction,
  branches: NodeRef[],
  required: Set<string>
) {
  const arms = branches.map((branch) => ({
    branch,
    tags: selectorTags(graph, branch, direction, required),
  }));

  for (const name of required) {
    const index = distinctTags(arms, name);

    if (index) {
      const names = new Set([name]);

      const matches = (node: NodeRef, coverage: "some" | "all" = "some") => {
        const values = selectorTags(graph, node, direction, names).get(name);

        if (
          !values ||
          (coverage === "all" &&
            values.values().some((value) => !index.has(value)))
        ) {
          return new Set<NodeRef>();
        }

        return new Set(
          values
            .values()
            .map((value) => index.get(value))
            .filter((target) => target !== undefined)
        );
      };

      return { name, matches, arms };
    }
  }

  return null;
}

interface TaggedInteger {
  tag: string;
  values: Set<TagValue>;
  names: string[];
}

function branchProperties(
  graph: Graph,
  layers: Layer[],
  properties: Map<string, NodeRef[]>,
  { selected, candidates }: ConditionalPositions,
  conditional: NodeRef[],
  direction: Direction,
  {
    declared,
    required: visible,
    directional,
  }: Pick<ObjectKeys, "declared" | "required" | "directional">,
  dictionaryKeys: Map<string, boolean> | null
) {
  const hasDictionary = layers.some(
    ({ schema }) =>
      hasPatterns(schema) || isRecord(schema["additionalProperties"])
  );

  function declare(name: string, group: NodeRef[]) {
    if (
      !declared.has(name) &&
      hasDictionary &&
      hasInt64Format(graph, group, "projectedDeclarations")
    ) {
      declared.add(name);
      properties.set(name, []);
    }

    return properties.get(name);
  }

  if (hasDictionary) {
    for (const [name, group] of selected) {
      if (isString(name)) {
        declare(name, group);
      }
    }
  }

  const inherit = conditional.length > 0 && selected.keys().some(isString);

  if (
    (!properties.size && !hasDictionary && !inherit) ||
    !layers.some(({ schema }) =>
      inherit ? hasChoice(schema) : hasAlternatives(schema)
    )
  ) {
    return { objectBranches: null };
  }

  function select(name: string, group: NodeRef[]) {
    const eligible = selected.get(name) ?? [];
    eligible.push(...group);
    selected.set(name, eligible);
  }

  const nested = new Map<string, Layer>();

  function branchLayers(branch: NodeRef) {
    const parts = [...conjuncts(graph, branch)];

    for (const part of parts) {
      if (hasChoice(part.schema)) {
        nested.set(part.node.id, part);
      }
    }

    return parts;
  }

  function applyFields(branch: NodeRef, active = false) {
    const parts = active
      ? branchLayers(branch)
      : [...schemaLayers(graph, branch, "declarations", constraintTarget)];

    for (const [name, group] of declaredPositions(graph, parts).properties) {
      const siblings = declare(name, group);

      if (!siblings) {
        continue;
      }

      if (active) {
        if (hasInt64Format(graph, [...siblings, ...group])) {
          siblings.push(...group);
        }
      } else if (hasInt64Format(graph, group)) {
        select(name, group);
      }
    }
  }

  const objects = kindAnalysis(graph, "object");

  let objectBranches: Map<string, NodeRef[]> | null = null;
  const taggedIntegers: TaggedInteger[] = [];

  function inheritBranch(branch: NodeRef | undefined, outer = true) {
    if (outer && inherit && branch && isRecord(branch.value)) {
      objectBranches ??= new Map();
      objectBranches.set(branch.id, conditional);
    }
  }

  const declaration = (nodes: NodeRef[]) =>
    integerDeclaration(schemaLayers(graph, nodes, "allOf", constraintTarget));

  function splitIntegerFields(arm: Map<string, NodeRef[]>) {
    const names = [];
    let needsType = false;

    for (const [name, group] of arm) {
      const siblings = properties.get(name);

      if (!siblings) {
        continue;
      }

      const local = declaration(siblings);
      const other = declaration(group);
      const untyped = local.integer ? other : local;

      if (local.integer !== other.integer && untyped.format) {
        names.push(name);
        needsType ||= !local.integer;
      }
    }

    return { names, needsType };
  }

  function applyTaggedFields(
    { name: tag, matches, arms }: NonNullable<ReturnType<typeof tagIndex>>,
    byBranch: Map<NodeRef, Map<string, NodeRef[]>>
  ) {
    const targets = new Set(
      layers.values().flatMap(({ node }) => matches(node))
    );

    for (const { branch, tags } of arms) {
      const values = tags.get(tag);
      const arm = byBranch.get(branch);

      if (!arm || !values || !targets.has(branch)) {
        continue;
      }

      const { names, needsType } = splitIntegerFields(arm);

      if (needsType && targets.size === 1) {
        applyFields(branch, true);
      } else if (names.length) {
        taggedIntegers.push({ tag, values, names });
      }
    }
  }

  function tagged(
    byBranch: Map<NodeRef, Map<string, NodeRef[]>>,
    required: Set<string>
  ) {
    if (!required.size || (!inherit && !properties.size)) {
      return;
    }

    const index = tagIndex(graph, direction, [...byBranch.keys()], required);

    if (!index) {
      return;
    }

    if (properties.size) {
      applyTaggedFields(index, byBranch);
    }

    if (!inherit) {
      return;
    }

    const declarations = schemaLayers(
      graph,
      conditional,
      "declarations",
      constraintTarget
    );

    const groups = branchGroups(graph, declarations)
      .filter((group): group is NodeRef[] => Array.isArray(group))
      .toArray();

    for (const source of new Set([...conditional, ...groups.flat()])) {
      const targets = index.matches(source);

      if (
        !targets.size ||
        !hasInt64Format(graph, [source], "projectedDeclarations")
      ) {
        continue;
      }

      for (const target of targets) {
        objectBranches ??= new Map();
        const sources = objectBranches.get(target.id) ?? [];
        sources.push(source);
        objectBranches.set(target.id, sources);
      }
    }
  }

  function inheritUntagged(
    branches: NodeRef[],
    byBranch: Map<NodeRef, Map<string, NodeRef[]>>,
    required: Set<string>
  ) {
    if (!inherit) {
      return;
    }

    const guard =
      byBranch.values().some((arm) => !arm.size) &&
      byBranch
        .entries()
        .every(
          ([branch, arm]) =>
            !selectorTags(graph, branch, direction, new Set(arm.keys())).size
        );

    const direct = conditional.every(
      (source) =>
        !conjuncts(graph, source).some(({ schema }) => hasChoice(schema)) &&
        !selectorTags(graph, source, direction, required).size
    );

    if (
      (guard || direct) &&
      !hasInt64Format(graph, branches, "projectedDeclarations")
    ) {
      for (const branch of branches) {
        inheritBranch(branch);
      }
    }
  }

  const visibleHere = (field: NodeRef) => !hidden(field, graph, direction);

  function requireDictionaryKeys(
    common: Set<string> | undefined,
    byBranch: Map<NodeRef, Map<string, NodeRef[]>>
  ) {
    if (!dictionaryKeys || !common || directional) {
      return;
    }

    for (const name of common) {
      if (
        dictionaryKeys.has(name) &&
        byBranch
          .values()
          .every((arm) => arm.get(name)?.every(visibleHere) === true)
      ) {
        dictionaryKeys.set(name, true);
      }
    }
  }

  function include(branches: NodeRef[], outer: boolean) {
    let common: Set<string> | undefined;
    const declarations = [];
    const byBranch = new Map<NodeRef, Map<string, NodeRef[]>>();

    for (const branch of branches) {
      const parts = branchLayers(branch);
      const children = declaredPositions(graph, parts).properties;
      byBranch.set(branch, children);

      const keys = new Set(
        parts.flatMap(({ schema }) => strings(schema["required"]))
      );

      common = common?.intersection(keys) ?? keys;

      for (const [name, group] of children) {
        if (hasDictionary || properties.has(name)) {
          declarations.push({
            name,
            group,
            branch,
            formatted: hasInt64Format(graph, group),
          });
        }
      }
    }

    const guaranteed = common?.union(visible) ?? visible;

    if (outer) {
      requireDictionaryKeys(common, byBranch);
      inheritUntagged(branches, byBranch, guaranteed);
      tagged(byBranch, guaranteed);
    }

    if (!declarations.some(({ formatted }) => formatted)) {
      return;
    }

    const ordinary = ordinaryFields(graph, byBranch, guaranteed);

    for (const [name, arms] of Map.groupBy(declarations, (arm) => arm.name)) {
      if (
        arms.some(
          ({ formatted, branch }) =>
            !formatted && ordinary.get(branch)?.has(name) === true
        )
      ) {
        continue;
      }

      for (const arm of arms) {
        if (arm.formatted && declare(name, arm.group)) {
          select(name, arm.group);
        }
      }
    }
  }

  function choices(parts: Layer[], outer: boolean) {
    for (const { trigger, branch, condition } of selectors(graph, parts)) {
      if (trigger !== undefined || condition) {
        inheritBranch(branch, outer);
      }

      if (trigger !== undefined && graph.dialect.jsonSchema2020) {
        if (outer) {
          candidates.push(branch);
        }

        applyFields(branch, outer && directional?.active.has(trigger));
      }
    }

    const groups = branchGroups(graph, parts).filter(Array.isArray);

    for (const arms of matchingBranches(groups, objects.evaluate)) {
      if (arms.length === 1) {
        inheritBranch(arms[0], outer);
      }

      if (
        arms.length > 1 &&
        !arms.some((arm) => objects.evaluate(arm) === true)
      ) {
        if (outer) {
          candidates.push(...arms);
        }

        include(arms, outer);
      }
    }
  }

  choices(layers, true);

  const conditions = new Map<string, boolean | null>();

  for (const layer of nested.values()) {
    choices([layer], false);

    for (const branch of conditionalBranches(
      graph,
      layer.node,
      layer.schema,
      conditions
    )) {
      applyFields(branch);
    }
  }

  return { objectBranches, ...(taggedIntegers.length && { taggedIntegers }) };
}

function conditionalFields(
  graph: Graph,
  roots: NodeRef[],
  properties: Map<string, NodeRef[]>,
  positions: ConditionalPositions
) {
  if (roots.length) {
    return;
  }

  const arms = positions.candidates.map(
    (item) => declaredPositions(graph, [...conjuncts(graph, item)]).properties
  );

  for (const name of commonIntegerFields(graph, arms)) {
    properties.set(name, []);
  }
}

const hasDictionaryIndex = ({ schema }: Layer) =>
  isRecord(schema["additionalProperties"]) ||
  schema["additionalProperties"] === false ||
  schema["maxProperties"] === 0;

const scalarTypes = new Set(["string", "boolean", "integer", "number", "null"]);

function scalarField(field: JsonValue) {
  if (
    !isRecord(field) ||
    Object.keys(field).some(
      (key) => !["type", "const", "description", "title"].includes(key)
    )
  ) {
    return [];
  }

  const value = field["const"];

  if (value === undefined) {
    return typesOf(field);
  }

  if (isString(value)) {
    return ["string"];
  }

  if (value === null) {
    return ["null"];
  }

  if (isNumber(value) && !unsafeInteger(value)) {
    return [Number.isInteger(value) ? "integer" : "number"];
  }

  return isBoolean(value) ? ["boolean"] : [];
}

function scalarIndex(extra: JsonValue | undefined) {
  if (extra === true || (isRecord(extra) && !Object.keys(extra).length)) {
    return scalarTypes;
  }

  if (!isRecord(extra) || Object.keys(extra).length !== 1) {
    return null;
  }

  const types = new Set(typesOf(extra));

  if (types.has("number")) {
    types.add("integer");
  }

  return types.size && types.isSubsetOf(scalarTypes) ? types : null;
}

// A named property hides sibling indexes on reads. Only skip their projection
// when every arm declares that name and all its types imply every fallback.
function dictionaryExceptions(schema: Raw) {
  const declared = new Map<string, Set<string>>();
  let accepted = scalarTypes;

  function include([name, field]: [string, JsonValue]) {
    const types = scalarField(field);

    if (!types.length || types.some((type) => !scalarTypes.has(type))) {
      return false;
    }

    const values = declared.get(name) ?? new Set<string>();

    for (const type of types) {
      values.add(type);
    }

    declared.set(name, values);

    return true;
  }

  function compatible(part: JsonValue) {
    const arms =
      isRecord(part) && onlyKeywords(part, ["anyOf", "oneOf"])
        ? [...list(part["anyOf"]), ...list(part["oneOf"])]
        : [part];

    let names: Set<string> | undefined;

    for (const arm of arms) {
      if (
        !isRecord(arm) ||
        arm["type"] !== "object" ||
        !onlyKeywords(arm, [
          "type",
          "properties",
          "required",
          "additionalProperties",
        ])
      ) {
        return false;
      }

      const { properties } = arm;
      const types = scalarIndex(arm["additionalProperties"]);

      if (!isRecord(properties) || !types) {
        return false;
      }

      const keys = new Set(Object.keys(properties));

      if (names && (names.size !== keys.size || !names.isSubsetOf(keys))) {
        return false;
      }

      if (
        strings(arm["required"]).some((name) => !keys.has(name)) ||
        !Object.entries(properties).every(include)
      ) {
        return false;
      }

      names = keys;
      accepted = accepted.intersection(types);
    }

    return true;
  }

  const parts = list(schema["allOf"]);

  if (!onlyKeywords(schema, ["type", "allOf"]) || !parts.every(compatible)) {
    return null;
  }

  const exceptions = new Set<string>();

  for (const [name, types] of declared) {
    if (!types.isSubsetOf(accepted)) {
      exceptions.add(name);
    }
  }

  const direct = parts.every(
    (part) => isRecord(part) && part["type"] === "object"
  );

  return !direct && exceptions.size === declared.size ? null : exceptions;
}

function dictionaryAssignments(
  layers: Layer[],
  indexes: Map<string, boolean> | null,
  exceptions: Set<string> | null,
  roots: NodeRef[],
  conditional: NodeRef[]
): DictionaryAssignments | undefined {
  if (!exceptions || !indexes || roots.length !== 1 || conditional.length) {
    return undefined;
  }

  if (layers.some(({ schema }) => hasChoice(schema))) {
    return undefined;
  }

  const assignments: DictionaryAssignments = new Map();
  const pendingByFallback = new Map<string, Map<string, boolean>>();

  for (const { node, schema } of layers) {
    const { additionalProperties: extra, properties } = schema;

    if (!isRecord(extra) || !isRecord(properties)) {
      continue;
    }

    const types = typesOf(extra);

    if (new Set(types).size !== types.length) {
      return undefined;
    }

    const key = types.join(",");
    const pending = pendingByFallback.get(key) ?? new Map(indexes);
    const local = new Map<string, boolean>();
    pendingByFallback.set(key, pending);
    assignments.set(node.id, local);

    for (const [name, required] of pending) {
      if (!Object.hasOwn(properties, name)) {
        local.set(name, required);
        pending.delete(name);
      }
    }
  }

  return assignments;
}

function dictionaryFields(
  graph: Graph,
  layers: Layer[],
  declared: Set<string>,
  required: Set<string>,
  exceptions: Set<string> | null
) {
  if (exceptions?.size === 0) {
    return null;
  }

  const dictionaries: { size: number; patternOnly: boolean }[] = [];
  const choices = layers.filter(({ schema }) => hasChoice(schema));
  const names = new Set(declared);
  let hasLiteral = false;

  function include(layer: Layer) {
    const { schema } = layer;
    const patterns = patternNames(schema);
    const literals = patterns.filter(isString);
    const local = new Set([...propertyNames(schema), ...literals]);
    const patternOnly = !hasDictionaryIndex(layer);

    hasLiteral ||= literals.length > 0;

    if (!patternOnly || patterns.includes(undefined)) {
      dictionaries.push({ size: local.size, patternOnly });
    }

    for (const name of local) {
      names.add(name);
    }
  }

  for (const layer of layers) {
    if (hasDictionaryIndex(layer) || hasPatterns(layer.schema)) {
      include(layer);
    }
  }

  if (
    !dictionaries.length &&
    (!choices.length || (!names.size && choices.length === 1))
  ) {
    return null;
  }

  const roots = choices.map(({ node }) => node);

  for (const layer of schemaLayers(
    graph,
    roots,
    "alternatives",
    constraintTarget
  )) {
    include(layer);
  }

  const applies = dictionaries.some(
    ({ size, patternOnly }) => size < names.size && (!patternOnly || hasLiteral)
  );

  return applies
    ? new Map(
        (exceptions ?? names).values().map((name) => [name, required.has(name)])
      )
    : null;
}

function sharedPatternFallback(
  graph: Graph,
  roots: NodeRef[],
  layers: Layer[]
) {
  const shared = layers.some(({ node, schema }) => {
    const extra = schema["unevaluatedProperties"];

    if (!isRecord(extra) || extra["format"] === "int64") {
      return false;
    }

    const numeric = typesOf(extra).some(
      (type) => type === "integer" || type === "number"
    );

    return (
      numeric &&
      (roots.length > 1 || roots[0]?.id !== node.id) &&
      schemaLayers(graph, node, "annotations", constraintTarget).some((layer) =>
        hasPatterns(layer.schema)
      )
    );
  });

  return shared && hasInt64Format(graph, roots);
}

function collect(
  graph: Graph,
  layers: Layer[],
  direction: Direction,
  roots: NodeRef[],
  conditional: NodeRef[],
  minimum: number,
  forced: Set<string> | null,
  exceptions: Set<string> | null,
  visibility?: BranchVisibility
) {
  const properties = new Map<string, NodeRef[]>();
  let length = minimum;
  const required = new Set<string>();
  const excluded = new Set<string>();
  const shared = new Set<string>();
  let restricted = false;

  for (const { node, schema: part } of layers) {
    restricted ||= restrictsKeys(part);

    const names = Object.keys(fields(graph.child(node, "properties")));
    const local = strings(part["required"]);

    for (const name of [...local, ...names]) {
      if (properties.has(name) || required.has(name)) {
        shared.add(name);
      }
    }

    for (const name of local) {
      required.add(name);
    }

    for (const name of names) {
      const child = graph.child(node, "properties", name);
      const siblings = properties.get(name) ?? [];
      siblings.push(child);
      properties.set(name, siblings);

      if (hidden(child, graph, direction)) {
        excluded.add(name);
      }
    }

    length = Math.max(length, arrayPrefix(graph, part).count);
  }

  const conditions = sharedConditions(layers);

  // A local field can carry the optional names without specialising any
  // referenced model. Otherwise an allOf sibling must carry them.
  const localFields = roots.some(
    ({ value }) => isRecord(value) && declaresFields(value)
  );

  const sharedKeys =
    !localFields && conditions.length > 0 && properties.size > 0;

  const requiredKeys = restricted && required.size > 0;

  const projectKeys =
    sharedKeys ||
    requiredKeys ||
    !shared.isDisjointFrom(required) ||
    !shared.isDisjointFrom(excluded);

  const visible = required.difference(excluded);

  const {
    directional,
    exclusive,
    projectKeys: branchKeys,
    projectInteger,
  } = branchRequirements(
    graph,
    layers,
    direction,
    visible,
    excluded,
    conditional,
    visibility
  );

  const declared = new Set(properties.keys());

  const indexes = dictionaryFields(
    graph,
    layers,
    declared,
    visible,
    exceptions
  );

  for (const name of visible.difference(declared)) {
    properties.set(name, []);
  }

  const int64 = sharedInt64(graph, layers);

  const positions = conditionalChildren(graph, layers, conditional, length);

  const projectedNames = new Set(declared);

  const branches = branchProperties(
    graph,
    layers,
    properties,
    positions,
    conditional,
    direction,
    {
      declared: projectedNames,
      required: visible,
      directional,
    },
    indexes
  );

  const assignments = dictionaryAssignments(
    layers,
    indexes,
    exceptions,
    roots,
    conditional
  );

  const { selected, prefixLength } = positions;
  const plainPatterns = new Set<string>();
  conditionalFields(graph, roots, properties, positions);

  const projection = projectedProperties(
    graph,
    layers,
    properties,
    indexes,
    forced
  );

  return {
    implicit: projection,
    deferred: branchContext(graph, layers),
    projectInteger,
    selected,
    rules: {
      ...branches,
      namedTargets: namedTargets(graph, layers),
      int64,
      integerChoice: int64
        ? undefined
        : integerChoice(graph, layers, conditional),
      projectKeys: projectKeys || branchKeys || !!indexes,
      dictionaryFields: indexes,
      dictionaryExceptions: exceptions,
      dictionaryAssignments: assignments,
      int64Index: int64Index(graph, layers),
      plainPatterns,
      container: containerScope(graph, layers, roots),
      declared: projectedNames,
      prefixLength,
      keys: {
        declared,
        restricted,
        exclusive,
        required: visible,
        hidden: excluded,
        conditions,
        directional,
      },
    },
    groups: childGroups(
      graph,
      layers,
      properties,
      Array.from({ length: prefixLength }, () => []),
      positions,
      exceptions,
      plainPatterns,
      assignments
    ),
  };
}

interface ArrayMatch {
  parentConstraints?: NodeRef[];
  nested?: true;
  itemsOnly?: { inlineScalars: NodeRef[] };
  itemTypes?: string[];
  items?: NodeRef[];
  reuse?: boolean;
  branches: NodeRef[];
  required?: NodeRef[];
  alternatives: NodeRef[];
}

function withoutExpandedChoices(
  graph: Graph,
  { node, schema }: Layer,
  retained: Set<string>
) {
  const { $ref, allOf, anyOf, oneOf, ...value } = schema;
  inheritIntegerDigits(schema, value);

  if (retained.size) {
    for (const key of ["oneOf", "anyOf"]) {
      const options = list(schema[key]);

      if (
        options.some((_, index) =>
          retained.has(graph.child(node, key, index).id)
        )
      ) {
        value[key] = options;
      }
    }
  }

  return Object.keys(value).length ? [{ ...node, value }] : [];
}

const choiceKeys = ["$ref", "allOf", "anyOf", "oneOf"];
const arrayKeys = ["type", "items", "minItems", "maxItems", "uniqueItems"];

const onlyKeywords = (schema: Raw, keys: string[]) =>
  Object.keys(schema).every(
    (key) => keys.includes(key) || aliasMetadata.has(key)
  );

function isInlineScalarArray(arm: NodeRef) {
  const schema = fields(arm);
  const { items } = schema;

  return (
    isRecord(items) &&
    onlyKeywords(schema, arrayKeys) &&
    onlyKeywords(items, ["type", "minLength", "maxLength", "pattern"])
  );
}

function integerArrayBranches(
  graph: Graph,
  layers: Map<string, Layer>,
  direction: Direction
): ArrayMatch[] {
  const groups = branchGroups(graph, layers.values())
    .filter((group): group is NodeRef[] => Array.isArray(group))
    .toArray();

  const single = groups.length === 1;

  if (!groups.length) {
    return [];
  }

  const parentArray = layers
    .values()
    .some(({ schema }) => typesOf(schema).includes("array"));

  const kinds = ["number", "string", "boolean", "object", "array", "null"].map(
    (kind) => ({ kind, ...kindAnalysis(graph, kind) })
  );

  const anyKind = "*";

  let mixed = false;

  let prefixed = layers
    .values()
    .some(({ schema }) => arrayPrefix(graph, schema).count > 0);

  let onlyArrayAndChoiceKeywords =
    !single &&
    layers.values().every(({ schema }) => onlyKeywords(schema, choiceKeys));

  const firstItems = new Map<NodeRef, NodeRef | undefined>();
  const nestedChoices: NodeRef[][] = [];
  let nestedObjects = 0;

  function itemKind(first: NodeRef[], parent: boolean): string | undefined {
    const possible = kinds.filter(({ evaluate }) =>
      first.every((item) => evaluate(item) !== false)
    );

    if (possible.length < 2) {
      return possible[0]?.kind;
    }

    if (
      !single &&
      possible.length === kinds.length &&
      integerDeclaration(schemaLayers(graph, first, "allOf", constraintTarget))
        .format
    ) {
      return anyKind;
    }

    if (
      parent &&
      possible.some(({ kind }) => kind === "object") &&
      first.some((node) =>
        hasAlternatives(fields(constraintTarget(graph, node)))
      )
    ) {
      return "object";
    }

    // Without a tuple prefix, string-only arms cannot constrain numeric items.
    if (
      possible.some(({ kind }) => kind === "number") &&
      possible.every(({ kind }) => kind !== "object" && kind !== "array")
    ) {
      mixed = true;

      return "number";
    }

    return undefined;
  }

  function firstKind(
    parts: Iterable<Layer>,
    branch?: NodeRef
  ): string | null | undefined {
    const first: NodeRef[] = [];
    let array = single || parentArray;

    for (const { node, schema } of parts) {
      onlyArrayAndChoiceKeywords &&=
        onlyKeywords(schema, choiceKeys) || onlyKeywords(schema, arrayKeys);
      const types = typesOf(schema);

      if (types.length && !types.includes("array")) {
        return null;
      }

      array ||= types.length > 0;
      const { at, count, max, tail } = arrayPositions(graph, node, schema);

      if (max === 0) {
        return null;
      }

      prefixed ||= count > 0;

      if (count || tail) {
        first.push(at(0));
      }
    }

    if (!array || !first.length) {
      return undefined;
    }

    if (branch && first.length === 1) {
      firstItems.set(branch, first[0]);
    }

    return itemKind(first, !branch);
  }

  function nestedObjectChoice(branch: NodeRef) {
    const parts = schemaLayers(graph, branch, "alternatives", constraintTarget);

    let objects = false;

    for (const group of branchGroups(graph, parts)) {
      if (!Array.isArray(group)) {
        return false;
      }

      const matching: NodeRef[] = [];

      for (const arm of group) {
        const armLayers = [...conjuncts(graph, arm)];
        const kind = firstKind(armLayers, arm);

        if (kind === "object") {
          objects = true;
          matching.push(arm);
        } else if (
          kind === undefined &&
          armLayers.some(({ schema }) => hasAlternatives(schema))
        ) {
          matching.push(arm);
        } else if (
          prefixed ||
          !["string", "boolean", "null"].includes(kind ?? "")
        ) {
          return false;
        }
      }

      if (matching.length > 1) {
        nestedChoices.push(matching);
      }
    }

    return objects;
  }

  function branchKind(branch: NodeRef) {
    const kind = firstKind(conjuncts(graph, branch), branch);

    if (kind === undefined && nestedObjectChoice(branch)) {
      nestedObjects += 1;

      return "object";
    }

    return kind;
  }

  const parent = single ? firstKind(layers.values()) : undefined;

  if (single && !isString(parent)) {
    return [];
  }

  const choices = groups.map((group) => Map.groupBy(group, branchKind));

  const numeric = kindAnalysis(graph, "integer").evaluate;

  const declaration = (nodes: NodeRef[]) =>
    integerDeclaration(
      schemaLayers(graph, nodes, "alternatives", constraintTarget, numeric)
    );

  const parents =
    parent === "number" ? groupItems(graph, [...layers.values()], []) : [];

  // A format alone also accepts nonnumeric items. A tuple's first item
  // cannot restrict the kinds accepted at later positions.
  const possible = kinds.filter(({ kind, evaluate }) => {
    if (single) {
      return parents.every((node) => evaluate(node) !== false);
    }

    return (
      prefixed ||
      mixed ||
      choices.every((group) => group.has(kind) || group.has(anyKind))
    );
  });

  const itemTypes = possible.map(({ kind }) =>
    kind === "number" ? "integer" : kind
  );

  function formatArm(
    arm: NodeRef,
    required: NodeRef[] = [],
    alternatives: NodeRef[] = []
  ): ArrayMatch {
    return {
      branches: [arm],
      required: [...required, arm],
      alternatives,
      itemTypes,
    };
  }

  function parentProjection(): ArrayMatch[] | undefined {
    const [choice] = choices;

    if (parent !== "number" || prefixed || !choice) {
      const ambiguous =
        (mixed && prefixed) || choices.some((group) => group.has(undefined));

      return ambiguous ? [] : undefined;
    }

    const branches = choice.get(undefined);
    const numbers = choice.get("number") ?? [];
    const candidates = [...numbers, ...(branches ?? [])];

    if (candidates.length > 1 && hasInt64Format(graph, candidates)) {
      if (mixed && branches) {
        return [
          { branches: numbers, alternatives: [] },
          ...branches.map((arm) => formatArm(arm)),
        ];
      }

      return [{ branches: candidates, alternatives: [] }];
    }

    if (!branches) {
      return undefined;
    }

    // A format alone accepts every kind. Share its items only if no
    // other arm accepts a nonempty array of the parent's items.
    const compatible = possible.some(({ kind }) => choice.has(kind));

    if (compatible || branches.length !== 1) {
      return [];
    }

    const items = groupItems(
      graph,
      [...schemaLayers(graph, branches, "allOf", constraintTarget)],
      []
    );

    return declaration(parents).integer && declaration(items).format
      ? [{ branches, required: branches, alternatives: [], items }]
      : [];
  }

  const projection = parentProjection();

  if (projection) {
    return projection;
  }

  function itemProjection(arm: NodeRef | undefined) {
    if (!arm || prefixed || parent !== "number") {
      return {};
    }

    const items = groupItems(graph, [...conjuncts(graph, arm)], []);

    const declarations = [
      ...schemaLayers(graph, items, "allOf", constraintTarget),
    ];

    const integer = declarations.some(({ schema }) => {
      const types = typesOf(schema);

      return types.length === 1 && types[0] === "integer";
    });

    const formatted = hasInt64Format(graph, parents);

    const literal = schemaLayers(
      graph,
      parents,
      "allOf",
      constraintTarget
    ).some(declaresIntegerLiteral);

    if (integer && isString(fields(arm)["$ref"]) && !formatted && !literal) {
      return { reuse: true };
    }

    const own = declaration(parents);
    const other = declaration(items);

    const split =
      (own.format && other.integer) || (own.integer && other.format);

    const exactLiteral = literal && other.integer && other.format;

    return split || exactLiteral ? { items } : {};
  }

  const singleTarget = (arms: NodeRef[]) =>
    new Set(arms.map((arm) => constraintTarget(graph, arm).id)).size === 1;

  function arrayTags(branch: NodeRef) {
    const item = firstItems.get(branch);
    const parts = item ? [...conjuncts(graph, item)] : [];

    const names = new Set(parts.flatMap(({ schema }) => propertyNames(schema)));

    return {
      branch,
      required: new Set(
        parts.flatMap(({ schema }) => strings(schema["required"]))
      ),
      tags: item
        ? selectorTags(graph, item, direction, names, true)
        : new Map<string, Set<TagValue>>(),
    };
  }

  function arrayTagIndex(choicesByTag: NodeRef[][]) {
    const arms = choicesByTag.map((group) => group.map(arrayTags));
    const first = arms[0] ?? [];

    for (const name of first[0]?.tags.keys() ?? []) {
      if (single && first.every(({ tags }) => tags.has(name))) {
        return { name, indexes: [], arms: first };
      }

      if (
        arms.length > 1 &&
        !arms.some((group) => group.every((arm) => arm.required.has(name)))
      ) {
        continue;
      }

      const indexes = arms.map((group) => distinctTags(group, name));

      if (indexes.every((index) => index !== null)) {
        return { name, indexes, arms: arms.flat() };
      }
    }

    return null;
  }

  function taggedGroups(matching: NodeRef[][]): ArrayMatch[] | null {
    const choicesByTag = matching.filter((group) => group.length > 1);

    const nestedIndex =
      nestedObjects && choicesByTag.length
        ? arrayTagIndex([...choicesByTag, ...nestedChoices])
        : null;

    const index = nestedIndex ?? arrayTagIndex(choicesByTag);

    if (!index && (!nestedObjects || choicesByTag.length)) {
      return null;
    }

    const deferred = nestedIndex ? choicesByTag.flat() : [];
    const retained = new Set(deferred.map(({ id }) => id));

    const parentConstraints = layers
      .values()
      .flatMap((layer) => withoutExpandedChoices(graph, layer, retained))
      .toArray();

    const shared = matching.filter((arms) => arms.length === 1).flat();
    const matched: ArrayMatch[] = [];

    if (!index || deferred.length) {
      const branches = [...shared, ...deferred];

      const scalars = choices.flatMap((choice) =>
        ["string", "boolean", "null"].flatMap((kind) => choice.get(kind) ?? [])
      );

      const projectItemsOnly =
        onlyArrayAndChoiceKeywords &&
        !prefixed &&
        nestedObjects === shared.length &&
        scalars.length + branches.length === groups.flat().length;

      return [
        {
          parentConstraints,
          branches,
          required: shared,
          nested: true,
          ...(projectItemsOnly && {
            itemsOnly: { inlineScalars: scalars.filter(isInlineScalarArray) },
          }),
          alternatives: [],
        },
      ];
    }

    if (shared.length) {
      matched.push({
        parentConstraints,
        branches: shared,
        required: shared,
        alternatives: choicesByTag.flat(),
      });
    }

    for (const { branch, tags } of index.arms) {
      const required = single ? [branch] : [...shared];
      const alternatives: NodeRef[] = [];

      for (const group of index.indexes) {
        const targets = new Set(
          tags
            .get(index.name)
            ?.values()
            .map((value) => group.get(value))
            .filter((target) => target !== undefined)
        );

        const siblings = targets.size === 1 ? required : alternatives;
        siblings.push(...targets);
      }

      matched.push({
        parentConstraints,
        branches: [branch],
        required,
        alternatives,
      });
    }

    return matched;
  }

  const untyped = new Set(
    choices.flatMap((choice) => choice.get(anyKind) ?? [])
  );

  return kinds.flatMap(({ kind }): ArrayMatch[] => {
    const matching = choices.map((choice) => [
      ...(choice.get(kind) ?? []),
      ...(choice.get(anyKind) ?? []),
    ]);

    const candidates = matching.flat();

    const sources = single
      ? [...candidates, ...layers.values().map(({ node }) => node)]
      : candidates;

    if (
      (single && kind !== parent) ||
      matching.some((arms) => !arms.length) ||
      !hasInt64Format(graph, sources)
    ) {
      return [];
    }

    const tagged = kind === "object" ? taggedGroups(matching) : null;

    if (tagged) {
      return tagged;
    }

    if (single && !singleTarget(candidates)) {
      return [];
    }

    const matched: ArrayMatch[] = [];

    const required = single
      ? candidates
      : matching.filter((arms) => arms.length === 1).flat();

    const ambiguous = single ? [] : matching.filter((arms) => arms.length > 1);

    const typed = required.filter((arm) => !untyped.has(arm));

    if (typed.length) {
      matched.push({
        ...itemProjection(required[0]),
        branches: typed,
        required,
        alternatives: ambiguous.flat(),
      });
    }

    function addAlternatives(group: NodeRef[]) {
      const alternatives = ambiguous.filter((other) => other !== group).flat();
      const branches: NodeRef[] = [];

      for (const arm of group) {
        const format = untyped.has(arm)
          ? kind === "number"
          : (prefixed || kind === "number") && hasInt64Format(graph, [arm]);

        if (required.length && format) {
          matched.push(formatArm(arm, required, alternatives));
        } else if (!untyped.has(arm)) {
          branches.push(arm);
        }
      }

      if (!branches.length) {
        return;
      }

      const own =
        kind === "object" && !required.length && hasInt64Format(graph, group);

      matched.push({
        branches,
        required,
        alternatives: own ? [] : alternatives,
      });
    }

    for (const group of ambiguous) {
      addAlternatives(group);
    }

    return matched;
  });
}

function branchPrefix(graph: Graph, branches: NodeRef[]) {
  let length = 0;

  for (const { schema } of schemaLayers(
    graph,
    branches,
    "allOf",
    constraintTarget
  )) {
    length = Math.max(length, arrayPrefix(graph, schema).count);
  }

  return length;
}

function sharedPosition(
  branch: boolean,
  siblings: NodeRef[],
  alternatives: NodeRef[],
  roots: NodeRef[]
) {
  const count = siblings.length + alternatives.length;

  return branch || !roots.length ? count > 0 : siblings.length > 0 && count > 1;
}

function inheritInteger(
  scope: Composition,
  choice: Composition["integerChoice"]
): Composition {
  if (!choice || scope.int64 || scope.integerChoice) {
    return scope;
  }

  return {
    ...scope,
    key: `conditional\0${scope.key}`,
    integerChoice: choice,
    projections: new Map(),
  };
}

function retainChild(
  parent: Composition,
  position: Position,
  child: Composition
) {
  if (position instanceof Object) {
    parent.dictionaries ??= new Map();
    parent.dictionaries.set(position.id, child);
  } else {
    parent.children.set(position, child);
  }
}

const isGuard = (entry: Guard | NodeRef[]): entry is Guard =>
  !Array.isArray(entry);

// A default-only conversion widens the response. A converted integer
// accepts either input but always decodes to bigint.
export type PatternNumber =
  | "integer"
  | "int64"
  | "conditional"
  | "response"
  | "converted";

const signedRange = { minimum: -(2n ** 63n), maximum: 2n ** 63n - 1n };

interface IntegerRange {
  minimum: number | bigint;
  maximum: number | bigint;
}

function rangeChecks({ schema }: Layer) {
  const checks = numericChecks(schema);
  const negative = schema["not"];

  if (isRecord(negative) && Object.keys(negative).length === 1) {
    const [bound] = numericChecks(negative);

    if (bound && bound.kind !== "multipleOf") {
      const inverse = { gt: "lte", gte: "lt", lt: "gte", lte: "gt" } as const;
      checks.push({ ...bound, kind: inverse[bound.kind] });
    }
  }

  return checks;
}

function outerRange(parts: Layer[], inherited?: IntegerRange): IntegerRange {
  if (parts.some(declaresLiteral)) {
    return signedRange;
  }

  let minimum = inherited?.minimum ?? -Infinity;
  let maximum = inherited?.maximum ?? Infinity;

  for (const { kind, value, exact } of parts.flatMap(rangeChecks)) {
    const bound = exact === undefined ? value : BigInt(exact);

    if ((kind === "gte" || kind === "gt") && bound >= minimum) {
      minimum =
        kind === "gt" && bound < signedRange.minimum
          ? BigInt(bound) + 1n
          : bound;
    }

    if ((kind === "lte" || kind === "lt") && bound <= maximum) {
      maximum =
        kind === "lt" && bound > signedRange.maximum
          ? BigInt(bound) - 1n
          : bound;
    }
  }

  return {
    minimum: minimum < signedRange.minimum ? minimum : signedRange.minimum,
    maximum: maximum > signedRange.maximum ? maximum : signedRange.maximum,
  };
}

function patternNumber(
  graph: Graph,
  choice: NodeRef,
  range: IntegerRange
): PatternNumber | undefined {
  const layers = [...conjuncts(graph, choice)];
  const groups = [...branchGroups(graph, layers)];

  const branches = groups.filter((entry): entry is NodeRef[] =>
    Array.isArray(entry)
  );

  const [guard, other] = groups.filter(isGuard);

  if (
    !groups.length ||
    other ||
    int64Type(layers) ||
    !hasInt64Format(graph, [choice])
  ) {
    return undefined;
  }

  const { evaluate: integer, local } = kindAnalysis(graph, "integer");

  function signedIntegers(value?: number) {
    const evaluated = new Map<string, boolean | null>();

    return (node: NodeRef) =>
      evaluateSchema(
        graph,
        node,
        (schema) => {
          const part = { ...schema };

          if (part["format"] === "int64") {
            delete part["format"];
          }

          if (value !== undefined) {
            const { minimum, maximum } = part;

            if (isNumber(minimum) && Number.isSafeInteger(minimum)) {
              if (value < minimum) {
                return false;
              }

              delete part["minimum"];
            }

            if (isNumber(maximum) && Number.isSafeInteger(maximum)) {
              if (value > maximum) {
                return false;
              }

              delete part["maximum"];
            }
          }

          return local(part);
        },
        evaluated
      );
  }

  // Two arms of oneOf can both cover the signed range while larger
  // integers still satisfy exactly one arm.
  const inRange = signedIntegers();

  const alternatives = (
    nodes: NodeRef | NodeRef[],
    include?: Predicate<NodeRef>
  ) => schemaLayers(graph, nodes, "alternatives", constraintTarget, include);

  const matches = (node: NodeRef) => {
    const value = fields(node);

    const formatOnly =
      value["format"] === "int64" && onlyKeywords(value, ["format"]);

    return formatOnly || integer(node) === true;
  };

  function nestedGuard(arm: NodeRef) {
    const [test, ...siblings] = branchGroups(
      graph,
      conjuncts(graph, arm)
    ).filter(isGuard);

    if (
      !test?.positive ||
      inRange(test.condition) === false ||
      inRange(test.positive) === false
    ) {
      return null;
    }

    const condition = [...conjuncts(graph, test.condition)];
    const result = [...conjuncts(graph, test.positive)];

    return {
      condition,
      result,
      test: test.condition,
      positive: test.positive,
      negative: test.negative,
      siblings,
      exact: int64Type([...condition, ...result]),
    };
  }

  function converts(arm: NodeRef) {
    return nestedGuard(arm)?.exact === true;
  }

  function decodedGuard(arm: NodeRef, include?: Predicate<NodeRef>) {
    const scope = nestedGuard(arm);

    if (!scope || (include && include(scope.test) !== true)) {
      return false;
    }

    const result = integerDeclaration(
      alternatives(scope.positive, include ?? inRange)
    );

    const nested = nestedGuard(scope.test);

    const format =
      integerDeclaration(alternatives(scope.test)).format ||
      (nested?.exact === true && integerDeclaration(nested.result).format);

    const paired = integerDeclaration(scope.condition).integer && result.format;

    const typed =
      result.integer ||
      (scope.exact && numericTypes(scope.result) !== undefined);

    return paired || (format && typed) || converts(scope.positive);
  }

  function branchProjection(): PatternNumber | undefined {
    const [group, second] = branches;

    if (!group || second) {
      return undefined;
    }

    if (group.filter(matches).length > 1) {
      const common = integerDeclaration(layers);

      const decodesInt64 = alternatives(group, integer).some(
        ({ schema }) =>
          (common.format || schema["format"] === "int64") &&
          (common.integer || typesOf(schema).includes("integer"))
      );

      const anyOf = layers.some(({ schema }) => schema["anyOf"] !== undefined);

      return anyOf && (decodesInt64 || group.some((arm) => decodedGuard(arm)))
        ? "response"
        : "integer";
    }

    const options = group.filter((node) => integer(node) !== false);

    const uncertain =
      options.length > 1 || options.some((node) => hasChoice(fields(node)));

    return uncertain && int64Type(alternatives(choice))
      ? "conditional"
      : undefined;
  }

  if (!guard) {
    return branchProjection();
  }

  const { condition: test, positive, negative } = guard;

  if (!positive || negative) {
    return undefined;
  }

  function requiredFormats(options: NodeRef[][]) {
    const roots = options.flatMap((arms) => (arms.length === 1 ? arms : []));

    return schemaLayers(graph, roots, "allOf", constraintTarget).filter(
      ({ schema }) => schema["format"] === "int64"
    );
  }

  const options = [...matchingBranches(branches, integer)];
  const condition = [...conjuncts(graph, test)];
  const predicate = [...layers, ...requiredFormats(options), ...condition];
  const consequent = [...conjuncts(graph, positive)];
  const active = [...predicate, ...consequent];
  const nested = nestedGuard(test);
  const result = nestedGuard(positive);

  const conditionChoices = [
    ...matchingBranches(
      branchGroups(graph, condition).filter(Array.isArray),
      integer
    ),
  ];

  function outsideRange(scope: Layer[], fallback?: NodeRef) {
    const allowed = outerRange(scope, range);

    const covered = fallback
      ? outerRange([...conjuncts(graph, fallback)])
      : signedRange;

    return (
      allowed.minimum < covered.minimum || allowed.maximum > covered.maximum
    );
  }

  // An int64 check in the predicate can fail outside its range. A nested
  // guard may also inherit the format from the only compatible sibling.
  function alwaysSelected() {
    const inherited = integerDeclaration(predicate);

    if (inherited.integer && inherited.format) {
      return false;
    }

    if (nested?.exact === true) {
      const fallback = nested.negative;

      if (fallback) {
        const rejects =
          integer(fallback) === false ||
          int64Type([...predicate, ...conjuncts(graph, fallback)]) ||
          outsideRange(layers, fallback);

        if (rejects && (fallback.value !== false || outsideRange(layers))) {
          return false;
        }
      }

      return (
        inRange(test) === true && int64Type([...predicate, ...nested.condition])
      );
    }

    const accepts =
      matches(test) ||
      (inRange(test) === true &&
        !integerDeclaration(alternatives(test, inRange)).integer);

    function unrestricted(arm: NodeRef) {
      if (inRange(arm) !== true || converts(arm)) {
        return false;
      }

      const own = integerDeclaration(conjuncts(graph, arm));

      return (
        !(own.integer || inherited.integer) || !(own.format || inherited.format)
      );
    }

    return accepts && conditionChoices.every((arms) => arms.some(unrestricted));
  }

  function requiredInt64() {
    if (int64Type(active)) {
      const guardSuppliesInteger =
        integerDeclaration(condition).integer &&
        !integerDeclaration(layers).integer &&
        consequent.every(({ schema }) => {
          const types = typesOf(schema);

          return (
            !hasChoice(schema) &&
            (types.includes("number") ||
              (!types.includes("integer") && schema["format"] !== "int64"))
          );
        });

      return !guardSuppliesInteger || !outsideRange(active);
    }

    // Untyped containers also check scalars. A sibling choice can require
    // every matching arm to supply the integer for that check.
    if (
      branches.length &&
      consequent.some(({ schema }) => hasUntypedContainer(schema)) &&
      sharedInt64(graph, active)
    ) {
      return true;
    }

    if (result?.exact !== true || !matches(result.test)) {
      return false;
    }

    if (
      result.siblings.some(
        (sibling) =>
          sibling.positive !== undefined &&
          inRange(sibling.condition) !== false &&
          integerDeclaration(conjuncts(graph, sibling.positive)).format
      )
    ) {
      return false;
    }

    return !int64Type([
      ...active,
      ...requiredFormats(conditionChoices),
      ...result.condition,
    ]);
  }

  const forced = alwaysSelected() && requiredInt64();

  function requiresInteger(arm: NodeRef) {
    if (integerDeclaration(conjuncts(graph, arm)).integer) {
      return true;
    }

    const scope = nestedGuard(arm);

    return scope?.exact === true && integerDeclaration(scope.result).integer;
  }

  // A successful guard runs on a fresh numeric token. Only the guard or
  // an independently selected consequent can convert it for a request.
  function checked(choices: Layer[]) {
    if (nested?.exact === true || result?.exact === true || int64Type(active)) {
      return true;
    }

    const guards = [...alternatives(test, inRange)];

    const formats =
      integerDeclaration(choices).format ||
      integerDeclaration(condition).format;

    const shared =
      formats &&
      numericTypes(guards) !== undefined &&
      int64Type([...choices, ...guards]);

    return shared || guards.some((layer) => int64Type([layer]));
  }

  function siblingProjection(then: NodeRef): PatternNumber | undefined {
    if (inRange(choice) === false) {
      return "integer";
    }

    const applicable = inRange(test) !== false && inRange(then) !== false;

    const exact =
      integerDeclaration(consequent).format || result?.exact === true;

    if (
      applicable &&
      exact &&
      options.some((arms) => arms.every(requiresInteger))
    ) {
      return undefined;
    }

    if (applicable && forced) {
      return "converted";
    }

    const choices = [...alternatives(branches.flat(), inRange)];

    if (
      choices.some((layer) => int64Type([layer])) ||
      (applicable && checked(choices))
    ) {
      return "conditional";
    }

    const results = [...alternatives(then, inRange)];

    if (
      !int64Type([...layers, ...choices, ...alternatives(test), ...results])
    ) {
      return "integer";
    }

    const declared = integerDeclaration(results);
    const decoded = applicable && (declared.format || declared.integer);

    return decoded || branches.some((arms) => arms.some(converts))
      ? "response"
      : "integer";
  }

  if (branches.length) {
    return siblingProjection(positive);
  }

  if (inRange(test) === false || inRange(positive) === false) {
    return "integer";
  }

  if (forced) {
    const checkedInteger =
      integerDeclaration(condition).integer || nested?.exact === true;

    return int64Type(active) && matches(test) && !checkedInteger
      ? "int64"
      : "converted";
  }

  if (int64Type(active)) {
    return "conditional";
  }

  function singleChoice(scope: Layer[]) {
    const [arms, more] = branchGroups(graph, scope);

    return Array.isArray(arms) && !more ? arms : [];
  }

  function independentArms(scope: Layer[]) {
    const arms = singleChoice(scope);

    const targets = new Set(arms.map((arm) => constraintTarget(graph, arm)));

    return (
      targets.size > 0 &&
      targets.values().every((arm) => !int64Type(alternatives(arm, inRange)))
    );
  }

  function lacksSharedInt64() {
    if (consequent.some(({ schema }) => hasChoice(schema))) {
      if (
        !nested ||
        nested.siblings.length ||
        conditionChoices.length ||
        inRange(nested.test) !== null
      ) {
        return false;
      }

      const shared = integerDeclaration(active);

      return (
        !shared.integer &&
        !shared.format &&
        !integerDeclaration(alternatives(test, inRange)).integer &&
        independentArms(consequent)
      );
    }

    const literal =
      integerDeclaration(consequent).format &&
      active.some(declaresIntegerLiteral);

    if (
      literal ||
      integerDeclaration(predicate).format ||
      numericTypes(active) !== undefined
    ) {
      return false;
    }

    return independentArms(condition);
  }

  function signedEndpoints(bounds: Iterable<Layer>) {
    let lower = Number.MIN_SAFE_INTEGER;
    let upper = Number.MAX_SAFE_INTEGER;

    for (const { schema } of [...active, ...bounds]) {
      const { minimum, maximum } = schema;

      if (isNumber(minimum) && Number.isSafeInteger(minimum)) {
        lower = Math.max(lower, minimum);
      }

      if (isNumber(maximum) && Number.isSafeInteger(maximum)) {
        upper = Math.min(upper, maximum);
      }
    }

    return [lower, upper].map((value) => {
      const accepts = signedIntegers(value);

      return (node: NodeRef) => accepts(node) === true;
    });
  }

  function inheritedConversion() {
    if (
      !nested ||
      !integerDeclaration(condition).integer ||
      !integerDeclaration(nested.result).format
    ) {
      return false;
    }

    const roots = [choice, test, nested.test];

    return signedEndpoints([...nested.condition, ...nested.result]).some(
      (accepts) => roots.every(accepts)
    );
  }

  function guardProjection(then: NodeRef): PatternNumber | undefined {
    if (lacksSharedInt64()) {
      return "integer";
    }

    const roots = [choice, test, then];

    if (int64Type(alternatives(roots)) || inheritedConversion()) {
      return "conditional";
    }

    if (!int64Type(alternatives(roots, inRange))) {
      return "integer";
    }

    if (
      result?.exact === true ||
      alternatives(test, inRange).some(
        ({ node, schema }) => schema["if"] !== undefined && converts(node)
      )
    ) {
      return "conditional";
    }

    const resultArms = singleChoice(consequent);

    const decoded =
      resultArms.length > 1 &&
      signedEndpoints(alternatives(resultArms, inRange)).some((accepts) => {
        const matching = resultArms.filter(accepts);

        return (
          matching.length > 1 &&
          roots.every(accepts) &&
          matching.some((arm) => decodedGuard(arm, accepts))
        );
      });

    return decoded || conditionChoices.some((arms) => arms.length > 1)
      ? "response"
      : undefined;
  }

  return guardProjection(positive);
}

export function patternNumbers(graph: Graph) {
  const cached = new Map<string, PatternNumber | undefined>();

  return function projectedPatternNumber(
    siblings: NodeRef[]
  ): PatternNumber | undefined {
    const choices = siblings.filter((node) => {
      const schema = fields(node);

      const numeric =
        schema["type"] === "integer" || schema["type"] === "number";

      return !numeric || !onlyKeywords(schema, ["type", ...scalarChecks]);
    });

    const [choice] = choices;

    if (!choice || choices.length !== 1 || siblings.length === 1) {
      return undefined;
    }

    const range = outerRange(
      siblings.map((node) => ({ node, schema: fields(node) }))
    );

    const key = `${range.minimum},${range.maximum}\0${choice.id}`;

    if (!cached.has(key)) {
      cached.set(key, patternNumber(graph, choice, range));
    }

    return cached.get(key);
  };
}

export function sharedScope(
  graph: Graph,
  roots: NodeRef[],
  direction: Direction,
  mode: "composition" | "sequence" | "branch" = "composition",
  {
    visibility,
    exceptions = null,
  }: { visibility?: BranchVisibility; exceptions?: Set<string> | null } = {},
  inheritedChoice?: Composition["integerChoice"],
  inheritedObjects: NodeRef[] = []
): Composition | undefined {
  const scopes = new Map<string, Composition>();

  const parents = new Map<
    Composition,
    { parent: Composition; position: Position }[]
  >();

  const needed = new Set<Composition>();
  const numeric = new Set<Composition>();
  const branchRoot = mode === "branch" ? roots : undefined;
  let contextual = false;
  let dynamic = false;

  // A bare format can refine a declared field in the same object. At a
  // pattern-only key the value must itself declare an int64 conversion.
  const conversions = new Map<NodeRef, boolean>();
  const projectedPatternNumber = patternNumbers(graph);

  function exactPattern(node: NodeRef) {
    let exact = conversions.get(node);

    if (exact === undefined) {
      exact = int64Type(
        schemaLayers(graph, node, "projectedDeclarations", constraintTarget)
      );
      conversions.set(node, exact);
    }

    return exact;
  }

  function sharedLayers(nodes: NodeRef[]) {
    const layers = new Map<string, Layer>();

    for (const layer of schemaLayers(graph, nodes, "allOf", constraintTarget)) {
      // A bare reference contributes no constraints of its own to this scope.
      if (
        isString(layer.schema["$ref"]) &&
        Object.keys(layer.schema).length === 1
      ) {
        continue;
      }

      layers.set(layer.node.id, layer);
    }

    return layers;
  }

  function scopeKey(
    nodes: NodeRef[],
    layers: Map<string, Layer>,
    conditional: NodeRef[],
    selectedBranch: boolean,
    implicit: boolean,
    prefix?: number,
    itemTypes?: string[]
  ) {
    const ids = graph.dialect.jsonSchema2020
      ? layers.keys()
      : new Set(nodes.map((node) => constraintTarget(graph, node).id));

    const shared = [...ids].toSorted();

    const parts = conditional.length
      ? [shared, ...conditional.map((node) => node.id).toSorted()]
      : shared;

    const key = JSON.stringify(
      selectedBranch ? [prefix, itemTypes, parts] : parts
    );

    return implicit ? `pattern\0${key}` : key;
  }

  function retain(
    result: Composition,
    deferred: ReturnType<typeof collect>["deferred"]
  ) {
    const integer = result.int64 || result.integerChoice !== undefined;

    if (integer) {
      numeric.add(result);
    }

    const stableKeys =
      result.keys !== undefined &&
      !result.keys.directional &&
      !result.keys.hidden.size;

    const canIndexInheritedTags =
      result.branch &&
      deferred === "container" &&
      result.roots.length > 1 &&
      stableKeys;

    if (canIndexInheritedTags) {
      result.inheritedTags = new Map();
    }

    if (
      deferred !== "local" ||
      result.literals ||
      result.objectBranches ||
      result.dictionaryFields
    ) {
      contextual = true;
      dynamic ||= deferred === "dictionary";
      needed.add(result);
    } else if (
      integer ||
      result.projectKeys ||
      result.keys?.exclusive ||
      result.container !== undefined
    ) {
      needed.add(result);
    }
  }

  function retainProjection(
    result: Composition,
    deferred: ReturnType<typeof collect>["deferred"]
  ) {
    retain(result, deferred === "objectGuard" ? "local" : deferred);

    if (deferred === "objectGuard") {
      result.keys = needed.has(result) ? result.keys : undefined;
      needed.add(result);
      contextual = true;
    }
  }

  function itemAlternatives(
    siblings: NodeRef[],
    alternatives: NodeRef[],
    branch: boolean,
    matches: ArrayMatch[]
  ) {
    siblings.push(...matches.flatMap(({ items }) => items ?? []));

    if (!alternatives.length || !(branch || matches.length)) {
      return alternatives;
    }

    const layers = schemaLayers(graph, siblings, "allOf", constraintTarget);
    const groups = branchGroups(graph, layers).filter(Array.isArray);
    const number = kindAnalysis(graph, "number").evaluate;

    const mixed = matchingBranches(groups, number).some((arms) => {
      const integers = arms.filter(
        (arm) => integerDeclaration(conjuncts(graph, arm)).integer
      );

      return integers.length > 0 && integers.length < arms.length;
    });

    if (!mixed) {
      return alternatives;
    }

    const formats = [];

    for (const item of alternatives) {
      const { format, integer } = integerDeclaration(conjuncts(graph, item));

      if (format && integer) {
        return alternatives;
      }

      if (format) {
        formats.push(item);
      }
    }

    siblings.push(...formats);

    return formats.length ? [] : alternatives;
  }

  function projectedItem(
    scope: Composition,
    position: Position,
    alternatives: NodeRef[],
    branch: boolean,
    matches: ArrayMatch[],
    itemTypes?: string[]
  ) {
    if (
      scope.int64 &&
      itemTypes &&
      (position === remainingItems || isNumber(position))
    ) {
      const item = {
        ...scope,
        key: `items\0${itemTypes.join(",")}\0${scope.key}`,
        selectedInteger:
          scope.selectedInteger?.includes("number") === true
            ? [...itemTypes, "number"]
            : itemTypes,
        projections: new Map(),
      };

      retain(item, "local");

      return item;
    }

    if (position !== remainingItems || !(branch || matches.length)) {
      return scope;
    }

    if (
      scope.int64 ||
      scope.integerChoice ||
      (!alternatives.length && scope.roots.length > 1)
    ) {
      return scope;
    }

    const choice = integerChoice(graph, [], [...scope.roots, ...alternatives]);
    const item = inheritInteger(scope, choice);
    retain(item, "local");

    return item;
  }

  function projectionInputs(
    parts: Layer[],
    nodes: NodeRef[],
    conditional: NodeRef[],
    matches: ArrayMatch[]
  ) {
    const itemsOnly =
      matches.length === 1 && !conditional.length && !visibility
        ? matches[0]?.itemsOnly
        : undefined;

    if (itemsOnly) {
      return {
        layers: parts.filter(({ schema }) => Array.isArray(schema["allOf"])),
        alternatives: [],
        literals: [],
        inlineScalars: itemsOnly.inlineScalars,
      };
    }

    return {
      layers: parts,
      alternatives: [
        ...conditional,
        ...matches.flatMap(({ branches, items }) => (items ? [] : branches)),
      ],
      literals: parts.length > 1 ? nodes : [],
      inlineScalars: [],
    };
  }

  function project(
    nodes: NodeRef[],
    conditional: NodeRef[],
    selectedBranch: boolean,
    depth = 0,
    at?: Position | NodeRef[],
    itemTypes?: string[],
    projection?: "pattern"
  ): Composition {
    if (nodes[0]) {
      checkSchemaDepth(nodes[0], depth);
    }

    const layers = sharedLayers(nodes);
    const forcedBranches = includeRequiredBranches(graph, layers);
    const branch = Array.isArray(at);
    const prefix = branch ? branchPrefix(graph, at) : 0;

    const key = scopeKey(
      nodes,
      layers,
      conditional,
      selectedBranch,
      projection === "pattern",
      branch ? prefix : undefined,
      itemTypes
    );

    const known = scopes.get(key);

    if (known) {
      for (const id of layers.keys()) {
        known.namedTargets.add(id);
      }

      return known;
    }

    const parts = [...layers.values()];

    if (at !== matchingProperties) {
      checkSharedBounds(graph, parts, nodes);

      if (intersectsPredicates(graph, parts)) {
        checkConditionalBounds(graph, nodes);
      }
    }

    const matches = branch
      ? []
      : integerArrayBranches(graph, layers, direction);

    const inputs = projectionInputs(parts, nodes, conditional, matches);

    const {
      rules,
      groups,
      deferred,
      selected,
      projectInteger,
      implicit: projected,
    } = collect(
      graph,
      inputs.layers,
      direction,
      nodes,
      inputs.alternatives,
      prefix,
      forcedBranches,
      nodes === roots ? exceptions : null,
      nodes === roots ? visibility : undefined
    );

    const result: Composition = {
      ...rules,
      ...literalScope(graph, inputs.literals, rules, nodes === branchRoot),
      keys: { ...rules.keys, forcedBranches },
      branch: mode === "branch",
      selectedInteger:
        selectedBranch && rules.int64 ? numericTypes(parts) : undefined,
      roots: nodes,
      key,
      children: new Map(),
      projections: new Map(),
    };

    if (sharedPatternFallback(graph, nodes, parts)) {
      result.projectKeys = true;
      contextual = true;
    }

    scopes.set(key, result);
    retainProjection(result, deferred);

    if (matches.length) {
      result.arrayBranches = new Map(
        matches.flatMap((match) => {
          const { branches, required, alternatives, reuse } = match;

          if (!required) {
            return [];
          }

          const sibling =
            reuse === true
              ? undefined
              : project(
                  [...(match.parentConstraints ?? nodes), ...required],
                  alternatives,
                  true,
                  depth + 1,
                  match.nested === true ? undefined : branches,
                  match.itemTypes
                );

          const nested =
            match.nested === true ? sibling?.arrayBranches : undefined;

          return [
            ...branches.map(
              ({ id }) => [id, nested?.get(id) ?? sibling] as const
            ),
            ...inputs.inlineScalars.map(({ id }) => [id, undefined] as const),
          ];
        })
      );
      needed.add(result);
      numeric.add(result);
    }

    function projectChild(position: Position, siblings: NodeRef[]) {
      const choices = selected.get(position) ?? [];

      const alternatives =
        position === remainingItems
          ? itemAlternatives(siblings, choices, branch, matches)
          : choices;

      if (!sharedPosition(branch, siblings, alternatives, nodes)) {
        return null;
      }

      const pattern = projection ?? projected(position, siblings);

      if (
        pattern &&
        !projection &&
        isString(position) &&
        !alternatives.length
      ) {
        const number = projectedPatternNumber(siblings);

        if (number) {
          result.patternNumbers ??= new Map();
          result.patternNumbers.set(position, number);
        }
      }

      if (pattern && !siblings.some(exactPattern)) {
        return null;
      }

      const child = projectedItem(
        project(
          siblings,
          alternatives,
          selectedBranch,
          depth + 1,
          position,
          undefined,
          pattern
        ),
        position,
        alternatives,
        branch,
        matches,
        itemTypes
      );

      projectInteger?.(result, position, alternatives, child);

      return child;
    }

    for (const [position, siblings] of groups) {
      const child = projectChild(position, siblings);

      if (!child) {
        continue;
      }

      const links = parents.get(child) ?? [];
      links.push({ parent: result, position });
      parents.set(child, links);
    }

    return result;
  }

  function retainParents(initial: Composition) {
    for (const scope of numeric) {
      for (const { parent } of parents.get(scope) ?? []) {
        numeric.add(parent);
      }
    }

    // Walk back from shared fields so recursive paths are retained only when needed.
    for (const child of needed) {
      for (const { parent, position } of parents.get(child) ?? []) {
        if (position === matchingProperties) {
          if (!numeric.has(child) || !roots[0]) {
            continue;
          }

          initial.sharedInt64Root = (branchRoot?.at(-1) ?? roots[0]).id;
        }

        retainChild(parent, position, child);
        needed.add(parent);
      }
    }
  }

  const initial = project(roots, inheritedObjects, mode === "branch");

  // A pattern in a branch can overlap only some keys of a sibling.
  // Probe the unconditional part at the enclosing value before choosing.
  if (dynamic && roots[0]) {
    initial.sharedInt64Root = roots[0].id;
  }

  retainParents(initial);

  // A literal or integer conversion may occur at any shared position. Leave
  // unrelated constraints to the local item or branch validator.
  const selected = mode !== "composition" && !contextual ? numeric : needed;

  if (selected.has(initial) || inheritedChoice) {
    return inheritInteger(initial, inheritedChoice);
  }

  const keepLocalSelectors =
    mode === "composition" && initial.keys?.directional?.project === true;

  return keepLocalSelectors ? { ...initial, localSelectors: true } : undefined;
}

function branchSiblings(
  { graph, node, schema }: TranslationContext,
  branch: NodeRef,
  keyword: string
) {
  const excluded = new Set([keyword]);

  if (keyword === "then" || keyword === "else") {
    excluded.add("if");
  }

  // A branch can evaluate a property or item before the outer fallback.
  // Literal projection accounts for those annotations per concrete value.
  const remainder =
    schema["unevaluatedItems"] ?? schema["unevaluatedProperties"];

  if (remainder !== undefined && !literalScope(graph, [branch]).literals) {
    excluded.add("unevaluatedItems");
    excluded.add("unevaluatedProperties");
  }

  const own = Object.fromEntries(
    Object.entries(schema).filter(([key]) => !excluded.has(key))
  );

  if (keyword === "dependentSchemas") {
    const other = Object.entries(fields(graph.child(node, keyword))).filter(
      ([key]) => graph.child(node, keyword, key).id !== branch.id
    );

    if (other.length) {
      own[keyword] = Object.fromEntries(other);
    }
  }

  inheritIntegerDigits(schema, own);

  return own;
}

function inheritedTagIndex(graph: Graph, direction: Direction, root: NodeRef) {
  const node = constraintTarget(graph, root);
  const schema = fields(node);
  const key = Array.isArray(schema["oneOf"]) ? "oneOf" : "anyOf";
  const options = list(schema[key]);

  if (
    options.length < 2 ||
    schema["$ref"] !== undefined ||
    schema["unevaluatedProperties"] !== undefined
  ) {
    return null;
  }

  const arms: NodeRef[] = [];
  let common: Set<string> | undefined;

  for (const position of options.keys()) {
    const arm = graph.child(node, key, position);
    const required = requiredTagNames(graph, arm);
    common = common?.intersection(required) ?? required;

    if (!common.size) {
      return null;
    }

    arms.push(arm);
  }

  const index = common && tagIndex(graph, direction, arms, common);

  if (!index || hasInt64Format(graph, [node], "projectedDeclarations")) {
    return null;
  }

  const { [key]: choice, ...siblings } = schema;
  inheritIntegerDigits(schema, siblings);

  const rest = Object.keys(siblings).length
    ? [{ ...node, value: siblings }]
    : [];

  return { ...index, rest };
}

function inheritedRoots(
  { graph, direction, node, rules }: TranslationContext,
  branch: NodeRef,
  alternative: boolean
) {
  if (rules?.localSelectors) {
    return [];
  }

  const roots = rules?.roots.filter((root) => root.id !== node.id) ?? [];

  const cache = alternative ? rules?.inheritedTags : undefined;

  if (!roots.length || !cache) {
    return roots;
  }

  const required = requiredTagNames(graph, branch);

  if (!required.size) {
    return roots;
  }

  return roots.flatMap((root) => {
    let index = cache.get(root);

    if (index === undefined) {
      index = inheritedTagIndex(graph, direction, root);
      cache.set(root, index);
    }

    if (!index || !required.has(index.name)) {
      return root;
    }

    const target = singleTaggedArm(index.matches(branch, "all"));

    return target ? [...index.rest, target] : root;
  });
}

function branchConstraints(
  context: TranslationContext,
  branch: NodeRef,
  keyword: string
): Composition | undefined {
  const { graph, node, schema, rules, direction } = context;
  const own = branchSiblings(context, branch, keyword);
  const alternative = keyword === "anyOf" || keyword === "oneOf";
  const inherited = inheritedRoots(context, branch, alternative);

  if (keyword === "then" && isRecord(schema["if"])) {
    inherited.push(graph.child(node, "if"));
  }

  const choice = rules?.integerChoice;

  const numeric =
    alternative && choice?.conditional === true && !choice.types
      ? choice
      : undefined;

  const conditional = rules?.objectBranches?.get(branch.id);
  const local = !conditional && !numeric && !inherited.length;

  const presence =
    alternative &&
    onlyKeywords(fields(branch), ["type", "required"]) &&
    onlyKeywords(own, [
      "type",
      "required",
      "properties",
      "additionalProperties",
    ]);

  if (local && (presence || !Object.keys(own).length)) {
    return undefined;
  }

  return sharedScope(
    graph,
    [{ ...node, value: own }, ...inherited, branch],
    direction,
    "branch",
    { exceptions: rules?.dictionaryExceptions ?? null },
    numeric,
    conditional
  );
}

function visibleBranch(
  { graph, direction, rules }: TranslationContext,
  branch: NodeRef,
  visibility: HiddenFields,
  scope?: Composition
): Composition | undefined {
  if (!rules) {
    return scope;
  }

  const local = sharedScope(graph, [branch], direction, "composition", {
    visibility: { parent: rules, selected: branch.id, fields: visibility },
  });

  if (!local) {
    return scope;
  }

  const selected = scope ?? local;
  const branchKey = `${rules.key}\0${branch.id}\0${selected.key}`;

  return {
    ...selected,
    key: branchKey,
    container:
      local.keys?.directional?.object === true ? "object" : selected.container,
    projectKeys: true,
    branch: false,
    keys: local.keys,
  };
}

export function matchingScope(
  context: TranslationContext,
  branch: NodeRef
): Composition | "selected" | undefined {
  const missing: HiddenFields = new Map();

  for (
    let scope = context.rules;
    scope?.keys?.directional;
    scope = scope.keys.directional.parent
  ) {
    if (scope.keys.directional.selected === branch.id) {
      return "selected";
    }

    for (const name of scope.keys.hidden) {
      missing.set(name, alwaysHidden());
    }

    const visibility = scope.keys.directional.siblings.get(branch.id);

    if (visibility) {
      for (const [name, arms] of visibility) {
        if (!missing.has(name)) {
          missing.set(name, arms);
        }
      }

      break;
    }
  }

  return missing.size ? visibleBranch(context, branch, missing) : undefined;
}

export function branchScope(
  context: TranslationContext,
  branch: NodeRef,
  keyword: string
): Composition | undefined {
  const { rules } = context;

  if (rules?.arrayBranches?.has(branch.id) === true) {
    return rules.arrayBranches.get(branch.id);
  }

  if (!isRecord(branch.value)) {
    return undefined;
  }

  if (
    keyword !== "if" &&
    rules?.projectKeys === true &&
    rules.keys?.forcedBranches?.has(branch.id) === true
  ) {
    return rules;
  }

  const scope = branchConstraints(context, branch, keyword);
  const directional = rules?.keys?.directional;

  const choice = ["anyOf", "oneOf"].includes(keyword);

  const inheritObjectScope =
    choice && directional?.object === true && directional.siblings.size > 0;

  const visibility = directional?.siblings.get(branch.id);

  if (!visibility && !inheritObjectScope) {
    return scope;
  }

  return visibleBranch(context, branch, visibility ?? new Map(), scope);
}

const aliasMetadata = new Set([
  "$schema",
  "$defs",
  "$id",
  "$anchor",
  "$dynamicAnchor",
  "$comment",
  "title",
  "description",
  "default",
  "deprecated",
  "readOnly",
  "writeOnly",
  "example",
  "examples",
]);

export function singleReference(graph: Graph, schema: Raw) {
  const { jsonSchema2020 } = graph.dialect;

  const metadata = (key: string) =>
    aliasMetadata.has(key) || (jsonSchema2020 && key.startsWith("x-"));

  if (Object.keys(schema).some((key) => key !== "allOf" && !metadata(key))) {
    return false;
  }

  let found = false;

  for (const part of list(schema["allOf"])) {
    if (jsonSchema2020 && part === true) {
      continue;
    }

    if (
      found ||
      !isRecord(part) ||
      !isString(part["$ref"]) ||
      Object.keys(part).some((key) => key !== "$ref" && !metadata(key))
    ) {
      return false;
    }

    found = true;
  }

  return found;
}

export function composition(
  graph: Graph,
  root: NodeRef,
  schema: Raw,
  direction: Direction,
  inherited?: Composition,
  nativeScalars = false
): Composition | undefined {
  if (inherited) {
    if (!inherited.branch && inherited.roots.length) {
      return inherited;
    }

    // Alternatives share numeric representations. A required or hidden key
    // belongs to the local conjunction that enforces it.
    const local = composition(graph, root, schema, direction);

    return { ...inherited, branch: false, keys: local?.keys };
  }

  const overlap =
    schema["patternProperties"] !== undefined &&
    (schema["properties"] !== undefined || schema["required"] !== undefined);

  const branching =
    introducesKeys(schema) &&
    (schema["type"] !== undefined || containerHint(schema) !== undefined);

  const grouped =
    (Array.isArray(schema["allOf"]) && !singleReference(graph, schema)) ||
    (Array.isArray(schema["anyOf"]) && Array.isArray(schema["oneOf"]));

  if (!overlap && !branching && !grouped && !hasSiblings(graph, root, schema)) {
    if (hasBoundPredicate(graph, schema)) {
      checkConditionalBounds(graph, [root]);
    }

    return undefined;
  }

  return sharedScope(graph, [root], direction, "composition", {
    exceptions: nativeScalars ? dictionaryExceptions(schema) : null,
  });
}
