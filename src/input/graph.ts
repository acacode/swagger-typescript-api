import type { SourceAccess } from "../api/contracts.ts";
import { checkMediaDeclaration } from "../dialects/encoding.ts";
import {
  checkDepth,
  dialectOf,
  enclosingSchema,
  fields,
  scan,
  schemaAnchor,
} from "../dialects/positions.ts";
import type { Edge, Position, VirtualNode } from "../dialects/positions.ts";
import { addSecurityEdges } from "../dialects/security.ts";
import { GenerationError } from "../ir.ts";
import type { Graph, NodeRef, Options, Report } from "../ir.ts";
import { openResources, resourceUri } from "./resources.ts";
import { schemaResources } from "./schema-resources.ts";
import { isBoolean, isRecord, isString, maxSourceDepth } from "./values.ts";

const arrayIndex = /^(?:0|[1-9]\d*)$/u;
const invalidEscape = /~(?![01])/u;
const bareName = /^[\w.-]+$/u;

const encode = (part: string | number) =>
  String(part).replaceAll("~", "~0").replaceAll("/", "~1");

const property = (
  { value }: NodeRef,
  part: string | number
): NodeRef["value"] => {
  if (isRecord(value) && Object.hasOwn(value, part)) {
    return value[part];
  }

  if (Array.isArray(value) && arrayIndex.test(String(part))) {
    return value[Number(part)];
  }

  return undefined;
};

const child: Graph["child"] = (node, ...path) => {
  let current: VirtualNode = node;

  for (const part of path) {
    const suffix = `/${encode(part)}`;
    current = current.children?.get(String(part)) ?? {
      // Reserve NUL for compiler identifiers. A JSON Pointer only emits ~0 and ~1.
      id: current.id + suffix.replaceAll("\0", "~u0000"),
      location: {
        uri: current.location.uri,
        pointer: current.location.pointer + suffix,
      },
      value: property(current, part),
    };
  }

  return current;
};

const parseFragment = (fragment: string, source: NodeRef) => {
  try {
    const pointer = decodeURIComponent(fragment);

    if (!invalidEscape.test(pointer)) {
      return pointer;
    }
  } catch {
    throw new GenerationError(
      "REF_POINTER",
      "Invalid percent encoding in reference fragment.",
      source.location
    );
  }

  throw new GenerationError(
    "REF_POINTER",
    "Invalid JSON Pointer escape.",
    source.location
  );
};

function pointerParts(pointer: string, source: NodeRef) {
  const path = pointer.startsWith("/") ? pointer.slice(1) : pointer;
  const parts = path.split("/", maxSourceDepth + 1);

  if (parts.length > maxSourceDepth) {
    throw new GenerationError(
      "REF_POINTER",
      `A reference cannot exceed ${maxSourceDepth} path segments.`,
      source.location
    );
  }

  return parts.map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"));
}

const locate = (
  document: NodeRef,
  fragment: string,
  edge: Edge,
  report: Report,
  anchors?: ReadonlyMap<string, NodeRef>
): NodeRef => {
  const { source, section, mapping } = edge;

  if (!fragment) {
    return document;
  }

  const pointer = parseFragment(fragment, source);
  const anchor = anchors?.get(pointer);

  if (anchor) {
    return anchor;
  }

  const parts = pointerParts(pointer, source);

  if (pointer.startsWith("/")) {
    const target = child(document, ...parts);

    if (target.value !== undefined) {
      return target;
    }
  }

  if (edge.dynamic === true) {
    throw new GenerationError(
      "REF_NOT_FOUND",
      "Cannot find the dynamic reference target.",
      source.location
    );
  }

  const candidates: NodeRef[] = [];

  // Some legacy generators stored the URI-encoded spelling in the component key.
  if (pointer !== fragment && fragment.startsWith("/")) {
    candidates.push(child(document, ...pointerParts(fragment, source)));
  }

  if (!pointer.startsWith("/")) {
    candidates.push(child(document, ...parts));
  }

  if (!pointer.includes("/")) {
    candidates.push(
      child(document, "components", section, ...parts),
      child(document, section === "schemas" ? "definitions" : section, ...parts)
    );
  }

  if (
    section === "schemas" &&
    parts[0] === "components" &&
    parts[1] === "schemas" &&
    isString(fields(document)["swagger"])
  ) {
    candidates.push(child(document, "definitions", ...parts.slice(2)));
  }

  const found = candidates.filter((candidate) => candidate.value !== undefined);

  if (found.length > 1) {
    throw new GenerationError(
      "REF_AMBIGUOUS",
      "Reference matches multiple targets. Provide an explicit JSON Pointer.",
      source.location
    );
  }

  const [resolved] = found;

  if (!resolved) {
    throw new GenerationError(
      "REF_NOT_FOUND",
      `Cannot find the referenced ${section} target.`,
      source.location
    );
  }

  if (!mapping || edge.ref.includes("#")) {
    report({
      code: "REF_LEGACY",
      severity: "warning",
      message: `Legacy reference resolved to ${resolved.location.pointer}. Use a full JSON Pointer.`,
      source: source.location,
    });
  }

  return resolved;
};

const verifyAliases = (aliases: Map<string, NodeRef>) => {
  const checked = new Set<string>();

  for (const start of aliases.values()) {
    const chain = new Set<string>();
    let current: NodeRef | undefined = start;

    while (current && !checked.has(current.id)) {
      if (chain.has(current.id)) {
        throw new GenerationError(
          "REF_CYCLE",
          "Reference cycle has no concrete target.",
          current.location
        );
      }

      chain.add(current.id);
      current = aliases.get(current.id);
    }

    for (const id of chain) {
      checked.add(id);
    }
  }
};

