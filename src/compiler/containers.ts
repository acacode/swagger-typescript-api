import type { SchemaProjection } from "../api/contracts.ts";
import {
  arrayBounds,
  arrayPositions,
  bound,
  declarationGroups,
  fallbackKeyword,
  fields as schemaFields,
} from "../dialects/positions.ts";
import { isBoolean, isRecord, isString, strings } from "../input/values.ts";
import type { Direction, Graph, NodeRef, Raw } from "../ir.ts";
import type { Composition, HiddenArm } from "./composition.ts";
import {
  branchPaths,
  branchScope,
  conditionRoots,
  conjuncts,
  hidden,
  matchingProperties,
  matchingScope,
  otherProperties,
  propertyPatterns,
  remainingItems,
  sharedScope,
  singleReference,
} from "./composition.ts";
import { finite } from "./literals.ts";
import { modelName, sortedEntries } from "./names.ts";
import { checkPatternBounds } from "./numbers.ts";
import { conditionTags } from "./tagged-alternatives.ts";
import type { ArrayTypeExpr, TypeExpr, Field } from "./types.ts";
import {
  annotation,
  intersect,
  tupleLength,
  union,
  typeKeys,
} from "./types.ts";

export interface TranslationContext {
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

export function untypedArrayBounds(schema: Raw): TypeExpr {
  const { min, max } = arrayBounds(schema);

  return min === 0 && max === Infinity
    ? "unknown"
    : {
        kind: "checked",
        type: "unknown",
        constraint: { kind: "array", min, ...(max !== Infinity && { max }) },
      };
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
  warn: TranslationContext["warn"]
): TypeExpr => {
  if (extra === "unknown" || fields.length === 0) {
    return extra;
  }

  const indexKey = typeKeys("index");
  const types = new Map<number, TypeExpr>([[indexKey(extra), extra]]);

  for (const field of fields) {
    if (field.type !== "never") {
      types.set(indexKey(field.type), field.type);
    }
  }

  if (types.size > 1) {
    warn(
      "The dictionary index also allows declared property types because TypeScript index signatures cover every key."
    );
  }

  return union([...types.values()]);
};

function compilePatterns({
  graph,
  node,
  rules,
  translate,
  warn,
  direction,
}: TranslationContext) {
  const expressions = propertyPatterns(graph, node).flatMap(
    ({ key, pattern, child }, index) => {
      if (pattern === null) {
        warn(
          `The patternProperties key ${JSON.stringify(key)} is not a valid Unicode regular expression. Runtime validation skips it.`
        );

        return [];
      }

      const suffix = `Pattern${index}`;

      return [
        {
          pattern,
          child,
          type: translate(child, suffix, "dictionary"),
          suffix,
        },
      ];
    }
  );

  if (expressions.length > 1) {
    checkPatternBounds(graph, expressions);
  }

  const patterns = expressions.map(({ pattern, type }) => ({
    source: pattern.source,
    type,
  }));

  const matches = (name: string) =>
    expressions.some(({ pattern }) => pattern.test(name));

  const types = (name: string) => {
    const matched = expressions.filter(({ pattern }) => pattern.test(name));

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

  const index = (extra: TypeExpr, fallback: string) => {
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

    const indexKey = typeKeys("index");

    return union([
      ...new Map(values.map((value) => [indexKey(value), value])).values(),
    ]);
  };

  return { patterns, matches, types, index };
}

export function remainingProperties(
  base: TypeExpr,
  context: TranslationContext,
  branches?: ReadonlyMap<string, string>
): TypeExpr {
  const { schema, graph, node } = context;

  const type: TypeExpr =
    context.rules?.sharedInt64Root === node.id
      ? {
          kind: "checked",
          type: base,
          constraint: { kind: "shareRequiredInt64" },
        }
      : base;

  if (
    schema["unevaluatedProperties"] === undefined ||
    schema["additionalProperties"] !== undefined ||
    fallbackKeyword(schema) === "unevaluatedProperties"
  ) {
    return type;
  }

  const child = graph.child(node, "unevaluatedProperties");
  const id = branches?.get(child.id);

  return {
    kind: "checked",
    type,
    constraint: {
      kind: "unevaluatedProperties",
      schema: context.translate(child, "Remaining"),
      ...(id !== undefined && { id }),
    },
  };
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

export function untypedNumber(
  rules: Composition | undefined,
  checked: (type: "number" | "int64") => TypeExpr = (type) => type
): TypeExpr {
  if (rules?.int64 === true) {
    return checked("int64");
  }

  if (rules?.integerChoice?.canEmitBigInt === true) {
    const allowed = union([checked("number"), checked("int64")]);

    return matchOnly(allowed, allowed);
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
      })),
    },
  };
}

