import { dialectTables } from "../assets.ts" with { type: "macro" };
import type { Section, Target } from "../assets.ts";
import {
  integerDigits,
  isNumber,
  isRecord,
  isString,
  list,
  maxSourceDepth,
} from "../input/values.ts";
import { GenerationError } from "../ir.ts";
import type { Graph, JsonValue, NodeRef, Parameter, Raw } from "../ir.ts";
import { conditionalBranches } from "./predicate.ts";
import type { Predicate } from "./predicate.ts";

export const fields = (node: NodeRef): Raw =>
  isRecord(node.value) ? node.value : {};

export const bound = (value: JsonValue | undefined, fallback: number) =>
  isNumber(value) && Number.isInteger(value) && value >= 0 ? value : fallback;

export const arrayBounds = (schema: Raw) => ({
  min: bound(schema["minItems"], 0),
  max: bound(schema["maxItems"], Infinity),
});

// Without an in-place applicator only local properties, patterns and
// prefix items contribute annotations before the fallback runs.
const dynamicRef = "$dynamicRef";

const composed = (schema: Raw) =>
  [
    "$ref",
    dynamicRef,
    "allOf",
    "anyOf",
    "oneOf",
    "if",
    "dependentSchemas",
  ].some((key) => schema[key] !== undefined);

export const fallbackKeyword = (schema: Raw) =>
  schema["additionalProperties"] === undefined &&
  schema["unevaluatedProperties"] !== undefined &&
  !composed(schema)
    ? "unevaluatedProperties"
    : "additionalProperties";

export function itemsKeyword(schema: Raw) {
  if (schema["items"] !== undefined || schema["contains"] !== undefined) {
    return "items";
  }

  return isRecord(schema["unevaluatedItems"]) && !composed(schema)
    ? "unevaluatedItems"
    : "items";
}

export function arrayPrefix(graph: Graph, schema: Raw) {
  // Swagger 2 lists positional schemas under items and leaves the rest open.
  const prefix =
    graph.dialect.swagger && Array.isArray(schema["items"])
      ? "items"
      : "prefixItems";

  return { prefix, count: list(schema[prefix]).length };
}

export function arrayPositions(graph: Graph, node: NodeRef, schema: Raw) {
  const { prefix, count } = arrayPrefix(graph, schema);
  const { min, max: upper } = arrayBounds(schema);
  const keyword = prefix === "items" ? undefined : itemsKeyword(schema);

  const tail =
    keyword && schema[keyword] !== undefined
      ? graph.child(node, keyword)
      : undefined;

  const max = tail?.value === false ? Math.min(upper, count) : upper;

  const at = (index: number) =>
    index >= count && keyword
      ? (tail ?? graph.child(node, keyword))
      : graph.child(node, prefix, index);

  return { at, count, min, max, tail };
}

