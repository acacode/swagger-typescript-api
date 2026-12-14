import { dialectTables } from "../assets.ts" with { type: "macro" };
import type { Section, Target } from "../assets.ts";
import { isRecord, isString } from "../input/values.ts";
import { GenerationError } from "../ir.ts";
import type { Graph, JsonValue, NodeRef, Parameter, Raw } from "../ir.ts";
import { conditionalBranches } from "./predicate.ts";

export const fields = (node: NodeRef): Raw =>
  isRecord(node.value) ? node.value : {};

const {
  methods: dialectMethods,
  traversedSections,
  positions,
  parameterStyles,
  statusPattern,
  anchorPattern,
} = dialectTables();

const styles = new Map(parameterStyles);

export const isParameterLocation = (
  graph: Graph,
  value: JsonValue | undefined
): value is Parameter["in"] =>
  isString(value) &&
  styles.has(value) &&
  !(graph.dialect === "2.0" && value === "cookie");

export const isParameterStyle = (location: Parameter["in"], value: JsonValue) =>
  isString(value) && styles.get(location)?.includes(value) === true;

const responseCode = new RegExp(statusPattern, "u");
export const schemaAnchor = new RegExp(anchorPattern, "u");

export const isResponseKey = (key: string) =>
  key === "default" || responseCode.test(key);

export const methods = [...new Set(Object.values(dialectMethods).flat())];

export const supportsMethod = (graph: Graph, method: string) =>
  dialectMethods[graph.dialect].includes(method);

export interface VirtualNode extends NodeRef {
  // A Swagger form groups independent parameter nodes, each with its own source URI.
  readonly children?: ReadonlyMap<string, VirtualNode>;
  // Keep authored constraints distinct from implicit parameter validation.
  readonly declaredSchema?: Raw;
}

export interface Position {
  node: NodeRef;
  kind: Target | "root";
}

export interface Edge {
  source: NodeRef;
  section: Section;
  ref: string;
  mapping: boolean;
  dynamic?: boolean;
}

const openApiVersion = /^3\.[01](?:\.\d+)?$/u;

export const dialectOf = (root: NodeRef): Graph["dialect"] => {
  const { openapi, components, swagger, definitions } = fields(root);

  const modern = openapi !== undefined || components !== undefined;
  const legacy = swagger !== undefined || definitions !== undefined;

  if (modern && legacy) {
    throw new GenerationError(
      "INPUT_MIXED",
      "The document mixes Swagger and OpenAPI sections.",
      root.location
    );
  }

  if (swagger === "2.0") {
    return "2.0";
  }

  if (isString(openapi) && openApiVersion.test(openapi)) {
    return openapi.startsWith("3.1") ? "3.1" : "3.0";
  }

  throw new GenerationError(
    "INPUT_DIALECT",
    "Expected Swagger 2.0, OpenAPI 3.0 or OpenAPI 3.1.",
    root.location
  );
};

type Enqueue = (position: Position) => void;

const requireMap = (node: NodeRef) => {
  if (node.value !== undefined && !isRecord(node.value)) {
    throw new GenerationError(
      "INPUT_SHAPE",
      `Expected an object at ${node.location.pointer}.`,
      node.location
    );
  }
};

function rootPositions(
  graph: Graph,
  node: NodeRef,
  many: (group: NodeRef, target: Target, skipExtensions?: boolean) => void
) {
  for (const key of ["paths", "components", "definitions", "webhooks"]) {
    requireMap(graph.child(node, key));
  }

  const components = graph.child(node, "components");

  for (const section of traversedSections) {
    requireMap(graph.child(components, section));
  }

  many(graph.child(node, "paths"), "pathItems", true);

  if (graph.dialect === "2.0") {
    many(graph.child(node, "definitions"), "schemas");
    many(graph.child(node, "parameters"), "parameters");
    many(graph.child(node, "responses"), "responses");
  } else {
    for (const section of traversedSections) {
      many(graph.child(components, section), section);
    }

    many(graph.child(node, "webhooks"), "pathItems", true);
  }
}

export const checkDepth = (node: NodeRef) => {
  if (node.location.pointer.split("/").length - 1 > 512) {
    throw new GenerationError(
      "INPUT_DEPTH",
      "Source nesting exceeds 512 levels.",
      node.location
    );
  }
};

function children(
  graph: Graph,
  { node, kind }: Position,
  enqueue: Enqueue,
  slots?: typeof positions.schemas
) {
  const many = (group: NodeRef, target: Target, skipExtensions = false) => {
    if (!Array.isArray(group.value) && !isRecord(group.value)) {
      return;
    }

    for (const key of Object.keys(group.value)) {
      if (!skipExtensions || !key.startsWith("x-")) {
        enqueue({ kind: target, node: graph.child(group, key) });
      }
    }
  };

  if (kind === "root") {
    rootPositions(graph, node, many);

    return;
  }

  if (kind === "callbacks") {
    many(node, "pathItems", true);

    return;
  }

  const data = fields(node);

  for (const [key, target, mode] of slots ?? positions[kind]) {
    const value = data[key];

    if (value === undefined || (mode === "list" && !Array.isArray(value))) {
      continue;
    }

    const child = graph.child(node, key);
    const tuple = kind === "schemas" && key === "items" && Array.isArray(value);

    if (mode === "one" && !tuple) {
      enqueue({ kind: target, node: child });
    } else {
      many(child, target, target === "responses");
    }
  }
}