const absent = (names: string[]): TypeExpr => ({
  kind: "object",
  fields: names.map((name) => ({ name, required: false, type: "never" })),
});

// Non-objects satisfy both properties and required. Only the positive arm
// admits them, even if the object cases are fully partitioned by a tag.
export function guardProjection(
  context: TranslationContext,
  predicate: NodeRef
) {
  const { rules } = context;
  const guard = predicate.value;
  const directional = rules?.keys?.directional;

  if (!directional || !isRecord(guard) || Object.keys(guard).length !== 1) {
    return null;
  }

  const names = strings(guard["required"]);
  const present = requireBranchFields(names, rules);
  const presence = names.length === 1;

  const tags = presence
    ? { positive: present.object, negative: absent(names) }
    : conditionTags(context, predicate);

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
  name: string,
  dependency: TypeExpr
): TypeExpr | undefined {
  const directional = rules?.keys?.directional;

  if (directional?.active.has(name) === true) {
    return dependency;
  }

  if (directional?.project !== true) {
    return undefined;
  }

  const present = requireBranchFields([name], rules);

  const object = union([
    absent([name]),
    intersect([present.object, dependency]),
  ]);

  return directional.object ? object : { ...present, object };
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
    parts.push({
      kind: "checked",
      type: "unknown",
      constraint: {
        kind: "contains",
        schema: translate(graph.child(node, "contains"), "Contains"),
        min: bound(schema["minContains"], 1),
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
    for (const [name] of sortedEntries(dependencies)) {
      const child = graph.child(node, "dependentSchemas", name);

      const dependency = translate(
        child,
        modelName(name),
        branchScope(context, child, "dependentSchemas")
      );

      const projection = dependencyProjection(context.rules, name, dependency);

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

const objectKeys = (context: TranslationContext) => {
  const { graph, node, schema, rules } = context;
  const { max, impossible } = propertyBounds(context);
  const properties = isRecord(schema["properties"]) ? schema["properties"] : {};
  const { patterns, matches, types, index } = compilePatterns(context);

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
    for (const name of rules.declared) {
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
    index,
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
  const { graph, node, direction, translate, rules } = context;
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

    const matched = keys.types(name);

    if (child.value !== undefined) {
      matched.unshift(
        translate(child, modelName(name), rules?.children.get(name))
      );
    }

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

function dictionaryScope(fallback: string, rules?: Composition) {
  // An extracted dictionary is only reusable when it has no local projection.
  const shared = rules?.children.get(otherProperties);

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

// A sibling can declare all the fields and still accept non-objects.
function objectConstraint(context: TranslationContext): TypeExpr | undefined {
  const { rules } = context;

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

export const objectType = (context: TranslationContext): TypeExpr => {
  const { graph, node, translate, warn, rules } = context;
  const keys = objectKeys(context);
  const { properties, required, allowed, additional, patterns, empty } = keys;

  if (keys.impossible || (allowed && !required.isSubsetOf(allowed))) {
    return "never";
  }

  const extra =
    additional === false
      ? "never"
      : translate(
          graph.child(node, keys.fallback),
          "Value",
          dictionaryScope(keys.fallback, rules)
        );

  const fields = propertyFields(context, keys, extra);

  if (!fields) {
    return "never";
  }

  if (allowed || keys.closed) {
    return fields.length && !empty
      ? { kind: "object", fields, additional: "never" }
      : { fields, kind: "object", index: "never", additional: "never" };
  }

  if (!empty && !keys.catchall && (rules || Object.keys(properties).length)) {
    if (fields.length) {
      return { kind: "object", fields, ...conditionalKeys(context, fields) };
    }

    const constraint = objectConstraint(context);

    if (constraint !== undefined) {
      return constraint;
    }
  }

  return {
    fields,
    kind: "object",
    index: empty
      ? "never"
      : objectIndex(fields, keys.index(extra, keys.fallback), warn),
    ...(patterns.length && { patterns }),
    ...(additional !== undefined && { additional: extra }),
  };
};
