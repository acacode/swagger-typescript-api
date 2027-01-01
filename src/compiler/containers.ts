import type { SchemaProjection } from "../api/contracts.ts";
import {
  arrayPositions,
  bound,
  declarationGroups,
  fallbackKeyword,
  fields as schemaFields,
  schemaLayers,
} from "../dialects/positions.ts";
import { typesOf, valueMatches } from "../dialects/predicate.ts";
import {
  isBoolean,
  isNumber,
  isRecord,
  isString,
  list,
  strings,
} from "../input/values.ts";
import type { Direction, Graph, JsonValue, NodeRef, Raw } from "../ir.ts";
import type { PartSelector } from "../runtime/types.ts";
import { containsBounds } from "./array-annotations.ts";
import type {
  Composition,
  HiddenArm,
  IntegerFallback,
  PatternNumber,
} from "./composition.ts";
import {
  branchPaths,
  branchScope,
  conditionalAnnotations,
  conditionRoots,
  conjuncts,
  dependencyAnnotations,
  evaluatedKeys,
  hasChoice,
  hasPatterns,
  hidden,
  groupPatterns,
  matchingProperties,
  matchingScope,
  otherProperties,
  patternNumbers,
  presenceName,
  propertyAnnotations,
  propertyPatterns,
  remainingItems,
  scalarFallback,
  selectors,
  sharedScope,
  singleReference,
  unicodePattern,
} from "./composition.ts";
import { constraintTarget } from "./limits.ts";
import { finite } from "./literals.ts";
import { modelName, sortedEntries, typeProjection } from "./names.ts";
import { checkPatternBounds, integerDeclaration } from "./numbers.ts";
import { objectMethods } from "./property-choices.ts";
import type { WireContext } from "./scalars.ts";
import { conditionTags } from "./tagged-alternatives.ts";
import type {
  RemainingKeys,
  Scalar,
  ArrayTypeExpr,
  ObjectTypeExpr,
  TypeExpr,
  Field,
} from "./types.ts";
import {
  annotation,
  anyObject,
  checkedArrayBounds,
  intersect,
  literal,
  objectProjection,
  tupleLength,
  union,
  typeKeys,
} from "./types.ts";

export interface TranslationContext {
  native: boolean;
  projection?: SchemaProjection;
  node: NodeRef;
  graph: Graph;
  schema: Raw;
  direction: Direction;
  rules: Composition | undefined;
  translate: (
    child: NodeRef,
    suffix: string,
    scope?: Composition | "allOf" | "dictionary"
  ) => TypeExpr;
  warn: (message: string) => void;
}

export const arrayType = ({
  schema,
  node,
  graph,
  rules,
  translate,
  warn,
}: TranslationContext): TypeExpr => {
  const {
    at,
    count,
    min,
    max: upper,
    tail,
  } = arrayPositions(graph, node, schema);

  let max = upper;

  if (min > max) {
    return "never";
  }

  const prefix: TypeExpr[] = [];

  const slots = isRecord(tail?.value) && rules ? rules.prefixLength : count;

  for (let index = 0; index < slots && index < max; index += 1) {
    const element = translate(
      at(index),
      `Item${index}`,
      rules?.children.get(index)
    );

    if (element === "never") {
      max = index;
      break;
    }

    prefix.push(element);
  }

  const item =
    max > prefix.length
      ? translate(at(count), "Item", rules?.children.get(remainingItems))
      : "never";

  if (item === "never") {
    max = prefix.length;
  }

  if (min > max) {
    return "never";
  }

  const array: ArrayTypeExpr = {
    kind: "array",
    prefix,
    item,
    ...(tail?.value !== undefined && { itemsDeclared: true }),
    min,
    ...(max !== Infinity && { max }),
  };

  const length = tupleLength(array);

  if (min > length || (max !== Infinity && max > length)) {
    warn(
      "Large array bounds cannot be represented by a finite TypeScript tuple."
    );
  }

  return array;
};

const objectIndex = (
  fields: Field[],
  extra: TypeExpr,
  warn?: TranslationContext["warn"]
): TypeExpr => {
  if (extra === "unknown" || fields.length === 0) {
    return extra;
  }

  const indexKey = typeKeys("index");
  const extraKey = indexKey(extra);
  const types = new Map<number, TypeExpr>([[extraKey, extra]]);

  // A pattern can narrow an open object without widening its string index.
  // Keep the fallback itself so its other keys do not acquire the pattern.
  function coveredByFallback(type: TypeExpr) {
    if (
      isString(extra) ||
      extra.kind !== "object" ||
      extra.index !== "unknown" ||
      extra.patterns
    ) {
      return false;
    }

    const field = typeProjection(type);

    if (
      isString(field) ||
      field.kind !== "object" ||
      checkedArrayBounds(type)
    ) {
      return false;
    }

    const { patterns, ...plain } = field;

    return patterns !== undefined && indexKey(plain) === extraKey;
  }

  const members =
    !isString(extra) && extra.kind === "union" ? extra.members : [extra];

  const scalars = new Set<string>();

  for (const member of members) {
    if (isString(member)) {
      scalars.add(member);
    } else if (member.kind === "literal" && member.value === null) {
      scalars.add("null");
    }
  }

  for (const { type } of fields) {
    if (
      !isString(type) &&
      type.kind === "literal" &&
      type.int64 === undefined &&
      scalars.values().some((scalar) => valueMatches(type.value, scalar))
    ) {
      continue;
    }

    if (type !== "never" && !coveredByFallback(type)) {
      types.set(indexKey(type), type);
    }
  }

  if (types.size > 1) {
    warn?.(
      "The dictionary index also allows declared property types because TypeScript index signatures cover every key."
    );
  }

  return union([...types.values()]);
};

const absent = (names: string[]): TypeExpr => ({
  kind: "object",
  fields: names.map((name) => ({ name, required: false, type: "never" })),
});

const numberProjection = (number: TypeExpr): TypeExpr => ({
  kind: "untyped",
  number,
  text: "string",
  array: "unknown",
  object: "unknown",
});

interface NumberLayer {
  schema: Raw;
  node?: NodeRef;
}

function ordinaryNumber(graph: Graph, { schema, node }: NumberLayer) {
  const numeric = typesOf(schema).includes("number");

  if (!node || numeric) {
    return numeric;
  }

  const branches = ["anyOf", "oneOf"].flatMap((key) =>
    list(schema[key]).map((_, index) => graph.child(node, key, index))
  );

  return schemaLayers(graph, branches, "alternatives", constraintTarget).some(
    ({ schema: branch }) =>
      typesOf(branch).some((type) => type === "integer" || type === "number")
  );
}

function keyDeclarations(graph: Graph, node: NodeRef, arm?: HiddenArm) {
  const integers: PartSelector[] = [];
  const formats: PartSelector[] = [];
  const exact: PartSelector[] = [];
  const numbers: PartSelector[] = [];

  function add(selector: PartSelector, source: Iterable<NumberLayer>) {
    const layers = [...source];
    const { integer, format } = integerDeclaration(layers);

    if (format) {
      (integer ? exact : formats).push(selector);
    } else if (integer) {
      integers.push(selector);
    } else if (layers.some((layer) => ordinaryNumber(graph, layer))) {
      numbers.push(selector);
    }
  }

  for (const { node: owner, schema } of conjuncts(graph, node)) {
    const names = isRecord(schema["properties"]) ? schema["properties"] : {};

    for (const [property, value] of Object.entries(names)) {
      if (isRecord(value)) {
        const composed = ["$ref", "allOf", "anyOf", "oneOf"].some(
          (key) => value[key] !== undefined
        );

        const layers = composed
          ? conjuncts(graph, graph.child(owner, "properties", property))
          : [{ schema: value }];

        add({ property }, layers);
      }
    }

    const except: string[] = [];

    for (const { pattern, child } of propertyPatterns(graph, owner)) {
      if (pattern) {
        except.push(pattern.source);
        add({ pattern: pattern.source }, conjuncts(graph, child));
      }
    }

    const key = fallbackKeyword(schema);

    if (isRecord(schema[key])) {
      add(
        { except, names: Object.keys(names) },
        conjuncts(graph, graph.child(owner, key))
      );
    }
  }

  return { integers, formats, exact, numeric: [...integers, ...numbers], arm };
}

export function matchOnly(
  condition: TypeExpr,
  projection?: TypeExpr
): TypeExpr {
  return {
    kind: "checked",
    type: "unknown",
    ...(projection !== undefined && { projection }),
    constraint: { kind: "if", condition, alternative: "never" },
  };
}

function conditionalNumber(ordinary: TypeExpr, exact: TypeExpr) {
  const allowed = union([ordinary, exact]);

  return matchOnly(allowed, allowed);
}

function selectedIntegerKeys(
  condition: TypeExpr,
  result: TypeExpr,
  negative = false
): TypeExpr {
  return {
    kind: "checked",
    type: "unknown",
    constraint: {
      kind: "if",
      condition,
      consequent: negative ? "unknown" : result,
      alternative: negative ? result : "unknown",
    },
  };
}

const dynamicSelector = (selector: PartSelector) => !("property" in selector);

type KeyDeclarations = ReturnType<typeof keyDeclarations>;

