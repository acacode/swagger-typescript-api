import { fields, schemaLayers } from "../dialects/positions.ts";
import { isRecord, isString } from "../input/values.ts";
import type { Graph, NodeRef, Raw } from "../ir.ts";
import { branchGroups, conjuncts, hidden } from "./composition.ts";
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

function tagDomain(graph: Graph, roots: NodeRef[], name: string) {
  const layers = [...schemaLayers(graph, roots, "allOf")];

  function values(node: NodeRef) {
    const field = graph.child(node, "properties", name);
    const tags = finite(graph, field)?.map(({ value }) => value);

    return tags?.every(isString) === true ? tags : undefined;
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

export function conditionTags(
  { graph, rules, direction }: TranslationContext,
  condition: NodeRef
): { positive: TypeExpr; negative: TypeExpr } | null {
  const guard = condition.value;

  if (
    !rules?.keys?.directional ||
    !isRecord(guard) ||
    Object.keys(guard).length !== 1 ||
    !isRecord(guard["properties"])
  ) {
    return null;
  }

  const [name, other] = Object.keys(guard["properties"]);

  if (name === undefined || other !== undefined) {
    return null;
  }

  const field = graph.child(condition, "properties", name);
  let tags: string[] | null = null;

  for (
    let scope: TranslationContext["rules"] = rules;
    scope;
    scope = scope.keys?.directional?.parent
  ) {
    if (scope.keys?.required.has(name) === true) {
      tags = tagDomain(graph, scope.roots, name);

      if (tags) {
        break;
      }
    }
  }

  if (hidden(field, graph, direction)) {
    return null;
  }

  // A single properties check succeeds when its field is absent.
  if (!tags) {
    return rules.keys.required.has(name)
      ? null
      : {
          positive: "unknown",
          negative: {
            kind: "object",
            fields: [{ name, type: "unknown", required: true }],
          },
        };
  }

  const matches = predicates(graph)(field);

  const select = (exclude: boolean): TypeExpr => {
    const type = union(
      tags.filter((tag) => matches(tag) !== exclude).map(literal)
    );

    return { kind: "object", fields: [{ name, type, required: true }] };
  };

  return { positive: select(false), negative: select(true) };
}
