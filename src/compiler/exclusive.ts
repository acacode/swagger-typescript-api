import {
  arrayBounds,
  fallbackKeyword,
  schemaLayers,
} from "../dialects/positions.ts";
import { evaluateSchema, kindAnalysis } from "../dialects/predicate.ts";
import type { Predicate } from "../dialects/predicate.ts";
import {
  isNumber,
  isRecord,
  isString,
  list,
  strings,
} from "../input/values.ts";
import type { Graph, JsonValue, NodeRef, Raw } from "../ir.ts";
import {
  annotationKeys,
  closedObjectOverlap,
  conjuncts,
  hidden,
  parameterObjects,
} from "./composition.ts";
import type { TranslationContext } from "./containers.ts";
import { annotationValue, untypedNumber } from "./containers.ts";
import { constraintTarget } from "./limits.ts";
import { objectMethods } from "./property-choices.ts";
import { binaryFormat } from "./scalars.ts";
import { typeProductLimit } from "./type-products.ts";
import type { Field, ObjectTypeExpr, TypeExpr } from "./types.ts";
import {
  arrayLengthChoices,
  intersect,
  literal,
  tupleLimit,
  union,
} from "./types.ts";

function assertionKey(
  graph: Graph,
  node: NodeRef,
  schema: Raw
): string | undefined {
  const { $ref, allOf, title, description, properties, ...local } = schema;

  if (
    local["unevaluatedProperties"] !== undefined ||
    local["unevaluatedItems"] !== undefined
  ) {
    return undefined;
  }

  const fields = Object.entries(isRecord(properties) ? properties : {}).map(
    ([name, field]) => {
      if (
        isRecord(field) &&
        isString(field["$ref"]) &&
        Object.keys(field).length === 1
      ) {
        const child = graph.child(node, "properties", name);

        return [name, "$ref", constraintTarget(graph, child).id];
      }

      return [name, field];
    }
  );

  let comparable = true;

  const key = JSON.stringify([local, fields], (name, value: JsonValue) => {
    const rounded =
      isNumber(value) &&
      Number.isInteger(value) &&
      !Number.isSafeInteger(value);

    if (
      rounded ||
      ["$ref", "$dynamicRef", "readOnly", "writeOnly"].includes(name)
    ) {
      comparable = false;
    }

    return value;
  });

  return comparable ? key : undefined;
}

function sharedAssertions(
  graph: Graph,
  branches: NodeRef[],
  directional: boolean
) {
  let common: Set<string> | undefined;
  let shared: Set<string> | undefined;
  const keys = new Map<string, string>();

  for (const branch of branches) {
    const ids = new Set<string>();
    const local = new Set<string>();

    for (const { node, schema } of conjuncts(graph, branch)) {
      ids.add(node.id);

      if (directional) {
        continue;
      }

      const key = keys.get(node.id) ?? assertionKey(graph, node, schema);

      if (key !== undefined) {
        keys.set(node.id, key);
        local.add(key);
      }
    }

    common = common?.intersection(ids) ?? ids;
    shared = shared?.intersection(local) ?? local;
  }

  const known = new Map<string, boolean | null>(
    common?.values().map((id) => [id, true])
  );

  return (local: Predicate<Raw>) => {
    const results = new Map(known);

    return (branch: NodeRef) =>
      evaluateSchema(
        graph,
        branch,
        (schema, node) => {
          const key = keys.get(node.id);

          return (
            (key !== undefined && shared?.has(key) === true) || local(schema)
          );
        },
        results
      );
  };
}

type Evaluate = (local: Predicate<Raw>) => boolean | null;

function objectDomain(fields: Field[]): ObjectTypeExpr {
  return { kind: "object", fields, conditionalNames: "dynamic" };
}

function objectFailure(
  names: Set<string>,
  evaluate: Evaluate,
  local: Predicate<Raw>,
  winner: Evaluate,
  allowed?: Set<string>
): TypeExpr | undefined {
  const fields: Field[] = [];

  for (const name of names) {
    const absent = evaluate((schema) => {
      if (strings(schema["required"]).includes(name)) {
        return false;
      }

      const { properties, ...rest } = schema;

      return isRecord(properties) &&
        Object.keys(properties).every((key) => key === name)
        ? local(rest)
        : local(schema);
    });

    const present = evaluate(({ required, ...rest }) =>
      strings(required).every((key) => key === name) ? local(rest) : null
    );

    if (absent === true && (present === true || allowed?.has(name) === false)) {
      return "never";
    }

    if (absent === true || present === true) {
      fields.push({
        name,
        required: absent === true,
        type: present === true ? "never" : "unknown",
      });
    }
  }

  const missing = new Set(
    fields.flatMap((field) => (field.required ? [] : [field.name]))
  );

  if (
    missing.size &&
    winner((schema) =>
      strings(schema["required"]).some((key) => missing.has(key))
        ? false
        : local(schema)
    ) === false
  ) {
    return "never";
  }

  if (!allowed || !fields.length) {
    return fields.length ? objectDomain(fields) : undefined;
  }

  return allowed.isSubsetOf(missing)
    ? {
        kind: "object",
        fields,
        index: "never",
        additional: "never",
        guard: "empty",
      }
    : { kind: "object", fields };
}