function overlappingKeys(
  { formats, exact, arm }: KeyDeclarations,
  { integers, numeric, arm: other }: KeyDeclarations
) {
  const alternatives =
    arm?.group && arm !== other && arm.group === other?.group;

  if ((!arm && !other) || alternatives === true) {
    return [];
  }

  const matches = [];

  const dynamic =
    formats.some(dynamicSelector) || integers.some(dynamicSelector);

  const independent = arm !== undefined && other !== undefined;

  const splitInt64 =
    formats.length > 0 && integers.length > 0 && (independent || dynamic);

  if (splitInt64) {
    matches.push({ formats, integers });
  }

  const completeInt64 =
    !other &&
    exact.length > 0 &&
    (numeric.some(dynamicSelector) || exact.some(dynamicSelector));

  if (completeInt64) {
    matches.push({ integers: exact });
  }

  return matches;
}

function splitScalarProjection({
  graph,
  node,
  rules,
  translate,
}: TranslationContext): TypeExpr {
  if (rules?.roots[0]?.id !== node.id || rules.int64) {
    return "unknown";
  }

  const guards = rules.keys?.conditions.filter(
    (owner) => schemaFields(owner)["if"] !== undefined
  );

  if (!guards || guards.length < 2) {
    return "unknown";
  }

  interface Guard {
    condition: NodeRef;
    negative: boolean;
  }

  const integers: Guard[] = [];
  const formats: Guard[] = [];

  for (const owner of guards) {
    const condition = graph.child(owner, "if");

    for (const key of ["then", "else"]) {
      const arm = graph.child(owner, key);
      const { integer, format } = integerDeclaration(conjuncts(graph, arm));

      if (integer !== format) {
        (integer ? integers : formats).push({
          condition,
          negative: key === "else",
        });
      }
    }
  }

  if (!integers.length || !formats.length) {
    return "unknown";
  }

  function active(parts: Guard[]) {
    return union(
      parts.map(({ condition, negative }) => {
        const test = translate(condition, "If");

        return negative ? selectedIntegerKeys(test, "never") : test;
      })
    );
  }

  return selectedIntegerKeys(
    "integer",
    intersect([
      conditionalNumber("integer", "int64"),
      selectedIntegerKeys(
        intersect([active(integers), active(formats)]),
        "int64"
      ),
    ])
  );
}

function splitIntegerProjection({
  graph,
  node,
  rules,
  translate,
  schema,
}: TranslationContext): TypeExpr {
  if (rules ? rules.roots[0]?.id !== node.id : !hasChoice(schema)) {
    return "unknown";
  }

  const arms = [...selectors(graph, [...conjuncts(graph, node)])].filter(
    ({ branch }) => isRecord(branch.value)
  );

  if (!arms.length) {
    return "unknown";
  }

  const groups = [
    keyDeclarations(graph, node),
    ...arms.map((arm) => keyDeclarations(graph, arm.branch, arm)),
  ];

  const guards = new Map<NodeRef, TypeExpr>();
  const groupsRequiringOneMatch = new Set<NodeRef[]>();

  function predicate(root: NodeRef) {
    const test = guards.get(root) ?? translate(root, "Selector");
    guards.set(root, test);

    return test;
  }

  function guarded(arm: HiddenArm | undefined, type: TypeExpr): TypeExpr {
    if (!arm) {
      return type;
    }

    if (arm.trigger !== undefined) {
      return selectedIntegerKeys(absent([arm.trigger]), type, true);
    }

    if (arm.group && !arm.condition) {
      groupsRequiringOneMatch.add(arm.group);
    }

    const test = predicate(arm.condition ?? arm.branch);

    return selectedIntegerKeys(test, type, arm.negative);
  }

  const projections: TypeExpr[] = [];
  const ordinary = new Set<KeyDeclarations>();
  const typed = groups.filter(({ numeric }) => numeric.length);

  const formatted = groups.filter(
    ({ formats, exact }) => formats.length || exact.length
  );

  for (const format of formatted) {
    for (const group of typed) {
      const matches = overlappingKeys(format, group);

      if (!matches.length) {
        continue;
      }

      ordinary.add(group);
      const { arm } = format;
      const other = group.arm;

      const projection: TypeExpr = {
        kind: "object",
        fields: [],
        patterns: matches.map((source) => ({
          source,
          type: numberProjection("int64"),
        })),
      };

      projections.push(
        guarded(arm, arm === other ? projection : guarded(other, projection))
      );
    }
  }

  if (!ordinary.size) {
    return "unknown";
  }

  const perKeyIntegerChoice = numberProjection(
    conditionalNumber("number", "int64")
  );

  for (const { numeric: integers, arm } of ordinary) {
    projections.push(
      guarded(arm, {
        kind: "object",
        fields: [],
        patterns: [{ source: { integers }, type: perKeyIntegerChoice }],
      })
    );
  }

  const uniqueMatches = [...groupsRequiringOneMatch].map((group): TypeExpr => ({
    kind: "oneOf",
    members: group.map(predicate),
  }));

  return selectedIntegerKeys(
    intersect([anyObject, ...uniqueMatches]),
    intersect(projections)
  );
}

function projectPatternNumber(
  type: TypeExpr,
  number: PatternNumber,
  { rules, direction }: TranslationContext
): TypeExpr {
  const skipResponseWidening =
    number === "response" && (direction === "input" || !sharedNumbers(rules));

  if (skipResponseWidening) {
    return type;
  }

  const scalar = typeProjection(type);

  if (
    scalar === "integer" &&
    (number === "int64" || (number === "converted" && direction === "output"))
  ) {
    return "int64";
  }

  return number !== "integer" && (scalar === "integer" || scalar === "number")
    ? union([type, "int64"])
    : type;
}

// A declared property and every pattern matching its name check the same
// value. A dynamic index does not guarantee that the patterns overlap.
function propertyChoiceScope(
  { graph, native }: TranslationContext,
  child: NodeRef,
  patterns: { child: NodeRef }[],
  scope: Composition | undefined
) {
  if (!native || !scope || !patterns.length || !graph.dialect.jsonSchema2020) {
    return scope;
  }

  const choice = constraintTarget(graph, child);
  const branches = schemaFields(choice)["oneOf"];

  if (!Array.isArray(branches)) {
    return scope;
  }

  const required = new Set(
    patterns.map((entry) => constraintTarget(graph, entry.child).id)
  );

  const index = branches.findIndex((_, i) =>
    required.has(constraintTarget(graph, graph.child(choice, "oneOf", i)).id)
  );

  return index === -1
    ? scope
    : {
        ...scope,
        key: JSON.stringify([scope.key, choice.id, index]),
        oneOfWinner: { id: choice.id, index },
      };
}

