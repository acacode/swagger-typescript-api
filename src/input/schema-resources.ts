import {
  checkDepth,
  fields,
  scan,
  schemaAnchor,
} from "../dialects/positions.ts";
import type { Position } from "../dialects/positions.ts";
import { GenerationError } from "../ir.ts";
import type { Graph, JsonValue, NodeRef } from "../ir.ts";
import { resourceUri } from "./resources.ts";
import { isString } from "./values.ts";

interface Resource {
  uri: string;
  root: NodeRef;
  anchors: Map<string, NodeRef>;
}

function absolute(value: JsonValue, base: string, source: NodeRef) {
  const url = isString(value) ? URL.parse(value, base) : null;

  if (!url || url.hash || url.username || url.password) {
    throw new GenerationError(
      "REF_INVALID",
      "Expected a schema URI without credentials or a non-empty fragment.",
      source.location
    );
  }

  url.hash = "";

  return url.href;
}

function register<T>(
  index: Map<string, T>,
  key: string,
  value: T,
  source: NodeRef
) {
  if (index.has(key)) {
    throw new GenerationError(
      "REF_AMBIGUOUS",
      "More than one schema declares this identifier.",
      source.location
    );
  }

  index.set(key, value);
}

export function schemaResources(graph: Graph) {
  const scopes = new Map<string, Resource>();
  const resources = new Map<string, Resource>();

  // Index schema positions before following references so forward anchors work.
  function index(position: Position, parent?: Resource) {
    const { node, kind } = position;
    const existing = scopes.get(node.id);

    if (graph.dialect !== "3.1" || existing) {
      return existing;
    }

    checkDepth(node);
    const schema = kind === "schemas" ? fields(node) : {};
    const id = schema["$id"];
    let scope = parent;

    if (!scope || id !== undefined) {
      const base = scope?.uri ?? resourceUri(node);
      const source = graph.child(node, "$id");
      const uri = id === undefined ? base : absolute(id, base, source);
      scope = { uri, root: node, anchors: new Map() };
      register(resources, uri, scope, source);

      if (!parent && uri !== base) {
        register(resources, base, scope, source);
      }
    }

    scopes.set(node.id, scope);

    for (const keyword of ["$anchor", "$dynamicAnchor"]) {
      const name = schema[keyword];

      if (name === undefined) {
        continue;
      }

      const source = graph.child(node, keyword);

      if (!isString(name) || !schemaAnchor.test(name)) {
        throw new GenerationError(
          "REF_INVALID",
          "Expected a valid schema anchor name.",
          source.location
        );
      }

      register(scope.anchors, name, node, source);
    }

    scan(graph, position, (child) => {
      index(child, scope);
    });

    return scope;
  }

  function destination(node: NodeRef, address: string, source: NodeRef) {
    const scope = scopes.get(node.id);

    if (!scope) {
      return { address };
    }

    const uri = address ? absolute(address, scope.uri, source) : scope.uri;
    const resource = resources.get(uri);

    if (!resource) {
      return { address: uri };
    }

    // Access checks use the physical document, even when its $id points elsewhere.
    const document = resourceUri(resource.root);

    return {
      address: document === resourceUri(node) ? "" : document,
      resource,
    };
  }

  const scopeId = (node: NodeRef) =>
    scopes.get(node.id)?.root.id ?? resourceUri(node);

  return { index, scopeId, destination };
}