const {
  openapi31,
  openapi32,
  draft2020,
  swaggerMethods,
  openapi30Methods,
  anchorPattern,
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

const legacy = {
  ...openapi31,
  jsonSchema2020: false,
  referenceDescriptions: false,
  declarations: "compatible" as const,
  uniqueTemplateExpressions: false,
  security: "names" as const,
  ignoreExplode: null,
  form: { multipartStyles: false, byItem: false, responses: false },
};

const swaggerProfile = freeze({
  ...legacy,
  version: "2.0",
  swagger: true,
  methods: swaggerMethods,
  parameterLocations: legacy.parameterLocations.filter(
    (key) => key !== "cookie"
  ),
});

const modern = {
  swagger: false,
  jsonSchema2020: true,
  referenceDescriptions: true,
};

const profiles = [
  { ...legacy, version: "3.0", swagger: false, methods: openapi30Methods },
  {
    ...legacy,
    ...modern,
    version: "3.1",
    security: "certificates" as const,
    form: { ...legacy.form, multipartStyles: true },
  },
  {
    ...openapi32,
    ...modern,
    version: "3.2",
    declarations: "strict" as const,
    uniqueTemplateExpressions: true,
    security: "references" as const,
    ignoreExplode: "deepObject",
    form: { multipartStyles: true, byItem: true, responses: true },
  },
];

const openApiProfiles = freeze(profiles);

export const encodingDefinitions = [
  ...new Set(profiles.map(({ encoding }) => encoding)),
];

export type Dialect = typeof swaggerProfile | (typeof openApiProfiles)[number];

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

export const schemaAnchor = new RegExp(anchorPattern, "u");

export const isResponseKey = (graph: Graph, key: string) =>
  key === "default" || new RegExp(graph.dialect.statusPattern, "u").test(key);

export const supportsMethod = (graph: Graph, method: string) =>
  graph.dialect.methods.includes(method);

export interface VirtualNode extends NodeRef {
  // A Swagger form groups independent parameter nodes, each with its own source URI.
  readonly children?: ReadonlyMap<string, VirtualNode>;
  // Keep authored constraints distinct from implicit parameter validation.
  readonly declaredSchema?: Raw;
  readonly discriminatorFields?: readonly string[];
}

export const supportsDefaultMapping = (graph: Graph, node: VirtualNode) =>
  (node.discriminatorFields ?? graph.dialect.schema.discriminator).includes(
    "defaultMapping"
  );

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

  const hasOpenApi = openapi !== undefined || components !== undefined;
  const hasSwagger = swagger !== undefined || definitions !== undefined;

  if (hasOpenApi && hasSwagger) {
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

const schemaDialects = [
  draft2020,
  ...openApiProfiles
    .filter(({ jsonSchema2020 }) => jsonSchema2020)
    .map(({ schema }) => schema),
];

export function schemaDialect(source: NodeRef) {
  const { value } = source;

  if (isString(value)) {
    const dialect = schemaDialects.find(({ ids }) => ids.includes(value));

    if (dialect) {
      return dialect;
    }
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

    yield* many(graph, graph.child(node, "webhooks"), "pathItems");
  }
}

export const checkDepth = (node: NodeRef) => {
  const { pointer } = node.location;

  if (
    pointer.length > maxSourceDepth &&
    pointer.split("/").length - 1 > maxSourceDepth
  ) {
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
      graph.dialect.declarations === "compatible" &&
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

const { positions } = openapi31;

const alternatives = positions.schemas.filter(([key]) =>
  ["allOf", "anyOf", "oneOf"].includes(key)
);

const allOf = positions.schemas.filter(([key]) => key === "allOf");

const propertyPositions = positions.schemas.filter(
  ([key]) => key === "properties" || key === "patternProperties"
);

const schemaPositions = {
  allOf,
  unconditional: allOf,
  // Visit fields constrained before an alternative is selected. In particular
  // an int64 confined to one branch cannot force the others to use bigint.
  projection: positions.schemas.filter(([key]) =>
    ["allOf", "properties", "patternProperties"].includes(key)
  ),
  alternatives,
  itemAnnotations: [
    ...alternatives,
    ...positions.schemas.filter(([key]) => key === "if"),
  ],
  annotations: [
    ...alternatives,
    ...positions.schemas.filter(([key]) =>
      ["if", "dependentSchemas"].includes(key)
    ),
  ],
  predicates: [
    ...alternatives,
    ...positions.schemas.filter(([key]) =>
      ["not", "if", "dependentSchemas"].includes(key)
    ),
  ],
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

function* conditionalProjections(
  graph: Graph,
  node: NodeRef,
  schema: Raw,
  match: Predicate<NodeRef>
) {
  const guard = graph.child(node, "if");
  const matches = match(guard);

  if (matches !== false && schema["then"] !== undefined) {
    const consequent = graph.child(node, "then");

    if (match(consequent) !== false) {
      yield guard;
      yield consequent;
    }
  }

  if (matches !== true && schema["else"] !== undefined) {
    yield graph.child(node, "else");
  }
}

type LayerMode = keyof typeof schemaPositions | "projectedDeclarations";

function layerTraversal(graph: Graph, mode: LayerMode) {
  const nested = mode === "projectedDeclarations";
  const traversal = nested ? "declarations" : mode;

  const scope =
    traversal === "declarations" && !graph.dialect.jsonSchema2020
      ? "alternatives"
      : traversal;

  const slots = nested
    ? [...schemaPositions[scope], ...propertyPositions]
    : schemaPositions[scope];

  return { scope, slots, traversal, nested };
}

export function* schemaLayers(
  graph: Graph,
  root: NodeRef | NodeRef[],
  mode: LayerMode,
  target?: (graph: Graph, node: NodeRef) => NodeRef,
  include?: Predicate<NodeRef>
) {
  const { scope, slots, traversal, nested } = layerTraversal(graph, mode);

  const required = scope === "unconditional" && graph.dialect.jsonSchema2020;

  const conditions =
    required ||
    ["declarations", "predicates", "itemAnnotations", "annotations"].includes(
      scope
    )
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
    for (const child of children(graph, { node, kind: "schemas" }, slots)) {
      queue.push({ node: child.node, parent: node });
    }

    if (scope === "projection" || nested) {
      const { prefix, count } = arrayPrefix(graph, schema);

      for (let index = 0; index < count; index += 1) {
        queue.push({ node: graph.child(node, prefix, index), parent: node });
      }

      // An unevaluated fallback on a separate conjunct has its own scope.
      // A sibling choice can still contribute annotations to a local one.
      for (const key of [fallbackKeyword(schema), itemsKeyword(schema)]) {
        if (isRecord(schema[key])) {
          queue.push({ node: graph.child(node, key), parent: node });
        }
      }
    }

    if (required) {
      enqueue(node, singleChoices(graph, node, schema));
    }

    if (
      scope === "alternatives" &&
      graph.dialect.jsonSchema2020 &&
      include &&
      schema["if"] !== undefined
    ) {
      enqueue(node, conditionalProjections(graph, node, schema, include));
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

    if (!isRecord(schema) || seen.has(node.id) || include?.(node) === false) {
      continue;
    }

    seen.add(node.id);
    const ref = schema["$ref"];

    if (isString(ref)) {
      const next = graph.resolve(node, ref);
      queue.push({ node: target ? target(graph, next) : next, parent: node });
    }

    if (graph.dialect.jsonSchema2020 || !isString(ref)) {
      yield { node, schema, parent };

      enqueueChildren(node, schema);
    } else if (
      traversal === "declarations" &&
      graph.dialect.swagger &&
      schema["x-nullable"] === true
    ) {
      yield { node, schema, parent };
    }
  }
}

const choices = schemaPositions.declarations.filter(([key]) => key !== "allOf");
const alternativesOnly = choices.filter(([key]) => key !== "dependentSchemas");

// A reference and its allOf siblings constrain the same value together.
// Keep each alternative separate so its annotations cannot hide a property
// in another alternative. A shared target can occur in several groups.
export function* declarationGroups(graph: Graph, roots: NodeRef[]) {
  const slots = graph.dialect.jsonSchema2020 ? choices : alternativesOnly;
  const conditions = new Map<string, boolean | null>();
  const pending = [roots];
  const seen = new Set(roots.map(({ id }) => id));

  function enqueue(node: NodeRef) {
    if (!seen.has(node.id)) {
      seen.add(node.id);
      pending.push([node]);
    }
  }

  for (const batch of pending) {
    const layers = [...schemaLayers(graph, batch, "allOf")];
    yield layers;

    for (const { node, schema } of layers) {
      for (const child of children(graph, { node, kind: "schemas" }, slots)) {
        enqueue(child.node);
      }

      if (graph.dialect.jsonSchema2020 && schema["if"] !== undefined) {
        enqueue(graph.child(node, "if"));

        for (const branch of conditionalBranches(
          graph,
          node,
          schema,
          conditions
        )) {
          enqueue(branch);
        }
      }
    }
  }
}

const allowsReference = (kind: Position["kind"]): kind is Section =>
  kind !== "root" &&
  kind !== "operation" &&
  kind !== "media" &&
  kind !== "encoding";

function roundedLiteral(
  value: JsonValue | undefined,
  digits?: string
): boolean {
  if (isNumber(value)) {
    return digits !== undefined && String(BigInt(value)) !== digits;
  }

  return (
    (Array.isArray(value) || isRecord(value)) &&
    Object.entries(value).some(([key, child]) =>
      roundedLiteral(child, integerDigits(value, key))
    )
  );
}

function checkLiterals(graph: Graph, { node, kind }: Position, data: Raw) {
  const parameter =
    graph.dialect.swagger && (kind === "parameters" || kind === "headers");

  if (kind !== "schemas" && !parameter) {
    return;
  }

  if (
    roundedLiteral(data["const"], integerDigits(data, "const")) ||
    roundedLiteral(data["enum"])
  ) {
    throw new GenerationError(
      "INPUT_SCHEMA",
      "An integer constant or enum member cannot be represented exactly as a JavaScript number.",
      node.location
    );
  }
}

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
    Object.hasOwn(data, dynamicRef)
  ) {
    const source = graph.child(node, dynamicRef);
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

  checkLiterals(graph, position, data);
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

    if (supportsDefaultMapping(graph, node)) {
      addMapping(graph.child(discriminator, "defaultMapping"));
    }
  }

  return edges;
}
