import { dialectTables } from "../assets.ts" with { type: "macro" };
import type { Section, Target } from "../assets.ts";
import { isRecord, isString, maxSourceDepth } from "../input/values.ts";
import { GenerationError } from "../ir.ts";
import type { Graph, JsonValue, NodeRef, Parameter, Raw } from "../ir.ts";
import { conditionalBranches } from "./predicate.ts";

export const fields = (node: NodeRef): Raw =>
  isRecord(node.value) ? node.value : {};

const {
  classic,
  extended,
  draft2020,
  schemaDialects,
  swaggerMethods,
  openapi30Methods,
  anchorPattern,
  methodPattern,
} = dialectTables();

type Immutable<T> = { readonly [K in keyof T]: Immutable<T[K]> };

function freeze<T extends JsonValue>(value: T): Immutable<T> {
  if (Array.isArray(value) || isRecord(value)) {
    for (const child of Object.values(value)) {
      freeze(child);
    }

    Object.freeze(value);
  }

  return value;
}

type Version = "2.0" | "3.0" | "3.1" | "3.2";

function profile(
  version: Version,
  syntax: typeof classic,
  methods = syntax.methods
) {
  const swagger = version === "2.0";
  const modern = version === "3.1" || version === "3.2";

  return freeze({
    ...syntax,
    version,
    swagger,
    jsonSchema2020: modern,
    referenceDescriptions: modern,
    multipartStyles: modern,
    extended: version === "3.2",
    methods,
    // Keep accepting TRACE in Swagger, with the existing legacy diagnostic.
    operationKeys: syntax.methods,
    parameterLocations: syntax.parameterLocations.filter(
      (key) => !swagger || key !== "cookie"
    ),
  });
}

export type Dialect = ReturnType<typeof profile>;

const swaggerProfile = profile("2.0", classic, swaggerMethods);

const openApiProfiles = [
  profile("3.0", classic, openapi30Methods),
  profile("3.1", classic),
  profile("3.2", extended),
];

export const isParameterLocation = (
  graph: Graph,
  value: JsonValue | undefined
): value is Parameter["in"] =>
  isString(value) && graph.dialect.parameterLocations.includes(value);

export const isParameterStyle = (
  graph: Graph,
  location: Parameter["in"],
  value: JsonValue
) =>
  isString(value) &&
  graph.dialect.parameterStyles[location]?.includes(value) === true;

export const methodToken = new RegExp(methodPattern, "u");
const classicStatus = new RegExp(classic.statusPattern, "u");
const extendedStatus = new RegExp(extended.statusPattern, "u");
export const schemaAnchor = new RegExp(anchorPattern, "u");

export const isResponseKey = (graph: Graph, key: string) =>
  key === "default" ||
  (graph.dialect.extended ? extendedStatus : classicStatus).test(key);

export const supportsMethod = (graph: Graph, method: string) =>
  graph.dialect.methods.includes(method);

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

const openApiVersion = /^(?<version>3\.\d+)(?:\.\d+)?$/u;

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

  if (swagger === swaggerProfile.version) {
    return swaggerProfile;
  }

  if (isString(openapi)) {
    const minor = openApiVersion.exec(openapi)?.groups?.["version"];
    const dialect = openApiProfiles.find(({ version }) => version === minor);

    if (dialect) {
      return dialect;
    }
  }

  throw new GenerationError(
    "INPUT_DIALECT",
    "Expected Swagger 2.0, OpenAPI 3.0, OpenAPI 3.1 or OpenAPI 3.2.",
    root.location
  );
};

export function schemaDialect(source: NodeRef) {
  const { value } = source;

  if (value === draft2020) {
    return "json-schema";
  }

  if (isString(value) && schemaDialects.includes(value)) {
    return "openapi";
  }

  throw new GenerationError(
    "SCHEMA_DIALECT",
    "Unsupported schema dialect. Expected an OpenAPI 3.1 or 3.2 dialect or JSON Schema Draft 2020-12.",
    source.location
  );
}

const requireMap = (node: NodeRef) => {
  if (node.value !== undefined && !isRecord(node.value)) {
    throw new GenerationError(
      "INPUT_SHAPE",
      `Expected an object at ${node.location.pointer}.`,
      node.location
    );
  }
};

function* many(
  graph: Graph,
  group: NodeRef,
  target: Target,
  skipExtensions = false
) {
  if (!Array.isArray(group.value) && !isRecord(group.value)) {
    return;
  }

  for (const key of Object.keys(group.value)) {
    if (!skipExtensions || !key.startsWith("x-")) {
      yield { kind: target, node: graph.child(group, key) };
    }
  }
}