function compilePatterns(context: TranslationContext) {
  const { graph, node, schema, rules, translate, warn, direction } = context;
  const children = propertyPatterns(graph, node);

  const expressions = children.flatMap(({ key, pattern, child }, index) => {
    if (pattern === null) {
      warn(
        `The patternProperties key ${JSON.stringify(key)} is not a valid Unicode regular expression. Runtime validation skips it.`
      );

      return [];
    }

    const suffix = `Pattern${index}`;

    return [
      {
        key,
        pattern,
        child,
        type: translate(
          child,
          suffix,
          rules?.dictionaries?.get(child.id) ?? "dictionary"
        ),
        suffix,
      },
    ];
  });

  if (expressions.length > 1) {
    checkPatternBounds(graph, expressions);
  }

  const plain = sharedNumbers(rules) ? rules?.plainPatterns : undefined;

  const patterns = expressions.map(({ key, child, type }) => ({
    source: key,
    type,
    ...(plain?.has(child.id) === true && {
      plainNumber: true as const,
    }),
  }));

  const { names, others, matching } = groupPatterns(expressions);

  const matches = (name: string) =>
    names.has(name) || others.some(({ pattern }) => pattern.test(name));

  const types = (name: string, matched: typeof expressions) => {
    const scope =
      rules?.children.get(name) ??
      (matched.length > 1
        ? sharedScope(
            graph,
            matched.map(({ child }) => child),
            direction
          )
        : undefined);

    return matched.map(({ child, type, suffix }) =>
      scope ? translate(child, suffix, scope) : type
    );
  };

  function propertyTypes(name: string, child: NodeRef) {
    const matched = expressions.filter(({ pattern }) => pattern.test(name));
    const values = types(name, matched);

    if (child.value !== undefined) {
      const scope = propertyChoiceScope(
        context,
        child,
        matched,
        rules?.children.get(name)
      );

      values.unshift(translate(child, modelName(name), scope));
    }

    return values;
  }

  const index = (
    extra: TypeExpr,
    fallback: string,
    projected: Field[] = []
  ) => {
    const values = [extra, ...patterns.map(({ type }) => type)];
    const scope = rules?.children.get(matchingProperties);

    if (!scope || values.includes("unknown")) {
      return union(values);
    }

    // An index signature covers both isolated keys and overlapping keys.
    for (const { child, suffix } of expressions) {
      values.push(translate(child, suffix, scope));
    }

    if (extra !== "never") {
      values.push(translate(graph.child(node, fallback), "Value", scope));
    }

    for (const field of projected) {
      if (rules?.children.has(field.name) === true) {
        values.push(field.type);
      }
    }

    const indexKey = typeKeys("index");

    return union([
      ...new Map(values.map((value) => [indexKey(value), value])).values(),
    ]);
  };

  function projectPatternFields(fields: Field[]) {
    const localNumbers = patternNumbers(graph);
    const declared = new Set(fields.map(({ name }) => name));
    const projected = [...fields];

    const candidates =
      others.length && rules?.dictionaryFields
        ? names.union(rules.dictionaryFields)
        : names;

    for (const name of candidates.difference(declared)) {
      const matched = matching(name);

      if (matched.length) {
        const local =
          matched.length > 1 && rules?.dictionaryFields?.has(name) !== true;

        const number =
          rules?.patternNumbers?.get(name) ??
          (local ? localNumbers(matched.map(({ child }) => child)) : undefined);

        const values = number
          ? matched.map(({ type }) =>
              projectPatternNumber(type, number, context)
            )
          : types(name, matched);

        projected.push({
          name,
          type: intersect(values),
          required: false,
        });
      }
    }

    return {
      projected,
      complete: others.length === 0 && expressions.length === children.length,
    };
  }

  // Template indexes hide a narrower string index on reads. A dictionary
  // requiring int64 at every key already enforces the numeric pattern.
  function indexPatterns(exact: Composition["int64Index"]): typeof patterns {
    if (exact === undefined || !others.length) {
      return patterns;
    }

    return expressions.flatMap(({ key, pattern, type }): typeof patterns => {
      const numeric =
        type === "number" || type === "integer" || type === "int64";

      if (numeric && exact === "all") {
        return [];
      }

      const converted =
        numeric &&
        exact !== "all" &&
        !exact.values().some((name) => pattern.test(name));

      return [{ source: key, type: converted ? "int64" : type }];
    });
  }

  function signature(fields: Field[], extra: TypeExpr, fallback: string) {
    if (!expressions.length) {
      return { index: objectIndex(fields, index(extra, fallback), warn) };
    }

    const { projected, complete } = projectPatternFields(fields);

    if (complete && schema[fallback] === false) {
      return {
        projection: {
          kind: "object",
          fields: projected,
          additional: "never",
        } satisfies ObjectTypeExpr,
      };
    }

    const values = objectIndex(
      fields,
      index(extra, fallback, projected.slice(fields.length)),
      warn
    );

    const indexes = indexPatterns(rules?.int64Index);

    if (fields.length === projected.length && indexes === patterns) {
      return { index: values };
    }

    const projection: ObjectTypeExpr = {
      kind: "object",
      fields: projected,
      index: values,
      patterns: indexes,
      ...(sharedNumbers(rules) && { sharedNumbers: true }),
      ...(schema[fallback] !== undefined && { additional: extra }),
    };

    return { index: values, projection };
  }

  return { patterns, matches, types: propertyTypes, signature };
}

function taggedIntegerProjections({ node, rules }: TranslationContext) {
  if (!rules?.taggedIntegers || rules.roots.at(-1)?.id !== node.id) {
    return [];
  }

  return rules.taggedIntegers.map(({ tag, values, names }) =>
    selectedIntegerKeys(
      {
        kind: "object",
        fields: [
          { name: tag, required: true, type: union([...values].map(literal)) },
        ],
      },
      {
        kind: "object",
        fields: names.map((name) => ({
          name,
          required: false,
          type: numberProjection("int64"),
        })),
      }
    )
  );
}

interface RemainingFields {
  index?: TypeExpr;
  known: Map<string, TypeExpr>;
  split?: RemainingKeys;
  recursive?: string;
}

function absentDictionary(name: string, additional: Scalar): ObjectTypeExpr {
  return {
    kind: "object",
    fields: [{ name, type: "never", required: false }],
    index: additional,
    additional,
  };
}

// A declaration on the same object already checks the recursive value.
// Repeating its union on this required key expands recursive intersections.
function presentProperty(name: string): ObjectTypeExpr {
  const type = union([
    literal(null),
    "boolean",
    "string",
    "number",
    "int64",
    { kind: "mapped", wire: "unknown", projection: "object" },
  ]);

  return { kind: "object", fields: [{ name, required: true, type }] };
}

// Without the only exceptional name every entry uses the fallback.
// Explicit absence lets a value with an optional name match either side.
function remainingDictionary(
  object: ObjectTypeExpr,
  fields: Field[],
  index: TypeExpr,
  bounds?: RemainingFields
): TypeExpr {
  const mixed = { ...object, fields, index, additional: index };

  if (!bounds?.split || object.fields.length) {
    return mixed;
  }

  const { possible, additional } = bounds.split;
  const [name] = possible;

  if (
    name === undefined ||
    possible.length !== 1 ||
    additional === undefined ||
    Object.hasOwn(Object.prototype, name)
  ) {
    return mixed;
  }

  const present: TypeExpr =
    bounds.recursive === name
      ? intersect([{ ...mixed, fields: [] }, presentProperty(name)])
      : { ...mixed, fields: [{ name, type: index, required: true }] };

  const dictionary = union([absentDictionary(name, additional), present]);

  if (!fields.length) {
    return dictionary;
  }

  // Inherited method types reference Object. Keep them separate so the
  // checker can reuse the ordinary fields across recursive intersections.
  const groups =
    bounds.recursive === undefined
      ? [fields]
      : Map.groupBy(fields, (field) => objectMethods.has(field.name)).values();

  return intersect([
    dictionary,
    ...Array.from(groups, (group): ObjectTypeExpr => ({
      kind: "object",
      fields: group,
    })),
  ]);
}

export function objectOnlyChoice(type: TypeExpr) {
  if (isString(type) || type.kind !== "oneOf" || !type.domains) {
    return false;
  }

  return type.domains.every(
    (domain) =>
      domain === "never" || (!isString(domain) && domain.kind === "object")
  );
}

function withKnownFields(fields: Field[], bounds?: RemainingFields) {
  const names = new Set(fields.map(({ name }) => name));
  const result = [...fields];

  for (const [name, type] of bounds?.known ?? []) {
    if (!names.has(name)) {
      result.push({ name, required: false, type });
    }
  }

  return result;
}

function openProjection(value: ObjectTypeExpr) {
  return (
    value.index === "unknown" ||
    (value.index === undefined &&
      value.additional === undefined &&
      !value.fields.length)
  );
}

// A presence test does not evaluate the property's value. Keep the existing
// JSON alternatives and refine only the object that carries the fallback.
function projectRemaining(
  type: TypeExpr,
  extra: TypeExpr | undefined,
  bounds?: RemainingFields
): TypeExpr {
  const value = typeProjection(type);

  if (isString(value)) {
    return type;
  }

  if (value.kind === "untyped") {
    const object = projectRemaining(value.object, extra, bounds);

    return object === value.object ? type : { ...value, object };
  }

  // Apply the dictionary split once, outside the sibling alternatives.
  function remainingMembers(
    expression: Extract<TypeExpr, { members: TypeExpr[] }>
  ) {
    if (expression.kind === "anyOf" && (!bounds || !isString(extra))) {
      return expression.members;
    }

    const local =
      expression.kind === "intersection" &&
      bounds?.split !== undefined &&
      expression.members.some(
        (part) => !isString(part) && part.kind === "untyped"
      );

    const objects = local && expression.members.some(objectOnlyChoice);

    return expression.members.map((part) => {
      if (local && !isString(part)) {
        if (part.kind === "untyped") {
          return projectRemaining(objects ? part.object : part, extra, bounds);
        }

        if (part.kind !== "oneOf") {
          return part;
        }
      }

      const projection = projectRemaining(part, extra, bounds);

      if (projection === part || isString(part) || part.kind !== "checked") {
        return projection;
      }

      return { ...part, projection };
    });
  }

  function bounded(field: Field) {
    if (field.trigger && bounds && isString(extra)) {
      return { name: field.name, required: field.required, type: extra };
    }

    return field.type === "unknown" && extra !== undefined
      ? { ...field, type: bounds?.known.get(field.name) ?? extra }
      : field;
  }

  if (value.kind === "oneOf") {
    if (!value.domains || !bounds || extra === undefined) {
      return type;
    }

    const domains = value.domains.map((domain) =>
      !isString(domain) && domain.kind === "object"
        ? { ...domain, fields: domain.fields.map(bounded) }
        : domain
    );

    return { ...value, domains };
  }

  if ("members" in value) {
    const members = remainingMembers(value);

    return members.some((part, i) => part !== value.members[i])
      ? { ...value, members }
      : type;
  }

  if (value.kind !== "object" || value.patterns || value.index === "never") {
    return type;
  }

  if (extra === undefined) {
    return openProjection(value)
      ? {
          ...value,
          fields: withKnownFields(value.fields, bounds),
          ...(value.index === "unknown" &&
            bounds?.index !== undefined && {
              index: bounds.index,
              additional: bounds.index,
            }),
        }
      : type;
  }

  const fields = value.fields.map((field) =>
    field.evaluated === false ? bounded(field) : field
  );

  if (value.index === "unknown") {
    return remainingDictionary(
      value,
      withKnownFields(fields, bounds),
      extra,
      bounds
    );
  }

  return fields.some((field, i) => field !== value.fields[i])
    ? { ...value, fields }
    : type;
}