const emptyArray = (entry: JsonValue) => Array.isArray(entry) && !entry.length;

function acceptsEmpty(schema: Raw, local: Predicate<Raw>) {
  const { contains, minContains, type, const: value, enum: options } = schema;

  if (contains !== undefined && minContains !== 0) {
    return false;
  }

  if (value !== undefined && !emptyArray(value)) {
    return false;
  }

  return (
    (!Array.isArray(options) || options.some(emptyArray)) &&
    local({ type: type ?? "array" })
  );
}

function atLength(
  local: Predicate<Raw>,
  lower: number,
  upper: number
): Predicate<Raw> {
  return (schema) => {
    const { min, max } = arrayBounds(schema);

    if (max < lower || min > upper) {
      return false;
    }

    if (!lower) {
      return acceptsEmpty(schema, local);
    }

    const { minItems, maxItems, items, ...rest } = schema;

    if (min > lower || max < upper) {
      return null;
    }

    if (
      items !== undefined &&
      items !== true &&
      !(isRecord(items) && Object.keys(items).length === 0)
    ) {
      return null;
    }

    return local(rest);
  };
}

function arrayPartitions(layers: { schema: Raw }[], branches: number) {
  const starts = new Set([0, 1, Infinity]);

  for (const { schema } of layers) {
    const { min, max } = arrayBounds(schema);

    if (min <= tupleLimit) {
      starts.add(min);
    }

    if (max < tupleLimit) {
      starts.add(max + 1);
    }

    if (starts.size * layers.length > typeProductLimit) {
      return new Set([0, 1, Infinity]);
    }
  }

  let width = 0;

  for (const start of starts) {
    if (start !== Infinity) {
      width += start;
    }
  }

  return width * branches > typeProductLimit
    ? new Set([0, 1, Infinity])
    : starts;
}

function arrayFailures(
  possible: NodeRef[],
  evaluate: ReturnType<typeof sharedAssertions>,
  local: Predicate<Raw>,
  layers: { schema: Raw }[],
  preserveObjectUnion: boolean
) {
  const starts = arrayPartitions(layers, possible.length);
  const points = [...starts].toSorted((a, b) => a - b);
  const covered = new Map<number, Set<NodeRef>>();

  for (const [i, lower] of points.entries()) {
    const upper = points[i + 1];

    if (
      upper === undefined ||
      (lower && preserveObjectUnion && covered.get(0)?.size === 0)
    ) {
      break;
    }

    const matches = evaluate(atLength(local, lower, upper - 1));
    covered.set(
      lower,
      new Set(possible.filter((branch) => matches(branch) === true))
    );
  }

  return (winner: NodeRef): TypeExpr | undefined => {
    const choices = arrayLengthChoices(starts, (length) => {
      const matches = covered.get(length);

      return (
        matches !== undefined && matches.size > Number(matches.has(winner))
      );
    });

    if (!choices || choices.includes("unknown")) {
      return undefined;
    }

    return intersect([
      { kind: "array", item: "unknown", min: 0, prefix: [] },
      union(choices),
    ]);
  };
}

function objectKeys(
  { graph, rules, direction }: TranslationContext,
  layers: { node: NodeRef; schema: Raw }[],
  finite: boolean
): Set<string> | undefined {
  const keys = rules?.keys;

  if (
    (keys?.hidden.size ?? 0) > 0 ||
    (keys?.directional?.alternatives.size ?? 0) > 0
  ) {
    return undefined;
  }

  const names = new Set<string>();
  let size = layers.length;

  for (const { node, schema } of layers) {
    const { properties } = schema;
    const declared = isRecord(properties) ? Object.keys(properties) : [];

    if (
      declared.some((name) =>
        hidden(graph.child(node, "properties", name), graph, direction)
      )
    ) {
      return undefined;
    }

    const required = strings(schema["required"]);
    size += declared.length + required.length;

    for (const name of [...declared, ...required]) {
      if (!Object.hasOwn(Object.prototype, name)) {
        names.add(name);
      }
    }
  }

  if (
    (!finite && keys?.directional?.object === false) ||
    names.size * size > typeProductLimit
  ) {
    names.clear();
  }

  return names;
}

