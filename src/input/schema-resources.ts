import {
  checkDepth,
  fields,
  scan,
  schemaAnchor,
  schemaDialect,
} from "../dialects/positions.ts";
import type { Edge, Position, VirtualNode } from "../dialects/positions.ts";
import { GenerationError } from "../ir.ts";
import type { Graph, JsonValue, NodeRef } from "../ir.ts";
import { dynamicGraph } from "./dynamic-graph.ts";
import { repositoryReference } from "./repository.ts";
import { resourceUri } from "./resources.ts";
import { inheritIntegerDigits, isString, isUriReference } from "./values.ts";

interface Resource {
  uri: string;
  root: NodeRef;
  anchors: Map<string, NodeRef>;
}

type SchemaDialect = ReturnType<typeof schemaDialect>;

function effectiveDialect(
  graph: Graph,
  node: NodeRef,
  parent: Resource | undefined,
  enclosing: SchemaDialect | undefined
): SchemaDialect {
  const schema = fields(node);

  if (schema["$schema"] !== undefined) {
    const source = graph.child(node, "$schema");

    if (enclosing && schema["$id"] === undefined) {
      throw new GenerationError(
        "SCHEMA_DIALECT",
        "Only a schema resource root can declare $schema. A nested resource needs its own $id.",
        source.location
      );
    }

    return schemaDialect(source);
  }

  // A nested $id changes the base URI but inherits the enclosing dialect.
  if (enclosing) {
    return enclosing;
  }

  if (parent && isString(fields(parent.root)["openapi"])) {
    const source = graph.child(parent.root, "jsonSchemaDialect");

    if (source.value !== undefined) {
      return schemaDialect(source);
    }
  }

  return graph.dialect.schema;
}

function validIdentifier(value: JsonValue, document: boolean): value is string {
  if (!isString(value) || !isUriReference(value)) {
    return false;
  }

  // The OpenAPI 3.2 document schema forbids even an empty fragment on $self.
  return document ? !value.includes("#") : !/#./u.test(value);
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
  let projections: Map<string, VirtualNode> | undefined;
  const schemaNode = (node: NodeRef) => projections?.get(node.id) ?? node;

  function projectReference({ kind, node }: Position, ref: string) {
    if (
      kind === "schemas" &&
      !graph.dialect.jsonSchema2020 &&
      Object.keys(fields(node)).length > 1
    ) {
      const nullable =
        graph.dialect.swagger && fields(node)["x-nullable"] === true;

      projections ??= new Map();
      projections.set(node.id, {
        ...node,
        value: nullable ? { $ref: ref, "x-nullable": true } : { $ref: ref },
      });
    }
  }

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

    if (graph.dialect.documentId && physical && physical.id !== node.id) {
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

  function registerPosition(position: Position, parent?: Resource) {
    const { node, kind } = position;
    const key = `${kind}:${node.id}`;

    checkDepth(node);
    const schema = kind === "schemas" ? fields(node) : {};

    const identity =
      kind === "root" ? (graph.dialect.documentId ?? undefined) : undefined;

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

    return scope;
  }

  function indexSchemaPositions(
    position: Position,
    parent?: Resource
  ): Resource | undefined {
    if (!graph.dialect.jsonSchema2020) {
      return undefined;
    }

    const stack: {
      scope: Resource;
      dialect: SchemaDialect | undefined;
      positions: Iterator<Position>;
    }[] = [];

    function enter(
      current: Position,
      inherited?: Resource,
      enclosing?: SchemaDialect
    ) {
      const existing = scopes.get(`${current.kind}:${current.node.id}`);

      if (existing) {
        return existing;
      }

      const { node, kind } = current;

      const dialect =
        kind === "schemas"
          ? effectiveDialect(graph, node, inherited, enclosing)
          : undefined;

      if (
        dialect &&
        dialect !== graph.dialect.schema &&
        fields(node)["discriminator"] !== undefined
      ) {
        projections ??= new Map();

        if (dialect.discriminator === null) {
          // The OAS discriminator is an annotation here. Never follow its mapping.
          const schema = fields(node);
          const { discriminator: _, ...value } = schema;
          inheritIntegerDigits(schema, value);
          projections.set(node.id, { ...node, value });
        } else {
          projections.set(node.id, {
            ...node,
            discriminatorFields: dialect.discriminator,
          });
        }
      }

      const scope = registerPosition(current, inherited);
      stack.push({
        scope,
        dialect,
        positions: scan(graph, { kind, node: schemaNode(node) }),
      });

      return scope;
    }

    const root = enter(position, parent);

    for (let frame = stack.at(-1); frame; frame = stack.at(-1)) {
      const next = frame.positions.next();

      if (next.done === true) {
        stack.pop();
      } else {
        enter(next.value, frame.scope, frame.dialect);
      }
    }

    return root;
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

  function destination(node: NodeRef, reference: string, edge: Edge) {
    const { source, section, mapping } = edge;

    // Only a Schema Object's own references inherit an embedded $id.
    const document = graph.dialect.documentId
      ? resources.get(resourceUri(node))
      : undefined;

    const scope =
      section === "schemas" && !mapping
        ? scopes.get(`schemas:${node.id}`)
        : document;

    const address = repositoryReference(
      reference,
      scope?.uri ?? resourceUri(node)
    );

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

  const bindDynamic = (names: ReadonlySet<string>) =>
    dynamicGraph(
      graph,
      names,
      (node) => scopes.get(`schemas:${node.id}`)?.anchors
    );

  return {
    schemaNode,
    projectReference,
    indexSchemaPositions,
    documentScope,
    scopeId,
    destination,
    bindDynamic,
  };
}