const alternatives = positions.schemas.filter(([key]) =>
  ["allOf", "anyOf", "oneOf"].includes(key)
);

const allOf = positions.schemas.filter(([key]) => key === "allOf");

const schemaPositions = {
  allOf,
  unconditional: allOf,
  alternatives,
  declarations: [
    ...alternatives,
    ...positions.schemas.filter(([key]) => key === "dependentSchemas"),
  ],
  validation: positions.schemas.filter(
    ([key]) => key !== "$defs" && key !== "definitions"
  ),
};

export function enclosingSchema(graph: Graph, root: NodeRef, path: string[]) {
  const ancestors: NodeRef[] = [];
  let node = root;

  for (const part of path) {
    if (node !== root) {
      ancestors.push(node);
    }

    node = graph.child(node, part);
  }

  const reachable = new Set([node.id]);

  for (const parent of ancestors.toReversed()) {
    children(graph, { node: parent, kind: "schemas" }, (child) => {
      if (reachable.has(child.node.id)) {
        reachable.add(parent.id);
      }
    });
  }

  return ancestors.find((parent) => reachable.has(parent.id)) ?? node;
}

// A successful choice with only one branch necessarily evaluated it.
function* singleChoices(graph: Graph, node: NodeRef, schema: Raw) {
  for (const key of ["oneOf", "anyOf"]) {
    if (Array.isArray(schema[key]) && schema[key].length === 1) {
      yield graph.child(node, key, 0);
    }
  }
}

export function* schemaLayers(
  graph: Graph,
  root: NodeRef | NodeRef[],
  mode: keyof typeof schemaPositions
) {
  const scope =
    mode === "declarations" && graph.dialect !== "3.1" ? "alternatives" : mode;

  const required = scope === "unconditional" && graph.dialect === "3.1";

  const conditions =
    scope === "declarations" || required
      ? new Map<string, boolean | null>()
      : null;

  const roots = Array.isArray(root) ? root : [root];

  const queue: { node: NodeRef; parent?: NodeRef }[] = roots.map((node) => ({
    node,
  }));

  const seen = new Set<string>();

  for (const { node, parent } of queue) {
    const schema = node.value;

    if (!isRecord(schema) || seen.has(node.id)) {
      continue;
    }

    seen.add(node.id);
    const ref = schema["$ref"];

    const enqueue = (...nodes: NodeRef[]) => {
      for (const child of nodes) {
        queue.push({ node: child, parent: node });
      }
    };

    if (isString(ref)) {
      enqueue(graph.resolve(node, ref));
    }

    if (graph.dialect === "3.1" || !isString(ref)) {
      yield { node, schema, parent };

      children(
        graph,
        { node, kind: "schemas" },
        ({ node: child }) => {
          enqueue(child);
        },
        schemaPositions[scope]
      );

      if (required) {
        enqueue(...singleChoices(graph, node, schema));
      }

      if (conditions) {
        enqueue(
          ...conditionalBranches(graph, node, schema, conditions, required)
        );
      }
    }
  }
}

// Walk only positions defined by the dialect. Example, default and extension values are data.
export const scan = (
  graph: Graph,
  position: Position,
  enqueue: Enqueue
): Edge[] => {
  const { node, kind } = position;
  const data = fields(node);
  const edges: Edge[] = [];

  if (
    kind !== "root" &&
    kind !== "operation" &&
    kind !== "media" &&
    Object.hasOwn(data, "$ref")
  ) {
    const source = graph.child(node, "$ref");

    if (!isString(data["$ref"])) {
      throw new GenerationError(
        "REF_INVALID",
        "Expected a string reference.",
        source.location
      );
    }

    edges.push({ source, ref: data["$ref"], section: kind, mapping: false });

    if (
      kind !== "pathItems" &&
      !(kind === "schemas" && graph.dialect === "3.1")
    ) {
      return edges;
    }
  }

  if (
    kind === "schemas" &&
    graph.dialect === "3.1" &&
    Object.hasOwn(data, "$dynamicRef")
  ) {
    const source = graph.child(node, "$dynamicRef");
    const ref = source.value;

    if (!isString(ref)) {
      throw new GenerationError(
        "REF_INVALID",
        "Expected a string reference.",
        source.location
      );
    }

    edges.push({ source, ref, section: kind, mapping: false, dynamic: true });
  }

  children(graph, position, enqueue);

  if (kind === "schemas" && isRecord(data["discriminator"])) {
    const mapping = graph.child(node, "discriminator", "mapping");

    for (const [key, ref] of Object.entries(fields(mapping))) {
      if (isString(ref)) {
        edges.push({
          ref,
          source: graph.child(mapping, key),
          section: "schemas",
          mapping: true,
        });
      }
    }
  }

  return edges;
};
