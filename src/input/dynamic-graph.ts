import { fields } from "../dialects/positions.ts";
import { GenerationError } from "../ir.ts";
import type { Graph, NodeRef, Raw } from "../ir.ts";
import { inheritIntegerDigits, isString, list } from "./values.ts";

type Anchors = ReadonlyMap<string, NodeRef>;

interface Scope {
  node: NodeRef;
  anchors: Anchors;
}

interface Binding {
  anchors: Anchors;
  suffix: string;
}

function intern(index: Map<string, number>, key: string) {
  const id = index.get(key) ?? index.size;
  index.set(key, id);

  return id;
}

function scopeBindings(names: ReadonlySet<string>) {
  const cache = new WeakMap<Anchors, WeakMap<Anchors, Binding>>();
  const targets = new Map<string, number>();
  const identities = new Map<string, number>();
  let work = 0;

  function suffix(anchors: Anchors) {
    const ids = Array.from(anchors.values(), (target) =>
      intern(targets, target.id)
    ).toSorted((a, b) => a - b);

    return `~scope:${intern(identities, ids.join(","))}`;
  }

  return (inherited: Anchors, local: Anchors, node: NodeRef) => {
    const resources = cache.get(inherited) ?? new WeakMap<Anchors, Binding>();
    const known = resources.get(local);

    if (known) {
      return known;
    }

    work += inherited.size + local.size;

    if (work > 1_000_000) {
      throw new GenerationError(
        "SCHEMA_EXPANSION",
        "Dynamic scope analysis exceeds 1000000 anchor visits.",
        node.location
      );
    }

    let active: Map<string, NodeRef> | undefined;

    for (const [name, target] of local) {
      if (
        names.has(name) &&
        !inherited.has(name) &&
        fields(target)["$dynamicAnchor"] === name
      ) {
        active ??= new Map(inherited);
        active.set(name, target);
      }
    }

    const anchors = active ?? inherited;

    const external = inherited
      .entries()
      .some(([name, target]) => local.get(name) !== target);

    const binding = { anchors, suffix: external ? suffix(anchors) : "" };
    resources.set(local, binding);
    cache.set(inherited, resources);

    return binding;
  };
}

// Keep physical resolution and locations intact. Only the outermost binding
// for each dynamic anchor can affect a schema reached through another resource.
export function dynamicGraph(
  graph: Graph,
  names: ReadonlySet<string>,
  anchorsOf: (node: NodeRef) => Anchors | undefined
): Graph {
  const scopes = new Map<string, Scope>();
  const owners = new WeakMap<Raw, NodeRef>();
  const empty = new Map<string, NodeRef>();
  const extend = scopeBindings(names);

  function bind(node: NodeRef, inherited: Anchors) {
    const local = anchorsOf(node);

    const { anchors, suffix } = extend(
      inherited,
      local && local.size ? local : empty,
      node
    );

    const schema = fields(node);
    const ref = schema["$dynamicRef"];
    const id = node.id + suffix;
    let { value } = node;

    if (local && isString(ref)) {
      // A sibling $ref and the dynamic reference both apply at this location.
      const branch = { $ref: ref };
      owners.set(branch, node);
      const { $dynamicRef: _, ...siblings } = schema;
      value = { ...siblings, allOf: [...list(schema["allOf"]), branch] };
      inheritIntegerDigits(schema, value);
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