function winnerDomains(
  { rules, node }: TranslationContext,
  domains: TypeExpr[][],
  kinds: [string, TypeExpr][]
) {
  const winner = rules?.oneOfWinner;

  return domains.map((domain, index) => {
    if (winner?.id === node.id && winner.index !== index) {
      return "never";
    }

    const unrestricted =
      domain.length === kinds.length &&
      domain.every((value, position) => value === kinds[position]?.[1]);

    return unrestricted ? "unknown" : union(domain);
  });
}

function closedBranches(
  { graph, rules, schema }: TranslationContext,
  finite: boolean
) {
  const keys = parameterObjects(graph);

  const restricted =
    finite ||
    rules?.keys?.restricted === true ||
    schema["additionalProperties"] === false;

  return (branch: NodeRef) => restricted || keys(branch) !== "open";
}

const prototypeKey = (name: string) => name in Object.prototype;

// References and allOf apply to every matching object. A choice does too
// when only one of its alternatives can match an object.
function objectGuardLayers(
  { graph, node: current, rules }: TranslationContext,
  evaluate: Predicate<NodeRef>
) {
  const roots = [current, ...(rules?.roots ?? [])];
  const ids = new Set<string>();
  const pending = [...roots];

  for (const root of pending) {
    const layers = schemaLayers(
      graph,
      root,
      "allOf",
      constraintTarget,
      (layer) => !ids.has(layer.id)
    );

    for (const { node, schema } of layers) {
      ids.add(node.id);

      for (const key of ["oneOf", "anyOf"]) {
        const [first, second] = list(schema[key])
          .map((_, index) => graph.child(node, key, index))
          .filter((branch) => evaluate(branch) !== false);

        const competingObjects = key === "oneOf" && second !== undefined;

        if (competingObjects) {
          return null;
        }

        if (first && !second) {
          pending.push(first);
        }
      }
    }
  }

  return schemaLayers(
    graph,
    roots,
    "alternatives",
    constraintTarget,
    evaluate
  ).map(({ node: layer, schema }) => ({ schema, shared: ids.has(layer.id) }));
}

function constrainedMethods(
  { properties, minProperties, additionalProperties }: Raw,
  shared: boolean
) {
  // An own method supplies one property. More can depend on other keys.
  if (isNumber(minProperties) && minProperties > 1) {
    return true;
  }

  const names = isRecord(properties) ? Object.keys(properties) : [];

  // Only the matching alternative can say whether an undeclared key
  // is allowed and which value type applies to it.
  const restricted =
    additionalProperties === false ||
    (isRecord(additionalProperties) &&
      Object.keys(additionalProperties).length > 0);

  if (!shared && names.length && restricted) {
    return true;
  }

  return names.some(prototypeKey);
}

// A fresh literal in the object guard checks inherited methods before
// its string index. An own method key needs the winning dictionary's type.
function objectFallback(
  context: TranslationContext
): ObjectTypeExpr | undefined {
  const { evaluate, local } = kindAnalysis(context.graph, "object");

  if (evaluate(context.node) === false) {
    return objectDomain([]);
  }

  const layers = objectGuardLayers(context, evaluate);

  if (!layers) {
    return undefined;
  }

  const methods = new Set<string>();
  let additional: TypeExpr = "unknown";

  for (const { schema, shared } of layers) {
    const {
      properties,
      required,
      minProperties,
      additionalProperties: extra,
      ...rest
    } = schema;

    if (shared && schema[fallbackKeyword(schema)] === false) {
      return objectDomain([]);
    }

    if (
      local(rest) !== true ||
      constrainedMethods(schema, shared) ||
      rest["not"] !== undefined ||
      rest["if"] !== undefined
    ) {
      return undefined;
    }

    for (const name of strings(required).filter(prototypeKey)) {
      methods.add(name);
    }

    if (shared && isRecord(extra) && Object.keys(extra).length) {
      const value = annotationValue(extra);

      if (value === undefined || additional !== "unknown") {
        return undefined;
      }

      additional = value;
    }
  }

  // Once a sibling requires one method, the widened index can admit
  // unrelated values for the others. Leave presence to that sibling.
  const names =
    methods.size && additional !== "unknown"
      ? methods.union(objectMethods)
      : methods;

  const fields = [...names].map((name) => ({
    name,
    type: additional,
    required: false,
  }));

  return { ...objectDomain(fields), additional };
}

const legacyFile = ({ type, format }: Raw) =>
  type === "file" || (type === "string" && binaryFormat(format));