function annotationValue(raw: JsonValue | undefined): TypeExpr | undefined {
  if (!isRecord(raw) || Object.keys(raw).length !== 1) {
    return undefined;
  }

  const { type } = raw;

  if (
    type === "string" ||
    type === "number" ||
    type === "integer" ||
    type === "boolean"
  ) {
    return type;
  }

  const value = raw["const"];

  return value === undefined || isRecord(value) || Array.isArray(value)
    ? undefined
    : literal(value);
}

function annotationField(
  { graph, node, translate }: WireContext,
  owner: NodeRef,
  name: string,
  raw: JsonValue,
  closed: boolean
) {
  if (
    closed ||
    !isRecord(raw) ||
    !isString(raw["$ref"]) ||
    Object.keys(raw).length !== 1
  ) {
    return annotationValue(raw);
  }

  const child = graph.child(owner, "properties", name);

  return constraintTarget(graph, child).id === node.id
    ? translate(child, modelName(name))
    : undefined;
}

function annotationFields(
  context: WireContext,
  roots: NodeRef[],
  closed: boolean
): { fields: Field[]; required: Set<string> } | undefined {
  const fields: Field[] = [];
  const required = new Set<string>();
  const { graph } = context;
  const allowed = ["properties", "required", "$ref", "allOf"];

  if (!closed) {
    allowed.push(
      "items",
      "prefixItems",
      "type",
      "minimum",
      "maximum",
      "exclusiveMinimum",
      "exclusiveMaximum",
      "multipleOf",
      "contains",
      "minContains",
      "maxContains",
      "not",
      "if",
      "then",
      "else"
    );
  }

  const mode = closed ? "allOf" : "annotations";

  for (const { schema, node } of schemaLayers(
    graph,
    roots,
    mode,
    constraintTarget
  )) {
    if (Object.keys(schema).some((key) => !allowed.includes(key))) {
      return undefined;
    }

    const ref = schema["$ref"];

    const impossible =
      isString(ref) &&
      constraintTarget(graph, graph.resolve(node, ref)).value === false;

    if (impossible || list(schema["allOf"]).includes(false)) {
      return undefined;
    }

    for (const name of strings(schema["required"])) {
      required.add(name);
    }

    const { properties } = schema;

    if (!isRecord(properties)) {
      continue;
    }

    for (const [name, raw] of Object.entries(properties)) {
      const type = annotationField(context, node, name, raw, closed);

      if (type === undefined) {
        return undefined;
      }

      fields.push({ name, type, required: false });
    }
  }

  if (!closed) {
    return { fields, required };
  }

  const names = new Set(fields.map(({ name }) => name));

  if (names.size !== fields.length || !required.isSubsetOf(names)) {
    return undefined;
  }

  return {
    fields: fields.map((field) => ({
      ...field,
      required: required.has(field.name),
    })),
    required,
  };
}

function dictionaryArm({ value }: NodeRef) {
  return (
    isRecord(value) &&
    Object.keys(value).length === 1 &&
    value["additionalProperties"] !== undefined
  );
}

function remainingObject(schema: Raw, object: TypeExpr): TypeExpr {
  return schema["type"] === "object"
    ? object
    : {
        kind: "untyped",
        text: "string",
        number: "number",
        array: "unknown",
        object,
      };
}

function closedAlternative(
  schema: Raw,
  fields: Field[],
  additional: Scalar,
  index: TypeExpr
): TypeExpr {
  // If the dictionary fails, the other arm must evaluate every key.
  // Its property types must not leak into arbitrary dictionary entries.
  const declared: ObjectTypeExpr = {
    kind: "object",
    fields,
    additional: "never",
  };

  const open: ObjectTypeExpr = {
    kind: "object",
    fields: [],
    index: additional,
    additional,
  };

  const object = index === additional ? open : union([open, declared]);

  return remainingObject(schema, object);
}

function allowsFraction(value: TypeExpr) {
  if (isString(value)) {
    return value === "number";
  }

  return (
    value.kind === "ref" ||
    (value.kind === "literal" &&
      isNumber(value.value) &&
      !Number.isInteger(value.value))
  );
}

function remainingKeys(
  fields: Field[],
  additional: Scalar,
  index: TypeExpr,
  closed: boolean
): RemainingKeys {
  const common = { additional, patterns: [] };

  if (index === additional) {
    return { ...common, possible: [] };
  }

  const declared = new Map<string, boolean>();

  for (const [name, annotations] of Map.groupBy(
    fields,
    (field) => field.name
  )) {
    // Only exempt a named property if it can exceed the caller's fallback.
    // In a closed choice its name still belongs to the finite alternative.
    if (!closed && objectIndex(annotations, additional) === additional) {
      continue;
    }

    const values = [additional, ...annotations.map((field) => field.type)];

    declared.set(
      name,
      values.includes("integer") && !values.some(allowsFraction)
    );
  }

  return {
    ...common,
    possible: [...declared.keys()],
    declared: Object.fromEntries(declared),
  };
}

interface RemainingProjection {
  keys: RemainingKeys;
  projection: TypeExpr;
}

// A presence-only name cannot borrow an exceptional value from another key.
// The same holds for declarations already covered by the fallback.
function remainingFields(
  fields: Field[],
  required: Set<string>,
  additional: Scalar,
  index: TypeExpr
) {
  const bounds = new Map<string, TypeExpr>();

  if (index === additional) {
    return bounds;
  }

  const declarations = Map.groupBy(fields, (field) => field.name);
  const binding = typeKeys("binding");
  const signature = binding(index);

  for (const name of required.union(new Set(declarations.keys()))) {
    const value = objectIndex(declarations.get(name) ?? [], additional);

    if (
      !Object.hasOwn(Object.prototype, name) &&
      binding(value) !== signature
    ) {
      bounds.set(name, value);
    }
  }

  return bounds;
}

// A bare required arm evaluates no fields. When the single declaration
// fails, the required keys must all be present and the name uses the fallback.
function presenceAlternative(
  schema: Raw,
  fields: Field[],
  required: Set<string>,
  additional: Scalar,
  index: TypeExpr
): TypeExpr | undefined {
  const arms = list(schema["anyOf"]);
  const [field] = fields;

  if (arms.length !== 2 || !field || fields.length !== 1 || !required.size) {
    return undefined;
  }

  const simple = (key: string) =>
    arms.some(
      (arm) =>
        isRecord(arm) && Object.keys(arm).length === 1 && arm[key] !== undefined
    );

  if (!simple("properties") || !simple("required") || index === additional) {
    return undefined;
  }

  if (
    required.has(field.name) ||
    [field.name, ...required].some((name) =>
      Object.hasOwn(Object.prototype, name)
    )
  ) {
    return undefined;
  }

  const { name: property } = field;

  function row(type: TypeExpr, present: boolean): ObjectTypeExpr {
    return {
      kind: "object",
      index,
      additional: index,
      fields: [
        { name: property, required: true, type },
        ...[...required].map((name) => ({
          name,
          required: present,
          type: additional,
        })),
      ],
    };
  }

  return remainingObject(
    schema,
    union([
      absentDictionary(field.name, additional),
      row(field.type, false),
      row(additional, true),
    ])
  );
}

function localFallback(rules: Composition, node: NodeRef) {
  return (
    rules.roots.length === 1 &&
    rules.roots[0]?.id === node.id &&
    rules.children.size === 0
  );
}

function remainingArms(
  { schema, node, graph, rules }: WireContext,
  closed: boolean
): NodeRef[] | undefined {
  if (
    rules &&
    (closed || schema["type"] !== undefined || !localFallback(rules, node))
  ) {
    return undefined;
  }

  const keyword = ["anyOf", "oneOf", "allOf", "$ref"].find(
    (key) => schema[key] !== undefined
  );

  if (keyword === undefined) {
    return undefined;
  }

  const keys = new Set([
    keyword,
    "type",
    "unevaluatedProperties",
    "unevaluatedItems",
  ]);

  if (
    Object.keys(schema).some((key) => !keys.has(key)) ||
    (schema["type"] !== undefined && schema["type"] !== "object")
  ) {
    return undefined;
  }

  const arms = schema[keyword];

  if (closed && (keyword !== "anyOf" || list(arms).length !== 2)) {
    return undefined;
  }

  if (keyword === "$ref") {
    return isString(arms)
      ? [constraintTarget(graph, graph.resolve(node, arms))]
      : undefined;
  }

  return list(arms).map((_, i) =>
    constraintTarget(graph, graph.child(node, keyword, i))
  );
}

function dictionarySplit(
  { graph, schema }: WireContext,
  roots: NodeRef[],
  fields: Field[],
  required: Set<string>,
  split: RemainingKeys
) {
  const recursive = fields.find(
    (field) => !isString(field.type) && field.type.kind === "ref"
  );

  if (!recursive) {
    return !required.size &&
      (schema["anyOf"] === undefined ||
        roots.some(
          ({ value }) => isRecord(value) && !Object.keys(value).length
        ))
      ? { split }
      : {};
  }

  const { name } = recursive;

  const declares = (root: NodeRef) =>
    conjuncts(graph, root).some(
      ({ schema: { properties } }) =>
        isRecord(properties) && Object.hasOwn(properties, name)
    );

  const common =
    split.possible.length === 1 &&
    (schema["allOf"] === undefined
      ? roots.every(declares)
      : roots.some(declares));

  return { split, ...(common && { recursive: name }) };
}

