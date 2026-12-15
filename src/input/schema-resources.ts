import {
  checkDepth,
  fields,
  scan,
  schemaAnchor,
} from "../dialects/positions.ts";
import type { Edge, Position } from "../dialects/positions.ts";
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
const identifier = /^(?:[A-Za-z\d._~:/?#[\]@!$&'()*+,;=-]|%[\dA-Fa-f]{2})*$/u;
const invalidScheme = /^(?![A-Za-z][A-Za-z\d+.-]*:)[^:/?#]*:/u;
const missingAuthority = /^https?:(?!\/\/[^/?#])/iu;

function validIdentifier(value: JsonValue, document: boolean): value is string {
  if (
    !isString(value) ||
    !identifier.test(value) ||
    invalidScheme.test(value) ||
    missingAuthority.test(value)
  ) {
    return false;
  }

  // RFC 3986 permits a fragment on $self. JSON Schema forbids a non-empty one on $id.
  return document
    ? value.indexOf("#") === value.lastIndexOf("#")
    : !/#./u.test(value);
}

function absolute(value: string, base: string, source: NodeRef) {
  const url = URL.parse(value, base);

  if (!url || url.username || url.password) {
    throw new GenerationError(
      "REF_INVALID",
      "Expected a valid reference URI without credentials.",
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
      "More than one resource declares this identifier.",
      source.location
    );
  }

  index.set(key, value);
}

export function schemaResources(
  graph: Graph,
  retrieved: (uri: string) => NodeRef | undefined
) {
  const scopes = new Map<string, Resource>();
  const resources = new Map<string, Resource>();

  function scopeFor(
    node: NodeRef,
    parent?: Resource,
    keyword?: "$self" | "$id"
  ) {
    const id = keyword && fields(node)[keyword];

    if (parent && id === undefined) {
      return parent;
    }

    const base = parent?.uri ?? resourceUri(node);
    const source = keyword ? graph.child(node, keyword) : node;

    if (id !== undefined && !validIdentifier(id, keyword === "$self")) {
      throw new GenerationError(
        "REF_INVALID",
        "Expected a valid URI reference.",
        source.location
      );
    }

    const uri = id === undefined ? base : absolute(id, base, source);
    const physical = retrieved(uri);

    if (graph.dialect.extended && physical && physical.id !== node.id) {
      throw new GenerationError(
        "REF_AMBIGUOUS",
        "A different resource was retrieved at this URI.",
        source.location
      );
    }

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

    if (!graph.dialect.jsonSchema2020 || existing) {
      return existing;
    }

    checkDepth(node);
    const schema = kind === "schemas" ? fields(node) : {};

    const identity =
      kind === "root" && graph.dialect.extended ? "$self" : undefined;

    const scope = scopeFor(node, parent, kind === "schemas" ? "$id" : identity);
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

    return graph.dialect.jsonSchema2020 ? scopeFor(node) : undefined;
  }

  function destination(node: NodeRef, address: string, edge: Edge) {
    const { source, section, mapping } = edge;

    // Only a Schema Object's own references inherit an embedded $id.
    const document = graph.dialect.extended
      ? resources.get(resourceUri(node))
      : undefined;

    const scope =
      section === "schemas" && !mapping
        ? scopes.get(`schemas:${node.id}`)
        : document;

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