function* rootPositions(graph: Graph, node: NodeRef) {
  for (const key of ["paths", "components", "definitions", "webhooks"]) {
    requireMap(graph.child(node, key));
  }

  const components = graph.child(node, "components");

  for (const section of graph.dialect.sections) {
    requireMap(graph.child(components, section));
  }

  yield* many(graph, graph.child(node, "paths"), "pathItems", true);

  if (graph.dialect.swagger) {
    yield* many(graph, graph.child(node, "definitions"), "schemas");
    yield* many(graph, graph.child(node, "parameters"), "parameters");
    yield* many(graph, graph.child(node, "responses"), "responses");
  } else {
    for (const section of graph.dialect.sections) {
      yield* many(graph, graph.child(components, section), section);
    }

    yield* many(graph, graph.child(node, "webhooks"), "pathItems", true);
  }
}

export const checkDepth = (node: NodeRef) => {
  if (node.location.pointer.split("/").length - 1 > maxSourceDepth) {
    throw new GenerationError(
      "INPUT_DEPTH",
      `Source nesting exceeds ${maxSourceDepth} levels.`,
      node.location
    );
  }
};

function* children(
  graph: Graph,
  { node, kind }: Position,
  slots?: Dialect["positions"]["schemas"]
) {
  if (kind === "root") {
    yield* rootPositions(graph, node);

    return;
  }

  if (kind === "callbacks") {
    yield* many(graph, node, "pathItems", true);

    return;
  }

  const data = fields(node);

  for (const [key, target, mode] of slots ?? graph.dialect.positions[kind]) {
    const value = data[key];

    if (value === undefined || (mode === "list" && !Array.isArray(value))) {
      continue;
    }

    const child = graph.child(node, key);

    if (target === "mediaTypes" && mode === "many") {
      requireMap(child);
    }

    const tuple =
      !graph.dialect.extended &&
      kind === "schemas" &&
      key === "items" &&
      Array.isArray(value);

    if (mode === "one" && !tuple) {
      yield { kind: target, node: child };
    } else {
      yield* many(graph, child, target, target === "responses");
    }
  }
}

const { positions } = classic;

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
    for (const child of children(graph, { node: parent, kind: "schemas" })) {
      if (reachable.has(child.node.id)) {
        reachable.add(parent.id);
      }
    }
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
    mode === "declarations" && !graph.dialect.jsonSchema2020
      ? "alternatives"
      : mode;

  const required = scope === "unconditional" && graph.dialect.jsonSchema2020;

  const conditions =
    scope === "declarations" || required
      ? new Map<string, boolean | null>()
      : null;

  const roots = Array.isArray(root) ? root : [root];

  const queue: { node: NodeRef; parent?: NodeRef }[] = roots.map((node) => ({
    node,
  }));

  const seen = new Set<string>();

  function enqueue(parent: NodeRef, nodes: Iterable<NodeRef>) {
    for (const node of nodes) {
      queue.push({ node, parent });
    }
  }

  function enqueueChildren(node: NodeRef, schema: Raw) {
    for (const child of children(
      graph,
      { node, kind: "schemas" },
      schemaPositions[scope]
    )) {
      queue.push({ node: child.node, parent: node });
    }

    if (required) {
      enqueue(node, singleChoices(graph, node, schema));
    }

    if (conditions) {
      enqueue(
        node,
        conditionalBranches(graph, node, schema, conditions, required)
      );
    }
  }

  for (const { node, parent } of queue) {
    const schema = node.value;

    if (!isRecord(schema) || seen.has(node.id)) {
      continue;
    }

    seen.add(node.id);
    const ref = schema["$ref"];

    if (isString(ref)) {
      queue.push({ node: graph.resolve(node, ref), parent: node });
    }

    if (graph.dialect.jsonSchema2020 || !isString(ref)) {
      yield { node, schema, parent };

      enqueueChildren(node, schema);
    }
  }
}

const allowsReference = (kind: Position["kind"]): kind is Section =>
  kind !== "root" &&
  kind !== "operation" &&
  kind !== "media" &&
  kind !== "encoding";

// Walk only positions defined by the dialect. Example, default and extension values are data.
export function* scan(
  graph: Graph,
  position: Position
): Generator<Position, Edge[]> {
  const { node, kind } = position;
  const data = fields(node);
  const edges: Edge[] = [];

  if (allowsReference(kind) && Object.hasOwn(data, "$ref")) {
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
      !(kind === "schemas" && graph.dialect.jsonSchema2020)
    ) {
      return edges;
    }
  }

  if (
    kind === "schemas" &&
    graph.dialect.jsonSchema2020 &&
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

  yield* children(graph, position);

  if (kind === "schemas" && isRecord(data["discriminator"])) {
    const discriminator = graph.child(node, "discriminator");
    const mapping = graph.child(discriminator, "mapping");

    const addMapping = (source: NodeRef) => {
      if (isString(source.value)) {
        edges.push({
          ref: source.value,
          source,
          section: "schemas",
          mapping: true,
        });
      }
    };

    for (const key of Object.keys(fields(mapping))) {
      addMapping(graph.child(mapping, key));
    }

    if (graph.dialect.extended) {
      addMapping(graph.child(discriminator, "defaultMapping"));
    }
  }

  return edges;
}