// A successful arm can evaluate a key instead of the fallback. Bound
// dictionary values by both possibilities without adding more JSON kinds.
function remainingChoice(
  context: WireContext,
  type: TypeExpr,
  extra: TypeExpr,
  methods: Map<string, TypeExpr>
): RemainingProjection | undefined {
  const { native, schema } = context;

  if (!native) {
    return undefined;
  }

  const closed = extra === "never";
  const alternatives = remainingArms(context, closed);

  if (!alternatives) {
    return undefined;
  }

  const dictionary = closed ? alternatives.find(dictionaryArm) : undefined;

  const additional = dictionary
    ? annotationValue(schemaFields(dictionary)["additionalProperties"])
    : extra;

  if (
    !isString(additional) ||
    additional === "never" ||
    additional === "unknown" ||
    additional === "int64"
  ) {
    return undefined;
  }

  const roots = alternatives.filter((arm) => arm !== dictionary);

  const declarations = annotationFields(context, roots, closed);

  if (!declarations || declarations.fields.length === 0) {
    return undefined;
  }

  const { fields, required } = declarations;
  const index = objectIndex(fields, additional);

  const bounds = remainingKeys(fields, additional, index, closed);

  if (!closed) {
    const known = new Map([
      ...remainingFields(fields, required, additional, index),
      ...methods,
    ]);

    const projection =
      presenceAlternative(schema, fields, required, additional, index) ??
      projectRemaining(type, index, {
        known,
        ...dictionarySplit(context, roots, fields, required, bounds),
      });

    return { keys: bounds, projection };
  }

  return {
    keys: bounds,
    projection: closedAlternative(schema, fields, additional, index),
  };
}

// Object.prototype methods appear on a spread of the model as optional
// fields. Check their scalar type in the model and fractions in the
// dictionary. A second integerFields check rejects generic forwarding.
function structuralFallback(
  context: WireContext,
  type: TypeExpr,
  extra: TypeExpr,
  keys: RemainingKeys | null,
  methods: Map<string, TypeExpr>
): RemainingProjection | undefined {
  if (!context.native || context.schema["type"] !== "object") {
    return undefined;
  }

  if (!keys || !keys.possible.length || keys.patterns.length || !methods.size) {
    return undefined;
  }

  const parent = typeProjection(type);

  if (
    isString(parent) ||
    parent.kind !== "intersection" ||
    !parent.members.includes(sharedObject)
  ) {
    return undefined;
  }

  const declared = new Map(keys.possible.map((name) => [name, false]));
  const fields: Field[] = [];

  for (const [name, value] of methods) {
    declared.set(name, value === "integer");
    fields.push({
      name,
      required: false,
      type: value === "integer" ? "number" : value,
    });
  }

  // The structural arm accepts interfaces. The index checks fresh extras.
  const inherited: ObjectTypeExpr = { kind: "object", fields };
  const index: ObjectTypeExpr = { kind: "object", fields: [], index: extra };

  const projection = intersect([
    ...parent.members.map((part) => (part === sharedObject ? inherited : part)),
    union([sharedObject, index]),
  ]);

  return {
    keys: { ...keys, declared: Object.fromEntries(declared) },
    projection,
  };
}

function unmatchedMethods(
  annotations: ReturnType<typeof propertyAnnotations>,
  extra: TypeExpr
) {
  const methods = new Map<string, TypeExpr>();

  if (!annotations) {
    return methods;
  }

  const { names, patterns } = annotations;

  if (extra === "never" ? !patterns.size : !scalarFallback(extra)) {
    return methods;
  }

  const matches = [...patterns].map(unicodePattern);

  if (!matches.every((pattern) => pattern !== null)) {
    return methods;
  }

  for (const name of objectMethods.difference(names)) {
    if (!matches.some((pattern) => pattern.test(name))) {
      methods.set(name, extra);
    }
  }

  return methods;
}

function addScalarAnnotations(
  schema: Raw,
  values: Set<TypeExpr>,
  methods: Map<string, Set<TypeExpr>>
) {
  const matched = new Set<string>();

  function add(raw: JsonValue, names: Iterable<string>) {
    const type = annotationValue(raw);

    if (type !== "string" && type !== "boolean") {
      return false;
    }

    values.add(type);

    for (const name of names) {
      methods.get(name)?.add(type);
      matched.add(name);
    }

    return true;
  }

  const { properties, patternProperties, additionalProperties } = schema;

  if (isRecord(properties)) {
    for (const [key, raw] of Object.entries(properties)) {
      if (!add(raw, [key])) {
        return false;
      }
    }
  }

  if (isRecord(patternProperties)) {
    for (const [key, raw] of Object.entries(patternProperties)) {
      const pattern = unicodePattern(key);

      if (
        !pattern ||
        !add(
          raw,
          objectMethods.values().filter((name) => pattern.test(name))
        )
      ) {
        return false;
      }
    }
  }

  return (
    additionalProperties === undefined ||
    additionalProperties === false ||
    add(additionalProperties, objectMethods.difference(matched))
  );
}

// An annotation can belong to a failing arm. Keep the fallback as a
// possibility at every key, even when its name matches a known pattern.
function patternValues(
  { native, graph, node, rules }: WireContext,
  extra: TypeExpr,
  unmatched: Map<string, TypeExpr>
): RemainingFields | undefined {
  if (!native || !scalarFallback(extra) || rules?.container === "mixed") {
    return undefined;
  }

  if (rules && !localFallback(rules, node)) {
    return undefined;
  }

  const values = new Set([extra]);

  const methods = new Map(
    [...objectMethods].map((name) => [name, new Set([extra])])
  );

  let patterned = false;
  let choice = false;
  let covered = false;

  for (const { schema, node: owner } of schemaLayers(
    graph,
    node,
    "annotations",
    constraintTarget
  )) {
    const nested =
      owner !== node &&
      schema["unevaluatedProperties"] !== undefined &&
      schema["unevaluatedProperties"] !== false;

    if (
      schema["$dynamicRef"] !== undefined ||
      nested ||
      !addScalarAnnotations(schema, values, methods)
    ) {
      return undefined;
    }

    choice ||= hasChoice(schema);
    patterned ||= hasPatterns(schema);
    covered ||= schema["additionalProperties"] !== undefined;
  }

  if (!patterned || (covered && !choice)) {
    return undefined;
  }

  const known = choice
    ? new Map([...methods].map(([name, types]) => [name, union([...types])]))
    : unmatched;

  return { index: union([...values]), known };
}

function remainingProjection(
  context: WireContext,
  type: TypeExpr,
  child: NodeRef
) {
  const annotations =
    context.wire === "json" && child.value !== true
      ? propertyAnnotations(context.graph, context.node)
      : null;

  // A closed pattern choice has no scalar fallback, but unmatched method
  // names can still be inherited from Object.prototype.
  const keys = child.value === false ? null : (annotations?.keys ?? null);
  const uniform = keys?.possible.length === 0 && !keys.patterns.length;

  // A required field and the index can repeat the same child at every level.
  const extra = context.translate(
    child,
    "Remaining",
    uniform ? "dictionary" : undefined
  );

  if (uniform && typeProjection(extra) !== "unknown") {
    return { extra, keys, projection: projectRemaining(type, extra) };
  }

  const methods = unmatchedMethods(annotations, extra);

  const choice =
    remainingChoice(context, type, extra, methods) ??
    structuralFallback(context, type, extra, keys, methods);

  if (choice) {
    return { extra, ...choice };
  }

  // A request object can contain methods and fields omitted by toJSON.
  // Only the resulting JSON must satisfy the scalar index.
  const bounds =
    context.direction === "input" || annotations?.patterns.size === 0
      ? undefined
      : patternValues(context, extra, methods);

  const projection =
    bounds || methods.size
      ? projectRemaining(type, undefined, bounds ?? { known: methods })
      : type;

  return {
    extra,
    keys,
    projection: projection === type ? undefined : projection,
  };
}

export function remainingProperties(
  base: TypeExpr,
  context: WireContext,
  branches?: ReadonlyMap<string, string>
): TypeExpr {
  const { schema, graph, node } = context;
  const split = splitIntegerProjection(context);

  const projected = intersect([
    base,
    split,
    splitScalarProjection(context),
    ...taggedIntegerProjections(context),
  ]);

  const type: TypeExpr =
    split !== "unknown" || context.rules?.sharedInt64Root === node.id
      ? {
          kind: "checked",
          type: projected,
          constraint: { kind: "shareRequiredInt64" },
        }
      : projected;

  if (
    schema["unevaluatedProperties"] === undefined ||
    schema["additionalProperties"] !== undefined ||
    fallbackKeyword(schema) === "unevaluatedProperties"
  ) {
    return type;
  }

  const child = graph.child(node, "unevaluatedProperties");
  const id = branches?.get(child.id);

  const {
    extra,
    keys: bounds,
    projection,
  } = remainingProjection(context, type, child);

  return {
    kind: "checked",
    type,
    ...(projection !== undefined && { projection }),
    constraint: {
      kind: "unevaluatedProperties",
      schema: extra,
      ...(bounds && {
        keys: { ...bounds, objectOnly: schema["type"] === "object" },
      }),
      ...(id !== undefined && { id }),
    },
  };
}

