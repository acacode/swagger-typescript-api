import { fields, schemaLayers } from "../dialects/positions.ts";
import { evaluateSchema } from "../dialects/predicate.ts";
import { isRecord, isString, strings } from "../input/values.ts";
import type { Graph, JsonValue, NodeRef, Raw } from "../ir.ts";
import { branchGroups, conjuncts, hidden, isTagValue } from "./composition.ts";
import type { TranslationContext } from "./containers.ts";
import { discriminatorTarget, sourceName } from "./discriminator.ts";
import { finite, predicates } from "./literals.ts";
import type { TypeExpr } from "./types.ts";
import { intersect, literal, union } from "./types.ts";

function tagLookup(graph: Graph, node: NodeRef, mapping: Raw) {
  const explicit = new Map<string, TypeExpr[]>();

  for (const [tag, ref] of Object.entries(mapping)) {
    if (!isString(ref)) {
      continue;
    }

    const target = discriminatorTarget(
      graph,
      graph.resolve(node, ref, "discriminator")
    );

    const values = explicit.get(target.id) ?? [];
    values.push(literal(tag));
    explicit.set(target.id, values);
  }

  return (branch: NodeRef) => {
    const ref = fields(branch)["$ref"];
    const target = isString(ref) ? graph.resolve(branch, ref) : branch;

    const values = explicit.get(discriminatorTarget(graph, branch).id);

    if (values) {
      return union(values);
    }

    if (
      isString(ref) &&
      /^\/components\/schemas\/[^/]+$/u.test(target.location.pointer)
    ) {
      const name = sourceName(target);

      if (!Object.hasOwn(mapping, name)) {
        return literal(name);
      }
    }

    return null;
  };
}

// Opt in only for standalone transports that guarantee a tag. The tag
// belongs to this use of the branch, not to its shared declaration.
export function taggedAlternatives({
  graph,
  node,
  projection,
  schema,
}: TranslationContext) {
  const { discriminator } = schema;

  if (projection?.discriminator !== "tagged" || !isRecord(discriminator)) {
    return null;
  }

  const { propertyName, mapping } = discriminator;

  if (!isString(propertyName)) {
    return null;
  }

  const lookup = tagLookup(graph, node, isRecord(mapping) ? mapping : {});

  return (branch: NodeRef, type: TypeExpr): TypeExpr => {
    const tag = lookup(branch);

    return tag === null
      ? type
      : intersect([
          type,
          {
            kind: "object",
            fields: [{ name: propertyName, required: true, type: tag }],
          },
        ]);
  };
}

function tagDomain(
  graph: Graph,
  roots: NodeRef[],
  name: string,
  allowed: (tag: JsonValue) => boolean
) {
  const layers = [...schemaLayers(graph, roots, "allOf")];

  function values(node: NodeRef) {
    const field = graph.child(node, "properties", name);
    const tags = finite(graph, field)?.map(({ value }) => value);

    return tags?.every(allowed) === true ? tags : undefined;
  }

  for (const { node } of layers) {
    const tags = values(node);

    if (tags) {
      return tags;
    }
  }

  for (const group of branchGroups(graph, layers)) {
    if (Array.isArray(group)) {
      const choices = group.map((arm) =>
        conjuncts(graph, arm)
          .map(({ node }) => values(node))
          .find((tags) => tags !== undefined)
      );

      if (choices.every((tags) => tags !== undefined)) {
        return [...new Set(choices.flat())];
      }
    }
  }

  return null;
}

function tagPredicate(
  { graph, direction, rules }: TranslationContext,
  condition: NodeRef,
  restricted: boolean
) {
  const keywords = ["properties"];

  if (!restricted) {
    keywords.push("required", "$ref");

    // A guard with type or not can send non-objects to the other branch.
    if (rules?.keys?.directional?.object === true) {
      keywords.push("type", "not", "allOf");
    }
  }

  const names = new Set<string>();
  const checks = new Map<string, NodeRef>();

  for (const { node, schema } of schemaLayers(graph, condition, "predicates")) {
    if (
      Object.keys(schema).some((key) => !keywords.includes(key)) ||
      (schema["type"] !== undefined && schema["type"] !== "object")
    ) {
      return null;
    }

    for (const name of strings(schema["required"])) {
      names.add(name);
    }

    const properties = graph.child(node, "properties");

    for (const name of Object.keys(fields(properties))) {
      const field = graph.child(properties, name);

      if (hidden(field, graph, direction)) {
        return null;
      }

      names.add(name);
      checks.set(node.id, field);
    }
  }

  const [name, other] = names;

  if (name === undefined || other !== undefined || !checks.size) {
    return null;
  }

  const predicate = predicates(graph);

  function matches(value?: JsonValue) {
    return evaluateSchema(graph, condition, (schema, node) => {
      if (value === undefined) {
        return strings(schema["required"]).length === 0;
      }

      const check = checks.get(node.id);

      return check ? predicate(check)(value) : true;
    });
  }

  return { name, matches };
}

export function conditionTags(
  context: TranslationContext,
  condition: NodeRef,
  closed?: Raw
): { positive: TypeExpr; negative: TypeExpr } | null {
  const { graph, rules } = context;

  if (!rules?.keys?.directional) {
    return null;
  }

  const scopes = [];

  for (
    let scope: TranslationContext["rules"] = rules;
    scope;
    scope = scope.keys?.directional?.parent
  ) {
    scopes.push(scope);
  }

  // With an independent key bound, an extra branch can reintroduce a
  // forbidden name or an open index. Keep the existing string selectors.
  const restricted =
    !closed && scopes.some((scope) => scope.keys?.restricted === true);

  const test = tagPredicate(context, condition, restricted);

  if (!test || (closed && !Object.hasOwn(closed, test.name))) {
    return null;
  }

  const { name, matches } = test;
  const missing = matches();
  const always = rules.keys.required.has(name);

  const tags = scopes
    .values()
    .filter((scope) => !restricted || scope.keys?.required.has(name) === true)
    .map((scope) =>
      tagDomain(graph, scope.roots, name, restricted ? isString : isTagValue)
    )
    .find((choice) => choice !== null);

  // A single properties check succeeds when its field is absent.
  if (!tags) {
    return closed || missing !== true || always
      ? null
      : {
          positive: "unknown",
          negative: {
            kind: "object",
            fields: [{ name, type: "unknown", required: true }],
          },
        };
  }

  const members = tags.map((value) => ({ value, match: matches(value) }));

  const select = (exclude: boolean): TypeExpr => {
    // The enclosing declaration determines how an integer is represented.
    const type = union(
      members
        .filter(({ match }) => match !== exclude)
        .map(({ value }): TypeExpr =>
          Number.isSafeInteger(value)
            ? { kind: "literal", value, int64: "conditional" }
            : literal(value)
        )
    );

    // Missing tags pass properties alone and fail a matching required check.
    const present = always || missing === exclude;

    return { kind: "object", fields: [{ name, type, required: present }] };
  };

  return { positive: select(false), negative: select(true) };
}
