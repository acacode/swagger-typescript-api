import { schemaLayers } from "../dialects/positions.ts";
import { evaluateSchema, kindAnalysis } from "../dialects/predicate.ts";
import type { Predicate } from "../dialects/predicate.ts";
import { isNumber, isRecord, isString, strings } from "../input/values.ts";
import type { Graph, JsonValue, NodeRef, Raw } from "../ir.ts";
import {
  annotationKeys,
  closedObjectOverlap,
  conjuncts,
  hidden,
} from "./composition.ts";
import type { TranslationContext } from "./containers.ts";
import { untypedNumber } from "./containers.ts";
import { constraintTarget } from "./limits.ts";
import { typeProductLimit } from "./type-products.ts";
import type { Field, TypeExpr } from "./types.ts";
import { literal, union } from "./types.ts";

// A local assertion shared by all alternatives must hold for any winner.
// Leave references and allOf to the graph, which knows their binding.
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

type Failure = (
  evaluate: Evaluate,
  local: Predicate<Raw>,
  branch: NodeRef
) => TypeExpr | undefined;

function objectDomain(fields: Field[]): TypeExpr {
  return { kind: "object", fields, conditionalNames: "dynamic" };
}

// Prove each key independently. Building a union for every way a rival
// could fail would multiply the alternatives of unrelated allOf siblings.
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

  // Check omissions together. A conditional can require x only if n is
  // missing, even when neither key alone is mandatory for the winner.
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

function arrayFailure(
  evaluate: Evaluate,
  local: Predicate<Raw>
): TypeExpr | undefined {
  const empty = evaluate((schema) => {
    if (schema["enum"] !== undefined || schema["const"] !== undefined) {
      return null;
    }

    const contains =
      schema["contains"] !== undefined && schema["minContains"] !== 0;

    return (
      !contains &&
      (schema["minItems"] ?? 0) === 0 &&
      local({ type: schema["type"] ?? "array" })
    );
  });

  return empty === true
    ? { kind: "array", prefix: [], item: "unknown", min: 1 }
    : undefined;
}

// Directional fields can turn the same required assertion into a
// prohibition in one alternative while another still requires the key.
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

  // A projected condition on an untyped sibling already selects its keys.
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

    // A guard on one arm need not constrain its siblings. Intersecting a
    // sibling with every JSON kind obscures its own item types.
    const unrestricted =
      domain.length === kinds.length &&
      domain.every((value, position) => value === kinds[position]?.[1]);

    return unrestricted ? "unknown" : union(domain);
  });
}

function overlapDomains(context: TranslationContext, branches: NodeRef[]) {
  const { graph, rules } = context;

  const layers = [
    ...schemaLayers(graph, branches, "predicates", constraintTarget),
  ];

  const wide = layers.some(({ schema }) => schema["format"] === "int64");

  const finite =
    context.schema["unevaluatedProperties"] === false &&
    annotationKeys(graph, context.node)?.patterns.length === 0;

  const names = objectKeys(context, layers, finite);
  const evaluate = sharedAssertions(graph, branches, names === undefined);

  const failures = new Map<string, Failure>([["array", arrayFailure]]);

  if (names) {
    // Only the winning branch and its siblings can evaluate a required key.
    const { oneOf, ...value } = context.schema;
    const common = { ...context.node, value };

    failures.set("object", (test, local, branch) => {
      const keys = finite ? annotationKeys(graph, [common, branch]) : null;
      const allowed = keys ? new Set(keys.possible) : undefined;

      return objectFailure(
        names,
        test,
        local,
        (predicate) => evaluateSchema(graph, branch, predicate),
        allowed
      );
    });
  }

  const kinds: [string, TypeExpr][] = [
    ["null", literal(null)],
    ["boolean", "boolean"],
    ["string", "string"],
    ["number", wide ? union(["number", "int64"]) : untypedNumber(rules)],
    ["array", { kind: "array", prefix: [], item: "unknown", min: 0 }],
    ["object", objectDomain([])],
  ];

  let overlap = false;
  const domains = branches.map(() => Array.of<TypeExpr>());

  for (const [kind, type] of kinds) {
    const analysis = kindAnalysis(graph, kind);

    const { local } = analysis;

    const check =
      kind === "object" && !names ? analysis.evaluate : evaluate(local);

    const results = branches.map(check);
    const certain = results.filter((value) => value === true).length;

    if (certain > 1) {
      overlap = true;
      continue;
    }

    const possible = branches.filter((_, index) => results[index] === null);
    const failure = failures.get(kind);

    for (const [index, domain] of domains.entries()) {
      const result = results[index];
      const winner = branches[index];

      if (!winner || result === false || (certain && result !== true)) {
        continue;
      }

      const others = possible.length - Number(result === null);

      const rival =
        others === 1 ? possible.find((branch) => branch !== winner) : undefined;

      const guard =
        rival && failure?.((test) => evaluate(test)(rival), local, winner);

      overlap ||= guard !== undefined;
      domain.push(guard ?? type);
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

  return dialect.jsonSchema2020 ? overlapDomains(context, branches) : undefined;
}