export function untypedNumber(
  rules: Composition | undefined,
  checked: (type: "number" | "int64") => TypeExpr = (type) => type
): TypeExpr {
  if (rules?.int64 === true) {
    return checked("int64");
  }

  if (rules?.integerChoice?.canEmitBigInt === true) {
    return conditionalNumber(checked("number"), checked("int64"));
  }

  return checked("number");
}

// As with an untyped required keyword, presence alone neither forces an
// object nor marks its fields as evaluated for unevaluatedProperties.
export function requireBranchFields(
  names: string[],
  rules: Composition | undefined
): Extract<TypeExpr, { kind: "untyped" }> {
  return {
    kind: "untyped",
    array: "unknown",
    text: "string",
    number: untypedNumber(rules),
    object: {
      kind: "object",
      fields: names.map((name) => ({
        name,
        required: true,
        type: "unknown",
        evaluated: false,
        trigger: true,
      })),
    },
  };
}

export function inactiveIntegers(
  rules: Composition | undefined,
  selector: NodeRef,
  when: IntegerFallback["when"] = "always"
) {
  const ordinary: TypeExpr[] = [];

  for (const fallback of rules?.inactiveIntegers?.values() ?? []) {
    const { others, names } = fallback;

    if (fallback.selector !== selector.id || fallback.when !== when) {
      continue;
    }

    const fields = names.map((name): Field => {
      const types = rules?.children.get(name)?.integerChoice?.types;

      return {
        name,
        required: false,
        type:
          types?.every((type) => type === "number" || type === "integer") ===
          true
            ? "number"
            : numberProjection("number"),
      };
    });

    ordinary.push(
      union([
        { kind: "object", fields },
        ...others.map((source) =>
          intersect(
            source.map(({ name, negative }) =>
              negative
                ? absent([name])
                : requireBranchFields([name], rules).object
            )
          )
        ),
      ])
    );
  }

  return intersect(ordinary);
}

// A condition tests the JSON value, while only a selected declaration
// converts it. Either representation can therefore satisfy an integer test.
function numericPredicate(source: TypeExpr): TypeExpr | undefined {
  const type = typeProjection(source);

  if (type === "int64" || type === "integer" || type === "number") {
    return union([type === "number" ? type : "integer", "int64"]);
  }

  if (isString(type)) {
    return type;
  }

  if (type.kind === "untyped" && type.array === "unknown") {
    const object = numericPredicate(type.object);
    const number = numericPredicate(type.number);

    return object === undefined || number === undefined
      ? undefined
      : { ...type, object, number };
  }

  if (type.kind !== "object" || type.patterns || type.index !== undefined) {
    return undefined;
  }

  const fields: Field[] = [];

  for (const field of type.fields) {
    const value = numericPredicate(field.type);

    if (value === undefined) {
      return undefined;
    }

    fields.push({ ...field, type: value });
  }

  return { ...type, fields };
}

function annotationTest({ graph, node }: TranslationContext, test: TypeExpr) {
  const wide = schemaLayers(graph, node, "validation", constraintTarget).some(
    ({ schema }) => schema["format"] === "int64"
  );

  return wide ? numericPredicate(test) : test;
}

export function annotationGuard(
  context: TranslationContext,
  selection: ReturnType<typeof guardProjection>,
  test: TypeExpr
) {
  const excluded = conditionalAnnotations(context);

  if (
    !excluded ||
    (!excluded.impossible &&
      !excluded.positive.length &&
      !excluded.negative.length)
  ) {
    return selection;
  }

  function guard(names: string[], selected: TypeExpr = "unknown"): TypeExpr {
    if (!names.length && selected !== "unknown") {
      return selected;
    }

    const object = absent(names);

    const restriction =
      context.schema["type"] === "object"
        ? object
        : { ...requireBranchFields([], context.rules), object };

    return intersect([selected, restriction]);
  }

  const positive = guard(excluded.positive, selection?.positive);

  const predicate = excluded.tested ? annotationTest(context, test) : undefined;

  const selected =
    predicate === undefined ? positive : intersect([positive, predicate]);

  const other: TypeExpr =
    context.schema["type"] === "object"
      ? "never"
      : { ...requireBranchFields([], context.rules), object: "never" };

  return {
    positive: excluded.impossible ? other : selected,
    negative: guard(excluded.negative, selection?.negative),
  };
}

// Non-objects satisfy both properties and required. Only the positive arm
// admits them, even if the object cases are fully partitioned by a tag.
export function guardProjection(
  context: TranslationContext,
  predicate: NodeRef
) {
  const { rules } = context;
  const directional = rules?.keys?.directional;

  if (!directional) {
    return null;
  }

  const name = presenceName(context.graph, predicate);
  const names = name === undefined ? [] : [name];
  const present = requireBranchFields(names, rules);

  const tags =
    name === undefined
      ? conditionTags(context, predicate)
      : {
          positive: intersect([
            present.object,
            inactiveIntegers(rules, predicate, "present"),
          ]),
          negative: intersect([
            absent(names),
            inactiveIntegers(rules, predicate, "absent"),
          ]),
        };

  if (!tags) {
    return null;
  }

  return {
    positive: directional.object
      ? tags.positive
      : { ...present, object: tags.positive },
    negative: tags.negative,
  };
}

interface Visibility {
  excluded: TypeExpr;
  visible: TypeExpr;
}

function conditionalRequirements(context: TranslationContext) {
  const { schema, rules, translate } = context;
  const directional = rules?.keys?.directional;
  const alternatives = directional?.alternatives;

  if (!alternatives || !alternatives.size) {
    return [];
  }

  function match(branch: NodeRef, suffix: string) {
    const scope = matchingScope(context, branch);

    return scope === "selected" ? "unknown" : translate(branch, suffix, scope);
  }

  function selection(arm: HiddenArm): [TypeExpr, TypeExpr] {
    if (arm.trigger !== undefined) {
      return [requireBranchFields([arm.trigger], rules), absent([arm.trigger])];
    }

    if (!arm.condition) {
      return [match(arm.branch, "Alternative"), "unknown"];
    }

    if (isBoolean(arm.condition.value)) {
      return arm.condition.value === !arm.negative
        ? [match(arm.branch, arm.negative ? "Else" : "Then"), "never"]
        : ["never", "unknown"];
    }

    const condition = translate(arm.condition, "If");
    const tags = guardProjection(context, arm.condition);

    const [yes, no] = arm.negative
      ? [tags?.negative, tags?.positive]
      : [tags?.positive, tags?.negative];

    const test: TypeExpr = {
      kind: "checked",
      type: "unknown",
      projection: yes ?? match(arm.branch, arm.negative ? "Else" : "Then"),
      constraint: arm.negative
        ? { kind: "if", condition, consequent: "never", alternative: "unknown" }
        : { kind: "if", condition, alternative: "never" },
    };

    return [test, no ?? "unknown"];
  }

  const path = branchPaths();

  function visibility(
    arms: HiddenArm[],
    choiceEnforcesMatch = true
  ): Visibility {
    const exclusions: TypeExpr[] = [];
    const requirements: TypeExpr[] = [];

    const groups = Map.groupBy(arms, (arm) =>
      arm.condition ? undefined : arm.group
    );

    for (const [group, members] of groups) {
      const shared = members[0]?.nested;

      if (
        choiceEnforcesMatch &&
        shared &&
        group?.length === members.length &&
        members.every((arm) => path(arm.nested) === path(shared))
      ) {
        const nested = visibility(shared);
        exclusions.push(nested.excluded);
        requirements.push(nested.visible);
        continue;
      }

      const choices = new Map<NodeRef, TypeExpr>();

      for (const arm of members) {
        const [selected, other] = selection(arm);

        if (!arm.nested) {
          exclusions.push(selected);
          requirements.push(other);
          continue;
        }

        const nested = visibility(arm.nested, group !== undefined);
        exclusions.push(intersect([selected, nested.excluded]));

        if (group) {
          choices.set(arm.branch, intersect([selected, nested.visible]));
        } else {
          const branch = match(arm.branch, "Alternative");
          requirements.push(
            union([other, intersect([branch, nested.visible])])
          );
        }
      }

      if (group && choices.size) {
        requirements.push(
          union(
            group.map(
              (branch) => choices.get(branch) ?? match(branch, "Alternative")
            )
          )
        );
      }
    }

    return { excluded: union(exclusions), visible: intersect(requirements) };
  }

  const groups = Map.groupBy(strings(schema["required"]), (name) =>
    path(alternatives.get(name))
  );

  return [...groups.values()].flatMap((names): TypeExpr[] => {
    const [first] = names;
    const arms = first === undefined ? undefined : alternatives.get(first);

    if (
      !arms ||
      arms.some(
        (arm) =>
          !arm.nested &&
          arm.trigger !== undefined &&
          rules?.keys?.required.has(arm.trigger) === true
      )
    ) {
      return [];
    }

    const { excluded, visible } = visibility(arms);
    const field = requireBranchFields(names, rules);

    return [
      {
        kind: "checked",
        type: "unknown",
        projection:
          directional?.parent?.keys?.directional?.project === false
            ? "unknown"
            : {
                ...field,
                object: union([
                  intersect([field.object, visible]),
                  intersect([absent(names), excluded]),
                ]),
              },
        constraint: {
          kind: "if",
          condition: union([field, excluded]),
          alternative: "never",
        },
      },
    ];
  });
}

