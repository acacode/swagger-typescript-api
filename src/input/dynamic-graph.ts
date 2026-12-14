import { fields } from "../dialects/positions.ts";
import type { Graph, NodeRef, Raw } from "../ir.ts";
import { isString, list } from "./values.ts";

type Anchors = ReadonlyMap<string, NodeRef>;

interface Scope {
  node: NodeRef;
  anchors: Anchors;
}

function extend(inherited: Anchors, local: Anchors | undefined) {
  if (!local || !local.size) {
    return inherited;
  }

  const active = new Map(inherited);

  for (const [name, target] of local) {
    if (!active.has(name) && fields(target)["$dynamicAnchor"] === name) {
      active.set(name, target);
    }
  }

  return active;
}

// Keep physical resolution and locations intact. Only the outermost binding
// for each dynamic anchor can affect a schema reached through another resource.
export function dynamicGraph(
  graph: Graph,
  anchorsOf: (node: NodeRef) => Anchors | undefined
): Graph {
  const scopes = new Map<string, Scope>();
  const owners = new WeakMap<Raw, NodeRef>();
  const empty = new Map<string, NodeRef>();

  function bind(node: NodeRef, inherited: Anchors) {
    const local = anchorsOf(node);
    const anchors = extend(inherited, local);
    const schema = fields(node);
    const ref = schema["$dynamicRef"];
    let { value, id } = node;

    if (local && isString(ref)) {
      // A sibling $ref and the dynamic reference both apply at this location.
      const branch = { $ref: ref };
      owners.set(branch, node);
      value = { ...schema, allOf: [...list(schema["allOf"]), branch] };
    }

    // Keep the physical model's identifier when its own anchors are active.
    if ([...anchors].some(([name, target]) => local?.get(name) !== target)) {
      const ids = [...anchors.values()].map((target) => target.id).toSorted();

      id += `\0scope:${JSON.stringify(ids)}`;
    }

    if (anchors.size) {
      scopes.set(id, { node, anchors });
    }

    return { ...node, value, id };
  }

  return {
    ...graph,
    child(parent, ...path) {
      const scope = scopes.get(parent.id);
      const source = scope ? { ...parent, id: scope.node.id } : parent;

      return bind(graph.child(source, ...path), scope?.anchors ?? empty);
    },
    resolve(node, ref, section) {
      const scope = scopes.get(node.id);
      const owner = owners.get(fields(node));
      const target = graph.resolve(owner ?? scope?.node ?? node, ref, section);
      const anchors = scope?.anchors ?? empty;
      const name = fields(target)["$dynamicAnchor"];

      if (
        owner &&
        isString(name) &&
        ref.includes("#") &&
        decodeURIComponent(ref.slice(ref.indexOf("#") + 1)) === name
      ) {
        return bind(anchors.get(name) ?? target, anchors);
      }

      return bind(target, anchors);
    },
  };
}
