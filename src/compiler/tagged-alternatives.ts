import { fields } from "../dialects/positions.ts";
import { isRecord, isString } from "../input/values.ts";
import type { Graph, NodeRef, Raw } from "../ir.ts";
import type { TranslationContext } from "./containers.ts";
import { sourceName } from "./discriminator.ts";
import { constraintTarget } from "./limits.ts";
import type { TypeExpr } from "./types.ts";
import { intersect, literal, union } from "./types.ts";

function tagLookup(graph: Graph, node: NodeRef, mapping: Raw) {
  const explicit = new Map<string, TypeExpr[]>();

  for (const [tag, ref] of Object.entries(mapping)) {
    if (!isString(ref)) {
      continue;
    }

    const target = graph.resolve(node, ref, "discriminator");
    const values = explicit.get(target.id) ?? [];
    values.push(literal(tag));
    explicit.set(target.id, values);
  }

  return (branch: NodeRef) => {
    const ref = fields(branch)["$ref"];
    const target = isString(ref) ? graph.resolve(branch, ref) : branch;

    const values =
      explicit.get(branch.id) ??
      explicit.get(target.id) ??
      explicit.get(constraintTarget(graph, target).id);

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