function dependencyProjection(
  rules: Composition | undefined,
  branch: NodeRef,
  name: string,
  source: TypeExpr,
  exclusions: ReturnType<typeof dependencyAnnotations>
): TypeExpr | undefined {
  const directional = rules?.keys?.directional;
  const dependency = exclusions.impossible.has(name) ? "never" : source;

  if (directional?.active.has(name) === true) {
    return dependency;
  }

  const fallback = inactiveIntegers(rules, branch);

  if (directional?.project !== true) {
    return fallback === "unknown" ? undefined : fallback;
  }

  const present = requireBranchFields([name], rules);

  const groups = exclusions.groups.get(name) ?? [];

  const guards = groups.map(({ names, owners }) =>
    union([
      absent(names),
      ...owners
        .slice(1)
        .map((other) => requireBranchFields([other], rules).object),
    ])
  );

  const object = union([
    intersect([
      absent([name]),
      ...guards,
      inactiveIntegers(rules, branch, "absent"),
    ]),
    intersect([present.object, dependency]),
  ]);

  const selected = intersect([object, fallback]);

  return directional.object ? selected : { ...present, object: selected };
}

function propertyBounds({ graph, node, schema }: TranslationContext) {
  const min = bound(schema["minProperties"], 0);
  const max = bound(schema["maxProperties"], Infinity);

  const grouped =
    Array.isArray(schema["allOf"]) && !singleReference(graph, schema);

  const sibling =
    isString(schema["$ref"]) &&
    (min > 0 || max !== Infinity || schema["type"] !== undefined);

  if (grouped || sibling) {
    let lower = min;
    let upper = max;

    for (const { schema: layer } of conjuncts(graph, node)) {
      lower = Math.max(lower, bound(layer["minProperties"], 0));
      upper = Math.min(upper, bound(layer["maxProperties"], Infinity));

      if (lower > upper) {
        return { min: lower, max: upper, impossible: true };
      }
    }
  }

  return { min, max, impossible: min > max };
}

export function containerChecks(context: TranslationContext): TypeExpr[] {
  const { schema, node, graph, translate } = context;
  const parts: TypeExpr[] = conditionalRequirements(context);

  if (schema["uniqueItems"] === true) {
    parts.push({
      kind: "checked",
      type: "unknown",
      constraint: { kind: "uniqueItems" },
    });
  }

  if (graph.dialect.jsonSchema2020 && schema["contains"] !== undefined) {
    const max = bound(schema["maxContains"], Infinity);
    const min = bound(schema["minContains"], 1);
    const child = graph.child(node, "contains");
    parts.push({
      kind: "checked",
      type: "unknown",
      ...(context.native && {
        projection: containsBounds(context, child, min, max),
      }),
      constraint: {
        kind: "contains",
        schema: translate(child, "Contains"),
        min,
        ...(max !== Infinity && { max }),
      },
    });
  }

  const required = schema["dependentRequired"];

  if (graph.dialect.jsonSchema2020 && isRecord(required)) {
    for (const [name, names] of sortedEntries(required)) {
      parts.push({
        kind: "checked",
        type: "unknown",
        constraint: {
          kind: "dependentRequired",
          name,
          required: strings(names),
        },
      });
    }
  }

  const { min, max, impossible } = propertyBounds(context);

  if (min || max !== Infinity || schema["propertyNames"] !== undefined) {
    const item = translate(graph.child(node, "propertyNames"), "Key");

    parts.push({
      kind: "checked",
      type: "unknown",
      ...((max === 0 || impossible) &&
        schema["type"] === undefined && {
          projection: {
            kind: "untyped",
            text: "string",
            number: untypedNumber(context.rules),
            array: "unknown",
            object: impossible
              ? "never"
              : { kind: "object", fields: [], index: "never" },
          },
        }),
      constraint: {
        kind: "propertyNames",
        schema: {
          kind: "array",
          prefix: [],
          min,
          ...(max !== Infinity && { max }),
          item,
        },
      },
    });
  }

  const dependencies = schema["dependentSchemas"];

  if (isRecord(dependencies)) {
    const exclusions = dependencyAnnotations(context);

    for (const [name] of sortedEntries(dependencies)) {
      const child = graph.child(node, "dependentSchemas", name);

      const dependency = translate(
        child,
        modelName(name),
        branchScope(context, child, "dependentSchemas")
      );

      const projection = dependencyProjection(
        context.rules,
        child,
        name,
        dependency,
        exclusions
      );

      parts.push({
        kind: "checked",
        type: "unknown",
        ...(projection !== undefined && { projection }),
        constraint: { kind: "dependent", name, schema: dependency },
      });
    }
  }

  return parts;
}

// Never drop a field supplied by another allOf layer or constrained by
// additionalProperties, propertyNames, or a matching pattern.
function omittedKeys(context: TranslationContext) {
  const { schema, projection } = context;
  const names = projection?.omitUndeclaredRequired;
  const additional = schema["additionalProperties"];
  const constrained = additional !== undefined && additional !== true;

  if (
    !names ||
    schema["propertyNames"] !== undefined ||
    constrained ||
    schema["unevaluatedProperties"] !== undefined
  ) {
    return null;
  }

  return new Set(names).intersection(new Set(strings(schema["required"])));
}

const sharedNames = (rules: Composition) =>
  rules.children.size ? rules.declared : [];

const objectKeys = (context: TranslationContext) => {
  const { graph, node, schema, rules } = context;
  const { max, impossible } = propertyBounds(context);
  const properties = isRecord(schema["properties"]) ? schema["properties"] : {};
  const { patterns, matches, types, signature } = compilePatterns(context);

  const required =
    rules?.keys?.required ?? new Set(strings(schema["required"]));

  const fallback = fallbackKeyword(schema);
  const additional = schema[fallback];
  const keys = finite(graph, graph.child(node, "propertyNames"));

  const allowed = keys
    ? new Set(keys.map(({ value }) => value).filter(isString))
    : undefined;

  const missing = [...required].filter(
    (name) => !Object.hasOwn(properties, name)
  );

  const omitted = omittedKeys(context);

  const extraNames = missing.filter(
    (name) =>
      rules?.keys?.declared.has(name) !== true &&
      (omitted?.has(name) !== true || matches(name))
  );

  const closed = additional === false && !patterns.length;

  const catchall =
    patterns.length > 0 || (additional !== undefined && additional !== false);

  const projected = new Set<string>();

  if (rules) {
    for (const name of sharedNames(rules)) {
      if (Object.hasOwn(properties, name)) {
        continue;
      }

      if (matches(name)) {
        if (rules.children.has(name)) {
          extraNames.push(name);
        }
      } else if (
        isRecord(additional) &&
        (rules.children.has(name) || rules.children.has(otherProperties))
      ) {
        projected.add(name);
      }
    }
  }

  return {
    properties,
    patterns,
    matches,
    signature,
    types,
    required,
    allowed,
    additional,
    fallback,
    closed,
    catchall,
    empty: max === 0,
    impossible:
      impossible ||
      (additional === false && missing.some((name) => !matches(name))),
    extras: [...extraNames, ...(allowed ?? [])].filter(
      (name) => additional !== false || matches(name)
    ),
    projected,
  };
};

const propertyFields = (
  context: TranslationContext,
  keys: ReturnType<typeof objectKeys>,
  extra: TypeExpr
): Field[] | undefined => {
  const { graph, node, direction, rules } = context;
  const { properties, required, allowed, additional } = keys;
  const fields: Field[] = [];

  const names = new Set([
    ...Object.keys(properties),
    ...keys.projected,
    ...keys.extras,
  ]);

  for (const name of [...names].toSorted()) {
    const child = keys.projected.has(name)
      ? graph.child(node, keys.fallback)
      : graph.child(node, "properties", name);

    const excluded =
      rules?.keys?.hidden.has(name) ?? hidden(child, graph, direction);

    if (excluded || (allowed && !allowed.has(name))) {
      // Omitting a directional key lets variables with that key through
      // TypeScript's structural checks and leaves open objects unchecked.
      if (excluded || keys.catchall) {
        fields.push({ name, type: "never", required: false });
      }

      continue;
    }

    const matched = keys.types(name, child);

    const type = matched.length ? intersect(matched) : extra;

    if ((type === "never" || keys.empty) && required.has(name)) {
      return undefined;
    }

    fields.push({
      name,
      type,
      required: required.has(name),
      ...(!matched.length && additional === undefined && { evaluated: false }),
      docs: annotation(child.value),
    });
  }

  return fields;
};