const splitReference = (ref: string) => {
  const separator = ref.indexOf("#");

  if (separator === -1) {
    return { address: ref, fragment: "" };
  }

  return {
    address: ref.slice(0, separator),
    fragment: ref.slice(separator + 1),
  };
};

const checkDialect = (graph: Graph, document: NodeRef, source: NodeRef) => {
  const data = fields(document);

  if (
    document !== graph.root &&
    (isString(data["swagger"]) || isString(data["openapi"])) &&
    dialectOf(document) !== graph.dialect
  ) {
    throw new GenerationError(
      "INPUT_MIXED",
      "Referenced document uses a different specification dialect.",
      source.location
    );
  }
};

function invalidSchema(graph: Graph, node: NodeRef, report: Report) {
  const message = "Expected an object or boolean schema.";

  if (graph.dialect.declarations === "strict") {
    throw new GenerationError("SCHEMA_INVALID", message, node.location);
  }

  report({
    code: "SCHEMA_INVALID",
    severity: "warning",
    message: `${message} Using unknown.`,
    source: node.location,
  });
}

export const load = async (
  options: Options,
  access: SourceAccess,
  report: Report
): Promise<Graph> => {
  const { root, lookup, retrieved } = await openResources(
    options.source,
    access,
    options.references
  );

  const targets = new Map<string, NodeRef>();
  const byId = new Map<string, NodeRef>();

  const graph: Graph = {
    root,
    child: (node, ...path) => schemaNode(child(node, ...path)),
    dialect: dialectOf(root),
    resolve(node, ref, section = "schemas") {
      const target = targets.get(keyOf(node, ref, section));

      if (!target) {
        throw new GenerationError(
          "REF_NOT_FOUND",
          "Unresolved reference.",
          node.location
        );
      }

      return target;
    },
  };

  const {
    schemaNode,
    indexSchemaPositions,
    documentScope,
    scopeId,
    destination,
    bindDynamic,
  } = schemaResources(graph, retrieved);

  const keyOf = (node: NodeRef, ref: string, section: string) =>
    JSON.stringify([
      scopeId(node, section) ?? `${resourceUri(node)}#`,
      section,
      ref,
    ]);

  const seen = new Set<string>();
  const queue: Position[] = [];

  const enqueue = (position: Position) => {
    const id = `${position.kind}:${position.node.id}`;

    if (!seen.has(id)) {
      checkDepth(position.node);
      seen.add(id);
      queue.push(position);
    }
  };

  const aliases = new Map<string, NodeRef>();
  let dynamicNames: Set<string> | undefined;

  function trackDynamic(ref: string) {
    dynamicNames ??= new Set();
    const name = decodeURIComponent(splitReference(ref).fragment);

    if (schemaAnchor.test(name)) {
      dynamicNames.add(name);
    }
  }

  const entry: Position = { node: root, kind: "root" };
  indexSchemaPositions(entry);
  enqueue(entry);

  const resolveEdge = async (owner: NodeRef, edge: Edge) => {
    const { mapping, ref, source } = edge;

    if (mapping && bareName.test(ref)) {
      const parent = await lookup(source, "");

      const named = graph.dialect.swagger
        ? child(parent, "definitions", ref)
        : child(parent, "components", "schemas", ref);

      if (named.value !== undefined) {
        return named;
      }

      if (!ref.includes(".")) {
        return locate(parent, ref, edge, report);
      }
    }

    const { address, fragment } = splitReference(ref);

    const resolved = destination(owner, address, edge);

    const document = await lookup(source, resolved.address);
    checkDialect(graph, document, source);

    const physical = documentScope(document, edge.section);
    const resource = resolved.resource ?? physical;

    const target = locate(
      resource?.root ?? document,
      fragment,
      edge,
      report,
      edge.section === "schemas" ? resource?.anchors : undefined
    );

    let start = target;

    if (
      edge.section === "schemas" &&
      resource &&
      scopeId(target, edge.section) === undefined
    ) {
      checkDepth(target);
      const { root: origin } = resource;

      const path = target.location.pointer.slice(
        origin.location.pointer.length
      );

      if (path) {
        start = enclosingSchema(graph, origin, pointerParts(path, source));
      }
    }

    indexSchemaPositions({ node: start, kind: edge.section }, resource);

    return target;
  };

  for (const position of queue) {
    const { node, kind } = position;

    if (
      kind === "schemas" &&
      node.value !== undefined &&
      !isRecord(node.value) &&
      !isBoolean(node.value)
    ) {
      invalidSchema(graph, node, report);
      continue;
    }

    checkMediaDeclaration(graph, position);

    const positions = scan(graph, position);
    let next = positions.next();

    while (next.done !== true) {
      enqueue(next.value);
      next = positions.next();
    }

    addSecurityEdges(graph, position, next.value);

    for (const edge of next.value) {
      const { ref, section, mapping } = edge;
      const key = keyOf(node, ref, mapping ? "discriminator" : section);
      let target = targets.get(key);

      if (!target || edge.dynamic === true) {
        const resolved = await resolveEdge(node, edge);
        target = byId.get(resolved.id) ?? schemaNode(resolved);
        byId.set(target.id, target);
        targets.set(key, target);
        enqueue({ node: target, kind: section });
      }

      if (edge.dynamic === true) {
        trackDynamic(ref);
      } else if (!mapping && kind === section) {
        aliases.set(position.node.id, target);
      }
    }
  }

  verifyAliases(aliases);

  return dynamicNames ? bindDynamic(dynamicNames) : graph;
};