function overlapDomains(context: TranslationContext, branches: NodeRef[]) {
  const { graph, rules } = context;

  const layers = [
    ...schemaLayers(graph, branches, "predicates", constraintTarget),
  ];

  const wide = layers.some(({ schema }) => schema["format"] === "int64");

  const binary =
    !graph.dialect.jsonSchema2020 &&
    layers.some(({ schema }) => legacyFile(schema));

  const finite =
    context.schema["unevaluatedProperties"] === false &&
    annotationKeys(graph, context.node)?.patterns.length === 0;

  const object = objectFallback(context);
  const names = objectKeys(context, layers, finite);
  const closedObject = closedBranches(context, finite);
  const evaluate = sharedAssertions(graph, branches, names === undefined);

  function assertionsFor(kind: string) {
    const analysis = kindAnalysis(graph, kind);

    if (binary && (kind === "string" || kind === "binary")) {
      const local = (schema: Raw) => {
        if (kind === "binary") {
          return schema["type"] === undefined || legacyFile(schema)
            ? null
            : false;
        }

        return !legacyFile(schema) && analysis.local(schema);
      };

      const results = new Map<string, boolean | null>();

      for (const { node, schema } of layers) {
        if (Array.isArray(schema["enum"])) {
          results.set(node.id, kind === "string" && analysis.evaluate(node));
        }
      }

      return {
        local,
        evaluate: (branch: NodeRef) =>
          evaluateSchema(graph, branch, local, results),
      };
    }

    if (!graph.dialect.jsonSchema2020 || (kind === "object" && !names)) {
      return analysis;
    }

    return { local: analysis.local, evaluate: evaluate(analysis.local) };
  }

  function failure(
    kind: string,
    possible: NodeRef[],
    local: Predicate<Raw>,
    certain: number
  ): ((branch: NodeRef) => TypeExpr | undefined) | undefined {
    if (kind === "array" && possible.length) {
      return arrayFailures(
        possible,
        evaluate,
        local,
        layers,
        object === undefined && !overlap && !finite
      );
    }

    if (kind !== "object" || !names || possible.length !== (certain ? 1 : 2)) {
      return undefined;
    }

    // Only the winning branch and its siblings can evaluate a required key.
    const { oneOf, ...value } = context.schema;
    const common = { ...context.node, value };

    return (branch: NodeRef): TypeExpr | undefined => {
      const rival = possible.find((other) => other !== branch);

      if (!rival) {
        return undefined;
      }

      const keys = finite ? annotationKeys(graph, [common, branch]) : null;
      const allowed = keys ? new Set(keys.possible) : undefined;

      return objectFailure(
        names,
        (test) => evaluate(test)(rival),
        local,
        (predicate) => evaluateSchema(graph, branch, predicate),
        allowed
      );
    };
  }

  const kinds: [string, TypeExpr][] = [
    ["null", literal(null)],
    ["boolean", "boolean"],
    ["string", "string"],
    ["number", wide ? union(["number", "int64"]) : untypedNumber(rules)],
    ["array", { kind: "array", prefix: [], item: "unknown", min: 0 }],
    ["object", object ?? objectDomain([])],
  ];

  if (binary) {
    kinds.push(["binary", "Blob"]);
  }

  let overlap = false;
  const domains = branches.map(() => Array.of<TypeExpr>());

  for (const [kind, type] of kinds) {
    const { local, evaluate: check } = assertionsFor(kind);
    const results = branches.map(check);
    const certain = results.filter((value) => value === true).length;

    if (certain > 1) {
      overlap = true;
      continue;
    }

    const possible = branches.filter((_, index) => results[index] === null);
    const restrict = failure(kind, possible, local, certain);

    for (const [index, domain] of domains.entries()) {
      const result = results[index];
      const winner = branches[index];

      if (!winner || result === false || (certain && result !== true)) {
        continue;
      }

      const guard = restrict?.(winner);
      overlap ||= guard !== undefined;

      const fallback: TypeExpr =
        kind === "object" && closedObject(winner)
          ? { kind: "object", fields: [], guard: "open" }
          : type;

      domain.push(guard ?? fallback);
    }
  }

  return overlap ? winnerDomains(context, domains, kinds) : undefined;
}

export function exclusiveDomains(
  context: TranslationContext,
  scopes: { branch: NodeRef }[]
): TypeExpr[] | undefined {
  const { dialect } = context.graph;

  if (dialect.swagger || scopes.length ** 2 > typeProductLimit) {
    return undefined;
  }

  const branches = scopes.map(({ branch }) => branch);

  if (closedObjectOverlap(context, branches)) {
    return branches.map(() => "never");
  }

  if (!dialect.jsonSchema2020) {
    const { graph, node, schema } = context;
    const arrays = kindAnalysis(graph, "array");
    const matches = branches.map(arrays.evaluate);

    if (
      arrays.local(schema) === false ||
      !matches.includes(null) ||
      matches.filter((value) => value !== false).length < 2
    ) {
      return undefined;
    }

    // Intersecting an open object with a broad domain can change the
    // keys accepted by the original union.
    if (
      kindAnalysis(graph, "object").evaluate(node) === null &&
      parameterObjects(graph)(node) === "open"
    ) {
      return undefined;
    }
  }

  return overlapDomains(context, branches);
}
