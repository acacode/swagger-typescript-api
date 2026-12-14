import {
  checkDepth,
  fields,
  scan,
  schemaAnchor,
} from "../dialects/positions.ts";
import type { Position } from "../dialects/positions.ts";
import { GenerationError } from "../ir.ts";
import type { Graph, JsonValue, NodeRef } from "../ir.ts";
import { dynamicGraph } from "./dynamic-graph.ts";
import { resourceUri } from "./resources.ts";
import { isString } from "./values.ts";

interface Resource {
  uri: string;
  root: NodeRef;
  anchors: Map<string, NodeRef>;
}

// WHATWG URL parsing can strip whitespace and turn backslashes into separators.
const identifier = /^(?:[A-Za-z\d._~:/?[\]@!$&'()*+,;=-]|%[\dA-Fa-f]{2})*#?$/u;
const invalidScheme = /^(?![A-Za-z][A-Za-z\d+.-]*:)[^:/?#]*:/u;
const missingAuthority = /^https?:(?!\/\/[^/?#])/iu;

const validIdentifier = (value: JsonValue): value is string =>
  isString(value) &&
  identifier.test(value) &&
  !invalidScheme.test(value) &&
  !missingAuthority.test(value);

function absolute(value: string, base: string, source: NodeRef) {
  const url = URL.parse(value, base);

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

  function scopeFor(node: NodeRef, parent?: Resource, id?: JsonValue) {
    if (parent && id === undefined) {
      return parent;
    }

    const base = parent?.uri ?? resourceUri(node);
    const source = graph.child(node, "$id");

    if (id !== undefined && !validIdentifier(id)) {
      throw new GenerationError(
        "REF_INVALID",
        "Expected a valid schema URI reference.",
        source.location
      );
    }

    const uri = id === undefined ? base : absolute(id, base, source);
    const existing = resources.get(uri);

    if (existing?.root.id === node.id) {
      return existing;
    }

    const scope: Resource = { uri, root: node, anchors: new Map() };
    register(resources, uri, scope, source);

    if (!parent && uri !== base) {
      register(resources, base, scope, source);
    }

    return scope;
  }

  function indexSchemaPositions(position: Position, parent?: Resource) {
    const { node, kind } = position;
    const key = `${kind}:${node.id}`;
    const existing = scopes.get(key);

    if (graph.dialect !== "3.1" || existing) {
      return existing;
    }

    checkDepth(node);
    const schema = kind === "schemas" ? fields(node) : {};
    const scope = scopeFor(node, parent, schema["$id"]);
    scopes.set(key, scope);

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
      indexSchemaPositions(child, scope);
    });

    return scope;
  }

  function documentScope(node: NodeRef, section: string) {
    const data = fields(node);

    if (isString(data["openapi"])) {
      return indexSchemaPositions({ node, kind: "root" });
    }

    if (
      section === "schemas" ||
      isString(data["$schema"]) ||
      isString(data["$id"])
    ) {
      return indexSchemaPositions({ node, kind: "schemas" });
    }

    return graph.dialect === "3.1" ? scopeFor(node) : undefined;
  }

  function destination(node: NodeRef, address: string, source: NodeRef) {
    const scope = scopes.get(`schemas:${node.id}`);

    if (!scope) {
      return { address };
    }

    const uri = address ? absolute(address, scope.uri, source) : scope.uri;
    const resource = resources.get(uri);

    if (!resource) {
      return { address: uri };
    }

    const physicalDocumentUri = resourceUri(resource.root);

    return {
      address:
        physicalDocumentUri === resourceUri(node) ? "" : physicalDocumentUri,
      resource,
    };
  }

  const scopeId = (node: NodeRef, section: string) =>
    scopes.get(`${section}:${node.id}`)?.root.id;

  const bindDynamic = () =>
    dynamicGraph(graph, (node) => scopes.get(`schemas:${node.id}`)?.anchors);

  return {
    indexSchemaPositions,
    documentScope,
    scopeId,
    destination,
    bindDynamic,
  };
}