function dictionaryScope(
  child: NodeRef,
  fallback: string,
  rules?: Composition
) {
  // An extracted dictionary is only reusable when it has no local projection.
  const shared =
    rules?.dictionaries?.get(child.id) ?? rules?.children.get(otherProperties);

  return (
    shared ?? (fallback === "unevaluatedProperties" ? "dictionary" : undefined)
  );
}

const sharedObject: TypeExpr = { kind: "object", fields: [] };

// A conditional can introduce a field that is absent from the outer object.
// Include its name in the static type without marking it evaluated. The
// successful branches and their fallback still decide its value at runtime.
function conditionalKeys(
  context: TranslationContext,
  fields: Field[]
): Pick<Extract<TypeExpr, { kind: "object" }>, "conditionalNames"> {
  const { graph, direction } = context;
  const roots = conditionRoots(context);

  if (!roots.length) {
    return {};
  }

  const names = new Set<string>();

  for (const layers of declarationGroups(graph, roots)) {
    const declared = new Set<string>();
    const excluded = new Set<string>();

    for (const { node, schema } of layers) {
      const group = (key: string) => schemaFields(graph.child(node, key));

      if (Object.keys(group("patternProperties")).length) {
        return { conditionalNames: "dynamic" };
      }

      for (const name of Object.keys(group("properties"))) {
        declared.add(name);

        if (hidden(graph.child(node, "properties", name), graph, direction)) {
          excluded.add(name);
        }
      }

      const dependencies = group("dependentRequired");

      const keys = [
        ...strings(schema["required"]),
        ...Object.keys(group("dependentSchemas")),
        ...Object.keys(dependencies),
        ...Object.values(dependencies).flatMap(strings),
      ];

      for (const name of keys) {
        declared.add(name);
      }
    }

    // Exclusion wins within a conjunction. A separate branch can still
    // declare the same name for this direction.
    for (const name of declared.difference(excluded)) {
      names.add(name);
    }
  }

  const own = new Set(fields.map(({ name }) => name));
  const extra = names.difference(own);

  return extra.size ? { conditionalNames: [...extra].toSorted() } : {};
}

function evaluatedObject(
  { graph, node, schema }: TranslationContext,
  fields: Field[]
): ObjectTypeExpr | undefined {
  const evaluated = evaluatedKeys(graph, node);

  const inherited =
    schema["type"] === undefined && schema["allOf"] !== undefined;

  const keys =
    inherited && Array.isArray(evaluated)
      ? { possible: evaluated, patterns: [], direct: true }
      : evaluated;

  const object: ObjectTypeExpr = { kind: "object", fields };

  if (Array.isArray(keys)) {
    return fields.length && hasChoice(schema)
      ? { ...object, projection: { ...object, additional: "never" } }
      : undefined;
  }

  if (keys === "open" || !("possible" in keys) || keys.patterns.length) {
    return undefined;
  }

  if (!keys.possible.length) {
    return {
      ...object,
      projection: {
        kind: "object",
        fields: fields.map((field) => ({ ...field, type: "never" })),
        additional: "never",
        index: "never",
      },
    };
  }

  const own = new Set(fields.map(({ name }) => name));
  const conditionalNames = keys.possible.filter((name) => !own.has(name));

  if (!keys.direct) {
    return { ...object, projection: { ...object, conditionalNames } };
  }

  const optional = conditionalNames.map<Field>((name) => ({
    name,
    type: "unknown",
    required: false,
    evaluated: false,
  }));

  return {
    ...object,
    projection: {
      ...object,
      fields: [...fields, ...optional],
      additional: "never",
    },
  };
}

function objectConstraint(
  context: TranslationContext,
  fields: Field[]
): TypeExpr | undefined {
  const { graph, rules, schema } = context;

  if (
    schema["unevaluatedProperties"] === false &&
    graph.dialect.jsonSchema2020
  ) {
    const bounded = evaluatedObject(context, fields);

    if (bounded) {
      return bounded;
    }
  }

  if (fields.length) {
    return { kind: "object", fields, ...conditionalKeys(context, fields) };
  }

  // A sibling can declare all the fields and still accept non-objects.
  if ((rules?.keys?.directional?.parent?.declared.size ?? 0) > 0) {
    return sharedObject;
  }

  if (rules?.container !== "object" || !rules.declared.size) {
    return undefined;
  }

  if (context.schema["type"] === undefined) {
    return "unknown";
  }

  const { conditionalNames } = conditionalKeys(context, []);

  return conditionalNames === undefined
    ? sharedObject
    : { kind: "object", fields: [], conditionalNames };
}

const sharedNumbers = (rules: Composition | undefined) =>
  rules?.children.get(matchingProperties)?.int64 === true;

function projectObjectKeys(
  object: ObjectTypeExpr,
  context: TranslationContext
) {
  const { graph, node, rules, schema } = context;
  const key = rules?.keys?.exclusive;
  const projection = objectProjection(object);

  if (
    projection.patterns &&
    graph.dialect.jsonSchema2020 &&
    schema["unevaluatedProperties"] === false
  ) {
    const bounded = evaluatedObject(context, projection.fields);

    if (bounded?.projection) {
      return { ...object, projection: bounded.projection };
    }
  }

  if (key?.id !== node.id) {
    return object;
  }

  const fields = projection.fields.map((field): Field => {
    if (field.name !== key.name) {
      return field;
    }

    return key.required
      ? { ...field, required: true }
      : { ...field, type: "never" };
  });

  return { ...object, projection: { ...projection, fields } };
}

// A named property hides the index signature of another intersection member
// on indexed access. Give that dictionary the same key in its type only.
function projectDictionary(
  base: ObjectTypeExpr,
  { fallback, matches, properties }: ReturnType<typeof objectKeys>,
  context: TranslationContext
): ObjectTypeExpr {
  const { graph, node, translate, rules } = context;
  const object = projectObjectKeys(base, context);
  const projection = objectProjection(object);
  const extra = projection.index === "never" ? "never" : projection.additional;

  if (
    !rules?.dictionaryFields ||
    fallback !== "additionalProperties" ||
    extra === undefined ||
    extra === "unknown"
  ) {
    return object;
  }

  const fields = new Map(projection.fields.map((field) => [field.name, field]));
  let changed = false;

  const projectedType = (name: string, field?: Field) => {
    const number = rules.patternNumbers?.get(name);

    if (number) {
      return projectPatternNumber(extra, number, context);
    }

    const scope = rules.children.get(name);

    if (
      !scope ||
      extra === "never" ||
      !rules.children.has(matchingProperties)
    ) {
      return extra;
    }

    const value = graph.child(node, fallback);

    // A required key can be present without a value declaration. A bare
    // format on its pattern then leaves the fallback's representation intact.
    if (
      field &&
      scope.int64 &&
      !scope.roots.some(
        (source) =>
          source.id !== value.id &&
          conjuncts(graph, source).some(
            ({ schema }) =>
              schema["type"] !== undefined ||
              schema["const"] !== undefined ||
              schema["enum"] !== undefined ||
              hasChoice(schema)
          )
      )
    ) {
      return extra;
    }

    return translate(value, "Value", scope);
  };

  const assigned =
    rules.dictionaryAssignments?.get(node.id) ?? rules.dictionaryFields;

  for (const [name, required] of assigned) {
    if (Object.hasOwn(properties, name) || matches(name)) {
      continue;
    }

    const field = fields.get(name);

    if (!field || field.type === extra) {
      fields.set(name, {
        ...field,
        name,
        type: projectedType(name, field),
        required: required || field?.required === true,
        fromIndex: true,
      });
      changed = true;
    } else if (!field.required && required) {
      fields.set(name, { ...field, required });
      changed = true;
    }
  }

  return changed
    ? { ...object, projection: { ...projection, fields: [...fields.values()] } }
    : object;
}

export const objectType = (context: TranslationContext): TypeExpr => {
  const { graph, node, translate, rules } = context;
  const keys = objectKeys(context);
  const { properties, required, allowed, additional, patterns, empty } = keys;

  if (keys.impossible || (allowed && !required.isSubsetOf(allowed))) {
    return "never";
  }

  const fallback = graph.child(node, keys.fallback);

  const extra =
    additional === false
      ? "never"
      : translate(
          fallback,
          "Value",
          dictionaryScope(fallback, keys.fallback, rules)
        );

  const fields = propertyFields(context, keys, extra);

  if (!fields) {
    return "never";
  }

  if (allowed || keys.closed) {
    return projectDictionary(
      fields.length && !empty
        ? { kind: "object", fields, additional: "never" }
        : { fields, kind: "object", index: "never", additional: "never" },
      keys,
      context
    );
  }

  const constrained =
    rules !== undefined ||
    Object.keys(properties).length > 0 ||
    context.schema["unevaluatedProperties"] === false;

  if (!empty && !keys.catchall && constrained) {
    const constraint = objectConstraint(context, fields);

    if (constraint !== undefined) {
      return constraint;
    }
  }

  const object: ObjectTypeExpr = {
    fields,
    kind: "object",
    ...(empty
      ? { index: "never" }
      : keys.signature(fields, extra, keys.fallback)),
    ...(patterns.length && { patterns }),
    ...(sharedNumbers(rules) && {
      sharedNumbers: true as const,
    }),
    ...(additional !== undefined && { additional: extra }),
  };

  return projectDictionary(object, keys, context);
};
