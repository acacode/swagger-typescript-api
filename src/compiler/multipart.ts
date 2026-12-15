import * as z from "zod/mini";

import { follow } from "../dialects/content.ts";
import {
  encoded,
  invalidMultipart as invalid,
  multipartEncoding,
} from "../dialects/encoding.ts";
import type { Part } from "../dialects/encoding.ts";
import { swaggerStyle } from "../dialects/parameters.ts";
import { fields, schemaLayers } from "../dialects/positions.ts";
import { evaluateSchema } from "../dialects/predicate.ts";
import { isNumber, isRecord, isString, list } from "../input/values.ts";
import { GenerationError } from "../ir.ts";
import type { ApiModel, Graph, Media, NodeRef, Raw } from "../ir.ts";
import {
  isJsonMediaType,
  matchesPart,
  matchingParts,
  mediaType,
} from "../runtime/fetch.ts";
import type {
  MultipartDescriptor,
  MultipartSequence,
} from "../runtime/fetch.ts";
import { propertyPatterns } from "./composition.ts";
import { fallbackKeyword } from "./containers.ts";
import { acceptsAll, finite, inferredType, literals } from "./literals.ts";

interface FormWire {
  kind: "form" | "part";
  binary: Set<string>;
  projected: Set<string>;
  children: Map<string, FormWire>;
  branches: Map<string, string>;
  inherited: string[];
  defaults: string;
  key: string;
}

type NestedForm = Media & { schema: NodeRef };

type MessageContext =
  | { request: true; forms: NestedForm[] }
  | { request: false; headers: NodeRef[] };

function formWire(projected: Set<string>): FormWire {
  return {
    kind: "form",
    binary: new Set(),
    children: new Map(),
    branches: new Map(),
    inherited: [],
    defaults: "",
    projected,
    key: "",
  };
}

export type Wire = FormWire | "raw" | "file" | "json" | "binary" | "opaque";

export function wireKey(wire: Wire) {
  return isString(wire) ? wire : wire.kind + wire.key;
}

export function filePart(wire: Wire, node: NodeRef) {
  return !isString(wire) && wire.kind === "part" && wire.binary.has(node.id);
}

export function childWire(wire: Wire, parent: NodeRef, child: NodeRef): Wire {
  if (wire === "json") {
    return wire;
  }

  if (!isString(wire)) {
    const nested = wire.children.get(child.id);

    if (nested) {
      return nested;
    }
  }

  const path = child.location.pointer.slice(parent.location.pointer.length);

  if (
    (wire === "binary" || wire === "file") &&
    (path.startsWith("/prefixItems/") || path === "/items")
  ) {
    return "json";
  }

  if (
    path.startsWith("/properties/") ||
    path.startsWith("/patternProperties/") ||
    path === "/additionalProperties" ||
    path === "/unevaluatedProperties"
  ) {
    return !isString(wire) && wire.kind === "form"
      ? { ...wire, kind: "part" }
      : "json";
  }

  return wire;
}

interface Layer {
  node: NodeRef;
  schema: Raw;
  parent?: NodeRef | undefined;
}

const explicitJson = Symbol("json");
const jsonTypes = new Set(["string", "number", "boolean", "object", "array"]);

interface FieldLayer extends Layer {
  types: string[];
}

const normalise = (type: string) => (type === "integer" ? "number" : type);

// Discard only types ruled out by the whole applicator, leaving undecided
// assertions to the generated validator. Integer and number share a codec.
function possibleType(graph: Graph, root: NodeRef, type: string) {
  return (
    evaluateSchema(graph, root, (schema) => {
      if (schema["type"] !== undefined) {
        const declared = inferredType(schema);

        if (!declared.some((name) => normalise(name) === type)) {
          return false;
        }

        if (Object.keys(schema).length === 1 && declared.includes(type)) {
          return true;
        }
      }

      const values = literals(schema);

      if (
        values &&
        !values.some(({ value }) => z.util.getParsedType(value) === type)
      ) {
        return false;
      }

      return acceptsAll(schema) ? true : null;
    }) !== false
  );
}

function narrowTypes(
  layers: FieldLayer[],
  possible: (type: string) => boolean
) {
  const options = new Set(layers.flatMap(({ types }) => types));

  if (options.size < 2) {
    return layers;
  }

  const allowed = new Set([...options].filter(possible));

  return layers.map((entry) => ({
    ...entry,
    types: entry.types.filter((type) => allowed.has(type)),
  }));
}

function fieldLayers(graph: Graph, roots: NodeRef[]): FieldLayer[] {
  const modern = graph.dialect.jsonSchema2020;

  return roots.flatMap((root) => {
    const entries = [...schemaLayers(graph, root, "declarations")];

    const bounded =
      modern &&
      entries.some(
        ({ schema }) =>
          schema["enum"] !== undefined || schema["const"] !== undefined
      );

    const members = bounded ? finite(graph, root) : undefined;

    const known = members && [
      ...new Set(members.map(({ value }) => z.util.getParsedType(value))),
    ];

    const layers = entries.map(({ node, schema, parent }) => {
      const types =
        known ??
        (modern
          ? literals(schema)?.map(({ value }) => z.util.getParsedType(value))
          : undefined) ??
        inferredType(schema).map(normalise);

      return { node, schema, parent, types };
    });

    return !modern || known
      ? layers
      : narrowTypes(layers, (type) => possibleType(graph, root, type));
  });
}

function fieldType(entries: FieldLayer[], json = false) {
  let type: string | typeof explicitJson | undefined;
  let nullable = false;

  for (const { node, types } of entries) {
    for (const member of types) {
      if (member === "null") {
        nullable = true;
        continue;
      }

      const next = json && jsonTypes.has(member) ? explicitJson : member;

      if (type !== undefined && type !== next) {
        invalid(
          node,
          "Multipart alternatives must share one field representation."
        );
      }

      type = next;
    }
  }

  return type ?? (nullable ? "null" : undefined);
}

function checkTransfer(graph: Graph, items: Layer[]) {
  for (const { node, schema } of items) {
    if (
      graph.dialect.jsonSchema2020
        ? schema["contentEncoding"] !== undefined
        : schema["format"] === "byte"
    ) {
      invalid(
        node,
        "Content-Transfer-Encoding is unsupported. Use a raw file part or a string inside JSON."
      );
    }
  }
}

const binaryString = (graph: Graph, parts: Layer[]) =>
  !graph.dialect.jsonSchema2020 &&
  parts.some(({ schema }) => schema["format"] === "binary");

function partType(
  graph: Graph,
  items: FieldLayer[],
  options: ReturnType<typeof multipartEncoding>
) {
  const contentType = options?.contentType;

  const json =
    contentType !== undefined &&
    isJsonMediaType(contentType) &&
    !binaryString(graph, items);

  return fieldType(items, json);
}

function representation(
  graph: Graph,
  parts: FieldLayer[],
  type: ReturnType<typeof fieldType>,
  source: NodeRef
): Part["kind"] {
  if (
    graph.dialect.jsonSchema2020 ||
    parts.some(({ types }) => types.includes("string"))
  ) {
    checkTransfer(graph, parts);
  }

  switch (type) {
    case "number":
    case "boolean": {
      return type;
    }

    case explicitJson:
    case "object":
    case "array":
    case "null": {
      return "json";
    }

    case "string": {
      return binaryString(graph, parts) ? "binary" : "string";
    }

    case undefined: {
      if (graph.dialect.jsonSchema2020) {
        return "binary";
      }

      return invalid(
        source,
        "Declare a multipart field type in Swagger 2.0 and OpenAPI 3.0."
      );
    }

    default: {
      return invalid(
        source,
        "Expected a standard multipart field type for this OpenAPI version."
      );
    }
  }
}

function literalItemTypes(schema: Raw): string[] | undefined {
  return literals(schema)?.flatMap(({ value }) =>
    Array.isArray(value) ? value.map((item) => z.util.getParsedType(item)) : []
  );
}

// A single incompatible item rules out its array branch. A compatible
// item alone cannot establish a match, in particular under oneOf or not.
function possibleItem(graph: Graph, root: NodeRef, type: string) {
  return (
    evaluateSchema(graph, root, (schema, node) => {
      if (literalItemTypes(schema)?.includes(type) === false) {
        return false;
      }

      if (
        schema["items"] === undefined ||
        schema["prefixItems"] !== undefined
      ) {
        return null;
      }

      const child = graph.child(node, "items");
      const members = finite(graph, child);

      const allowed = members
        ? members.some(({ value }) => z.util.getParsedType(value) === type)
        : possibleType(graph, child, type);

      return allowed ? null : false;
    }) !== false
  );
}

function partValues(graph: Graph, roots: NodeRef[], entries: FieldLayer[]) {
  const nodes: NodeRef[] = [];
  const hints: FieldLayer[] = [];

  for (const { node, schema, types } of entries) {
    if (!types.includes("array")) {
      continue;
    }

    if (schema["prefixItems"] !== undefined) {
      invalid(node, "Multipart arrays need a single item schema.");
    }

    nodes.push(graph.child(node, "items"));

    // Literal arrays can supply missing item types. The generated validator
    // still checks the complete array, including order.
    if (graph.dialect.jsonSchema2020) {
      const names = literalItemTypes(schema);

      if (names) {
        hints.push({ node, schema, types: names });
      }
    }
  }

  if (!nodes.length) {
    return { values: roots, items: entries, repeated: false };
  }

  let items = fieldLayers(graph, nodes);

  if (graph.dialect.jsonSchema2020) {
    checkTransfer(graph, entries);
    items = narrowTypes([...items, ...hints], (type) =>
      roots.some((root) => possibleItem(graph, root, type))
    );
  }

  return { values: nodes, items, repeated: true };
}

function swaggerArray(graph: Graph, node: NodeRef, part: Part): Part {
  const encoding = swaggerStyle(graph, node);

  if (encoding.explode) {
    return {
      ...part,
      ...(encoding.itemStyles && { itemStyles: encoding.itemStyles }),
    };
  }

  return { ...part, ...encoding };
}

// JSON Schema Core §10.3.2.3 excludes local declarations only. §11.3
// also excludes keys evaluated by successful branches at this location.
function fallback(graph: Graph, layer: Layer) {
  const { node, schema } = layer;

  if (schema["additionalProperties"] !== undefined) {
    return isRecord(schema["additionalProperties"])
      ? { child: graph.child(node, "additionalProperties"), scope: [layer] }
      : null;
  }

  if (
    !graph.dialect.jsonSchema2020 ||
    !isRecord(schema["unevaluatedProperties"])
  ) {
    return null;
  }

  const scope = [...schemaLayers(graph, node, "unconditional")];

  // A nested catch-all evaluates every remaining key, even if it is true.
  if (
    scope.some(
      ({ node: other, schema: value }) =>
        other.id !== node.id &&
        (value["additionalProperties"] !== undefined ||
          value["unevaluatedProperties"] !== undefined)
    )
  ) {
    return null;
  }

  return { child: graph.child(node, "unevaluatedProperties"), scope };
}

// A lone dictionary has no other declaration to supply its type. Keep
// its Blob projection in the validator and the generated TypeScript.
function canShareField(graph: Graph, layers: Layer[]) {
  let count = 0;

  for (const { node, schema } of layers) {
    count += Object.keys(fields(graph.child(node, "properties"))).length;
    count += Object.keys(fields(graph.child(node, "patternProperties"))).length;
    count += Number(isRecord(schema["additionalProperties"]));
    count += Number(isRecord(schema["unevaluatedProperties"]));

    if (count > 1) {
      return true;
    }
  }

  return false;
}

const hasConstraint = (node: NodeRef) => !acceptsAll(node.value);

const typedPart = ({ kind, repeated }: Part) =>
  kind !== "binary" || repeated === true;

function inheritedPart(
  type: ReturnType<typeof fieldType>,
  repeated: boolean,
  enclosing?: Part
) {
  return type === undefined && (!repeated || enclosing?.repeated === true)
    ? enclosing
    : undefined;
}

function dynamicFields(
  graph: Graph,
  declarations: Layer[],
  properties: Map<string, NodeRef[]>,
  field: (nodes: NodeRef[]) => Part,
  remaining?: NodeRef[]
) {
  const patterns = (node: NodeRef) =>
    graph.dialect.jsonSchema2020
      ? propertyPatterns(graph, node).flatMap(({ pattern, child }) =>
          pattern ? [{ pattern: pattern.source, child }] : []
        )
      : [];

  const additional: NodeRef[] = [];

  type Selector = Parameters<typeof matchesPart>[0];

  const rules: (Part & Selector)[] = [];

  function add(child: NodeRef, selector: Selector, names?: Set<string>) {
    // Fixed names can be resolved before applying their Encoding Objects.
    for (const [name, roots] of properties) {
      if (names?.has(name) !== true && matchesPart(selector, name)) {
        roots.push(child);
      }
    }

    if ("except" in selector && !selector.except.length) {
      additional.push(child);
    } else {
      rules.push({ ...selector, ...field([child]) });
    }
  }

  for (const layer of declarations) {
    const local = patterns(layer.node);

    for (const { pattern, child } of local) {
      if (isRecord(child.value)) {
        add(child, { pattern });
      }
    }

    const extra = fallback(graph, layer);

    if (extra) {
      // When an applicator is present, only validation can tell which keys
      // reached unevaluatedProperties in this particular submission.
      if (
        remaining &&
        layer.schema["additionalProperties"] === undefined &&
        fallbackKeyword(layer.schema) !== "unevaluatedProperties"
      ) {
        remaining.push(extra.child);
        continue;
      }

      const names = new Set(
        extra.scope.flatMap(({ node }) =>
          Object.keys(fields(graph.child(node, "properties")))
        )
      );

      const except = extra.scope.flatMap(({ node }) =>
        (node.id === layer.node.id ? local : patterns(node)).map(
          ({ pattern }) => pattern
        )
      );

      add(extra.child, { except }, names);
    }
  }

  return {
    ...(additional.length && { additional: field(additional) }),
    ...(rules.length && { rules }),
  };
}

// Form constraints that apply together can be compiled as one set of fields.
// Keep the remaining choices separate until the caller supplies the form.
function formScopes(graph: Graph, layers: Layer[]) {
  const grouped = new Set<string>();
  const scopes = [];

  for (const { node, parent } of layers) {
    if (grouped.has(node.id)) {
      continue;
    }

    const scope = [...schemaLayers(graph, node, "unconditional")];

    for (const layer of scope) {
      grouped.add(layer.node.id);
    }

    scopes.push({ node, parent, layers: scope });
  }

  return scopes;
}

type Defaults = ReadonlyMap<string, Part>;

interface FormContext {
  wire: FormWire;
  descriptor: MultipartDescriptor;
  layers: Layer[];
  inherited: Defaults;
}

function enclosingParts(context: FormContext, names: string[]) {
  const parts = new Map<string, Part>();

  for (const name of names) {
    const part =
      [...matchingParts(context.descriptor, name)].find(typedPart) ??
      context.inherited.get(name);

    if (part) {
      parts.set(name, part);
    }
  }

  return parts;
}

function rememberRole(wire: FormWire, roots: NodeRef[], part: Part) {
  if (part.deferred !== true) {
    // Boolean schemas have a declaration site but no object layer.
    for (const node of roots) {
      wire.inherited.push(JSON.stringify([node.id, part.kind, part.repeated]));
    }
  }
}

type Choice = ReturnType<typeof formScopes>[number];

function childScopes(graph: Graph, choices: Choice[]) {
  const children = new Map<string, Choice[]>();
  const parents = new Map<string, Set<string>>();
  const names = new Map<string, Set<string>>();
  const pending: [string, string][] = [];

  for (const choice of choices) {
    if (!choice.parent) {
      continue;
    }

    const owner = choice.parent.id;
    const siblings = children.get(owner) ?? [];
    siblings.push(choice);
    children.set(owner, siblings);

    for (const { node } of choice.layers) {
      const enclosing = parents.get(node.id) ?? new Set<string>();
      parents.set(node.id, enclosing.add(owner));

      for (const name of Object.keys(fields(graph.child(node, "properties")))) {
        pending.push([owner, name]);
      }
    }
  }

  // Only fields declared below a choice can consume an inherited type.
  // Propagate each name once per schema, including through shared cycles.
  for (const [id, name] of pending) {
    const used = names.get(id) ?? new Set<string>();

    if (used.has(name)) {
      continue;
    }

    names.set(id, used.add(name));

    for (const parent of parents.get(id) ?? []) {
      pending.push([parent, name]);
    }
  }

  return { children, names };
}

// A reference can introduce the same conditional under different field
// declarations. Reuse it exactly when the available defaults agree.
function scopedForms(
  graph: Graph,
  root: FormContext,
  choices: Choice[],
  scope: (
    layers: Layer[],
    wire: FormWire,
    inherited: Defaults
  ) => MultipartDescriptor,
  mark: (
    wire: FormWire,
    node: NodeRef,
    descriptor: MultipartDescriptor
  ) => MultipartDescriptor & { id: string }
) {
  const { children, names } = childScopes(graph, choices);
  const compiled = new Map<string, FormWire>();
  const variants = [];
  const queue = [root];

  for (const context of queue) {
    const nested = context.layers.flatMap(
      ({ node }) => children.get(node.id) ?? []
    );

    if (!nested.length) {
      continue;
    }

    const relevant = new Set(
      context.layers.flatMap(({ node }) => [...(names.get(node.id) ?? [])])
    );

    const inherited = enclosingParts(context, [...relevant].toSorted());
    const defaults = inherited.size ? JSON.stringify([...inherited]) : "";
    context.wire.defaults = defaults;

    for (const { node, layers } of nested) {
      const key = JSON.stringify([node.id, defaults]);
      const existing = compiled.get(key);
      const wire = existing ?? formWire(root.wire.projected);
      context.wire.children.set(node.id, wire);

      if (!existing) {
        compiled.set(key, wire);
        const descriptor = scope(layers, wire, inherited);
        variants.push(mark(wire, node, descriptor));
        queue.push({ layers, wire, descriptor, inherited });
      }
    }
  }

  return variants;
}

type Encoding = ReturnType<typeof multipartEncoding>;

// A rule may apply to an encoded name only for some submissions. Keep
// unsupported combinations local to that match, including catch-all rules.
function encodedMatch(
  options: Encoding,
  { kind, repeated, deferred }: Part
): Part {
  const part = {
    kind,
    ...(repeated === true && { repeated }),
    ...(deferred === true && { deferred }),
  };

  try {
    return encoded(options, part);
  } catch (error) {
    if (error instanceof GenerationError) {
      return { ...part, unsupported: true };
    }

    throw error;
  }
}

function projectFiles(wire: FormWire, values: NodeRef[], layers: Layer[]) {
  for (const { node } of layers) {
    wire.projected.add(node.id);
  }

  for (const node of values) {
    wire.binary.add(node.id);
  }
}

// A cycle through a reference reuses a scope already visited in this walk.
function* allWires(roots: Iterable<FormWire>) {
  const queue = new Set(roots);

  for (const wire of queue) {
    yield wire;

    for (const child of wire.children.values()) {
      queue.add(child);
    }
  }
}

// Keep projection identities independent of traversal order.
function projectionKeys(wires: Map<Media, FormWire>, typed: Set<string>) {
  for (const wire of allWires(wires.values())) {
    const files = [...wire.binary].filter((id) => typed.has(id)).toSorted();

    if (files.length || wire.inherited.length || wire.defaults) {
      wire.key = JSON.stringify([
        files,
        wire.inherited.toSorted(),
        wire.defaults,
      ]);
    }
  }
}

function requestHeader(
  graph: Graph,
  header: NodeRef,
  schema: NodeRef,
  required: boolean
) {
  const members = finite(graph, schema);
  const value = members?.length === 1 ? members[0]?.value : undefined;

  if (!isString(value)) {
    if (required) {
      invalid(
        header,
        "A required multipart request header needs a fixed string value."
      );
    }

    return null;
  }

  if (/[^\u0020-\u007E]/u.test(value) || value !== value.trim()) {
    invalid(
      schema,
      "A MIME header value must be printable ASCII without surrounding whitespace."
    );
  }

  return value;
}

function partHeaders(
  graph: Graph,
  entry: NodeRef,
  schemas: NodeRef[] | undefined
): Pick<Part, "headers"> {
  const headers = graph.child(entry, "headers");
  const result: NonNullable<Part["headers"]>[number][] = [];
  const seen = new Set<string>();

  for (const name of Object.keys(fields(headers))) {
    const key = name.toLowerCase();

    if (key === "content-type") {
      continue;
    }

    const origin = graph.child(headers, name);

    if (
      !/^content-[\da-z!#$%&'*+.^_\u0060|~-]+$/u.test(key) ||
      /[^\u0020-\u007E]/u.test(name) ||
      key === "content-transfer-encoding" ||
      seen.has(key)
    ) {
      invalid(origin, "Expected a unique supported MIME Content-* header.");
    }

    seen.add(key);
    const header = follow(graph, origin, "headers").node;
    const schema = graph.child(header, "schema");
    const required = fields(header)["required"] === true;

    if (schema.value === undefined || fields(header)["content"] !== undefined) {
      invalid(header, "A multipart header needs a string schema.");
    }

    if (schemas) {
      const type = fieldType(fieldLayers(graph, [schema]));

      if (type !== undefined && type !== "string") {
        invalid(schema, "Multipart response headers must use string schemas.");
      }

      const index = schemas.length;
      schemas.push(schema);
      result.push({ name: key, required, index });
    } else {
      const value = requestHeader(graph, header, schema, required);

      if (value !== null) {
        result.push({ name, value });
      }
    }
  }

  return result.length ? { headers: result } : {};
}

export function translateMultipart({ graph, operations }: ApiModel) {
  const descriptors = new Map<Media, MultipartDescriptor | MultipartSequence>();
  const headerSchemas = new Map<Media, NodeRef[]>();
  const nestedForms = new Map<Media, NestedForm[]>();
  const branches = new Map<string, string>();
  const wires = new Map<Media, FormWire>();
  const typed = new Set<string>();
  let usesMultipartParser = false;

  function requireTyped(wire: FormWire, nodes: NodeRef[]) {
    // Only dictionaries in this scope can overlap a named field.
    for (const node of nodes) {
      if (wire.binary.has(node.id)) {
        invalid(node, "A raw multipart dictionary also matches a typed field.");
      }

      typed.add(node.id);
    }
  }

  function mark(
    wire: FormWire,
    node: NodeRef,
    descriptor: MultipartDescriptor
  ) {
    const key = JSON.stringify([node.id, wire.inherited.toSorted()]);
    const id = branches.get(key) ?? String(branches.size);
    branches.set(key, id);
    wire.branches.set(node.id, id);

    return { id, ...descriptor };
  }

  type Nest = (
    options: Extract<Encoding, { nested: NodeRef }>,
    roots: NodeRef[],
    wire: FormWire,
    enclosing: Layer[]
  ) => Part;

  function addForm(
    media: Media,
    root: NodeRef,
    request: boolean,
    nestedPart: Nest
  ) {
    const declarations = fieldLayers(graph, [root]);
    const { encoding } = media;
    const encodings = new Map<string, Encoding>();

    if (fieldType(declarations) !== "object") {
      invalid(root, "A multipart form needs an object schema.");
    }

    if (encoding && encoding.value !== undefined) {
      if (!isRecord(encoding.value)) {
        invalid(encoding, "Expected a map of multipart encodings.");
      }

      const names = new Set(
        declarations.flatMap(({ node }) =>
          Object.keys(fields(graph.child(node, "properties")))
        )
      );

      for (const key of Object.keys(fields(encoding))) {
        const entry = graph.child(encoding, key);

        if (!names.has(key)) {
          invalid(entry, "A multipart encoding must name a declared property.");
        }

        const options = multipartEncoding(graph, entry);

        if (options) {
          encodings.set(key, options);
        }
      }
    }

    const projected = new Set<string>();

    const needsJson = (type: ReturnType<typeof fieldType>) =>
      (type === "array" && !graph.dialect.extended) || type === "null";

    function field(
      wire: FormWire,
      roots: NodeRef[],
      options: Encoding = null,
      inherited?: Part
    ): Part {
      const fieldsOfValue = fieldLayers(graph, roots);

      const { values, items, repeated } = partValues(
        graph,
        roots,
        fieldsOfValue
      );

      // All branches must agree on repetition before choosing a part encoding.
      if (repeated) {
        fieldType(fieldsOfValue);
        requireTyped(wire, roots);
      }

      if (options && "nested" in options) {
        const part = nestedPart(options, values, wire, [
          ...declarations,
          ...fieldsOfValue,
        ]);

        return repeated ? { ...part, repeated } : part;
      }

      const type = partType(graph, items, options);
      const source = items[0]?.node ?? root;
      const kind = representation(graph, items, type, source);
      const part: Part = { kind, ...(repeated && { repeated }) };

      const context = inheritedPart(type, repeated, inherited);

      if (context) {
        requireTyped(wire, values);
        rememberRole(wire, roots, context);

        return encoded(options, context);
      }

      if (kind !== "binary") {
        requireTyped(wire, values);
      } else if (graph.dialect.jsonSchema2020) {
        projectFiles(wire, values, [
          ...declarations,
          ...fieldsOfValue,
          ...items,
        ]);
      }

      if (graph.dialect.swagger && repeated) {
        return request
          ? swaggerArray(graph, fieldsOfValue[0]?.node ?? root, part)
          : part;
      }

      const result = encoded(options, part, !request);

      if (request && needsJson(type) && result.contentTypes === undefined) {
        invalid(
          source,
          "Declare application/json for a null-only field or a nested array."
        );
      }

      return result;
    }

    const scoped = request && graph.dialect.jsonSchema2020;
    const shared = scoped && canShareField(graph, declarations);
    const fallbacks: (MultipartDescriptor & { id: string })[] = [];

    function scope(
      layers: Layer[],
      wire: FormWire,
      inherited: Defaults
    ): MultipartDescriptor {
      const remaining: NodeRef[] | undefined = scoped ? [] : undefined;

      // An untyped limit can apply to several differently typed names.
      // Decide whether a raw file is needed once the matching rules are known.
      const dictionary = (nodes: NodeRef[]) => {
        const defer = shared && nodes.some(hasConstraint);

        return field(
          wire,
          nodes,
          undefined,
          defer ? { kind: "binary", deferred: true } : undefined
        );
      };

      const properties = new Map<string, NodeRef[]>();

      for (const { node } of layers) {
        const names = fields(graph.child(node, "properties"));

        for (const name of Object.keys(names)) {
          const nodes = properties.get(name) ?? [];
          nodes.push(graph.child(node, "properties", name));
          properties.set(name, nodes);
        }
      }

      const dynamic = dynamicFields(
        graph,
        layers,
        properties,
        dictionary,
        remaining
      );

      for (const child of remaining ?? []) {
        fallbacks.push(
          mark(wire, child, { fields: {}, additional: dictionary([child]) })
        );
      }

      const declared = [...properties].map(([name, roots]) => {
        const context = inherited.get(name);

        return [
          name,
          field(wire, roots, encodings.get(name), context),
        ] as const;
      });

      return { fields: Object.fromEntries(declared), ...dynamic };
    }

    const [fixed, ...choices] = scoped ? formScopes(graph, declarations) : [];
    const rootWire = formWire(projected);
    const layers = fixed?.layers ?? declarations;
    const inherited = new Map<string, Part>();
    const base = scope(layers, rootWire, inherited);

    const variants = scopedForms(
      graph,
      { descriptor: base, wire: rootWire, layers, inherited },
      choices,
      scope,
      mark
    );

    variants.push(...fallbacks);

    if (!variants.length) {
      return { descriptor: base, wire: rootWire };
    }

    // A referenced form can also be used as JSON. Only the form validator
    // needs to identify successful alternatives for multipart submission.
    for (const { node } of declarations) {
      projected.add(node.id);
    }

    function applyEncodings<T extends MultipartDescriptor>(descriptor: T) {
      if (!encodings.size || !(descriptor.additional || descriptor.rules)) {
        return descriptor;
      }

      const overrides: [string, Part[]][] = [];

      for (const [name, options] of encodings) {
        if (Object.hasOwn(descriptor.fields, name)) {
          continue;
        }

        const matches = [...matchingParts(descriptor, name)];

        if (matches.length) {
          overrides.push([
            name,
            matches.map((part) => encodedMatch(options, part)),
          ]);
        }
      }

      return overrides.length
        ? { ...descriptor, overrides: Object.fromEntries(overrides) }
        : descriptor;
    }

    return {
      descriptor: {
        ...applyEncodings(base),
        branches: variants.map(applyEncodings),
      },
      wire: rootWire,
    };
  }

  function formItem(declarations: FieldLayer[], source: NodeRef) {
    const properties = new Map<string, NodeRef[]>();

    for (const { node } of declarations) {
      for (const key of Object.keys(fields(graph.child(node, "properties")))) {
        const siblings = properties.get(key) ?? [];
        siblings.push(graph.child(node, "properties", key));
        properties.set(key, siblings);
      }
    }

    const [property] = properties;

    if (!property || properties.size !== 1) {
      invalid(
        source,
        "Each ordered form-data item needs one declared property."
      );
    }

    const [name, roots] = property;

    if (/[\p{Control}\p{Surrogate}]/u.test(name)) {
      invalid(roots[0] ?? source, "Invalid multipart field name.");
    }

    return property;
  }

  function orderedParts(
    media: Media,
    entry: NodeRef,
    layers: FieldLayer[],
    wire: FormWire,
    nestedPart: Nest,
    headers: NodeRef[] | undefined
  ): MultipartSequence {
    const form = mediaType(media.type) === "multipart/form-data";
    const { prefixEncoding, encoding } = fields(entry);

    if (encoding !== undefined) {
      invalid(
        graph.child(entry, "encoding"),
        "Ordered multipart messages use prefixEncoding or itemEncoding."
      );
    }

    if (prefixEncoding !== undefined && !Array.isArray(prefixEncoding)) {
      invalid(
        graph.child(entry, "prefixEncoding"),
        "Expected an array of multipart encodings."
      );
    }

    const prefixes = list(prefixEncoding);
    let count = prefixes.length;
    let max = Infinity;

    for (const { schema } of layers) {
      count = Math.max(count, list(schema["prefixItems"]).length);
    }

    if (media.schema) {
      for (const { schema } of schemaLayers(
        graph,
        media.schema,
        "unconditional"
      )) {
        if (schema["items"] === false) {
          max = Math.min(max, list(schema["prefixItems"]).length);
        }

        if (isNumber(schema["maxItems"])) {
          max = Math.min(max, schema["maxItems"]);
        }
      }
    }

    const projections = new Map<string, string>();

    function checkProjection(roots: NodeRef[], kind: Part["kind"]) {
      for (const root of roots) {
        const child =
          kind === "multipart" ? wire.children.get(root.id) : undefined;

        const files = kind === "binary" ? [root.id] : [];

        if (child && child !== wire) {
          for (const nested of allWires([child])) {
            files.push(...nested.binary);
          }
        }

        const key = JSON.stringify(files.toSorted());
        const prior = projections.get(root.id);

        if (prior !== undefined && prior !== key) {
          invalid(
            root,
            "A shared item schema has incompatible binary fields. Use separate schemas under prefixItems."
          );
        }

        projections.set(root.id, key);
      }
    }

    function positionSchemas(index: number) {
      const values: NodeRef[] = [];

      for (const { node, schema } of layers) {
        if (index < list(schema["prefixItems"]).length) {
          values.push(graph.child(node, "prefixItems", index));
        } else if (
          schema["items"] !== undefined ||
          inferredType(schema).includes("array")
        ) {
          values.push(graph.child(node, "items"));
        }
      }

      // An empty itemSchema adds no constraint to a declared position.
      // Projecting it as binary in the tail would narrow every prefix item.
      if (
        media.itemSchema &&
        (!values.length || !acceptsAll(media.itemSchema.value))
      ) {
        values.push(media.itemSchema);
      }

      return values;
    }

    function position(index: number): Part {
      const values = positionSchemas(index);

      const source =
        index < prefixes.length
          ? graph.child(entry, "prefixEncoding", index)
          : graph.child(entry, "itemEncoding");

      const options = multipartEncoding(graph, source, form);
      const metadata = form ? {} : partHeaders(graph, source, headers);
      const declarations = fieldLayers(graph, values);
      let name: string | undefined;
      let roots = values;

      if (form) {
        [name, roots] = formItem(declarations, values[0] ?? source);

        for (const root of roots) {
          wire.children.set(root.id, wire);
        }
      }

      if (options && "nested" in options) {
        const part = nestedPart(options, roots, wire, [
          ...layers,
          ...declarations,
        ]);

        checkProjection(roots, part.kind);

        return { ...part, ...metadata, ...(name !== undefined && { name }) };
      }

      const items = form ? fieldLayers(graph, roots) : declarations;
      const type = partType(graph, items, options);
      const kind = representation(graph, items, type, source);

      checkProjection(roots, kind);

      if (kind === "json" && options && "style" in options) {
        const [key = "style"] = Object.keys(options.style);
        invalid(
          graph.child(source, key),
          "A styled object or array cannot occupy one form-data position."
        );
      }

      if (kind === "binary") {
        projectFiles(wire, roots, [...layers, ...declarations, ...items]);
      } else {
        requireTyped(wire, roots);
      }

      return encoded(options, {
        kind,
        ...metadata,
        ...(name !== undefined && { name }),
      });
    }

    const prefix = [];

    for (let index = 0; index < count && index < max; index += 1) {
      prefix.push(position(index));
    }

    return { prefix, ...(count < max && { tail: position(count) }) };
  }

  function compileMessage(
    media: Media,
    context: MessageContext,
    depth: number
  ):
    | { wire: FormWire; descriptor: MultipartDescriptor | MultipartSequence }
    | undefined {
    function nestedPart(
      options: Extract<Encoding, { nested: NodeRef }>,
      roots: NodeRef[],
      wire: FormWire,
      enclosing: Layer[]
    ): Part {
      const { nested: entry } = options;

      if (depth >= 8) {
        invalid(
          entry,
          "Multipart encodings support up to eight nested messages."
        );
      }

      const candidates = roots.filter(
        (node) => node.value !== undefined && !acceptsAll(node.value)
      );

      const [schema] = candidates;

      if (!schema || candidates.length > 1) {
        invalid(
          entry,
          "A nested multipart message needs a single object or array schema."
        );
      }

      const type = options.contentType;

      const child = {
        type,
        multipart: entry,
        schema,
        encoding: graph.child(entry, "encoding"),
      };

      const nested = compileMessage(child, context, depth + 1);

      if (!nested) {
        invalid(entry, "Expected a nested multipart message.");
      }

      for (const { node } of enclosing) {
        wire.projected.add(node.id);
      }

      wire.inherited.push(JSON.stringify([schema.id, entry.id]));
      wire.children.set(schema.id, nested.wire);

      // Each occurrence needs its own evaluation, even when one schema
      // supplies several positions or repeated forms.
      let { descriptor } = nested;

      if (context.request && "branches" in descriptor) {
        wires.set(child, nested.wire);
        descriptor = { ...descriptor, scope: context.forms.length };
        context.forms.push(child);
      }

      return {
        kind: "multipart",
        nested: descriptor,
        contentTypes: [type],
      };
    }

    const { schema, multipart } = media;
    const form = mediaType(media.type) === "multipart/form-data";

    if (multipart) {
      const layers = schema ? fieldLayers(graph, [schema]) : [];
      const type = fieldType(layers);

      if (!form || media.itemSchema || type === "array") {
        if (type !== undefined && type !== "array") {
          invalid(
            schema ?? multipart,
            "An ordered multipart schema must describe an array."
          );
        }

        const wire = formWire(new Set());
        wire.kind = "part";
        wire.defaults = multipart.id;

        const descriptor = orderedParts(
          media,
          multipart,
          layers,
          wire,
          nestedPart,
          context.request ? undefined : context.headers
        );

        return { wire, descriptor };
      }

      for (const key of ["prefixEncoding", "itemEncoding"]) {
        if (fields(multipart)[key] !== undefined) {
          invalid(
            graph.child(multipart, key),
            "Positional multipart encodings require an array."
          );
        }
      }
    }

    return form && schema
      ? addForm(media, schema, context.request, nestedPart)
      : undefined;
  }

  function add(media: Media, request: boolean) {
    const context: MessageContext = request
      ? { request, forms: [] }
      : { request, headers: [] };

    const result = compileMessage(media, context, 0);

    if (context.request && context.forms.length) {
      nestedForms.set(media, context.forms);
    }

    if (!context.request && context.headers.length) {
      headerSchemas.set(media, context.headers);
    }

    if (result) {
      wires.set(media, result.wire);
      descriptors.set(media, result.descriptor);
      usesMultipartParser ||= !request;
    }
  }

  for (const op of operations) {
    for (const media of op.body?.content ?? []) {
      add(media, true);
    }

    for (const response of op.responses) {
      for (const media of response.content) {
        add(media, false);
      }
    }
  }

  projectionKeys(wires, typed);

  return {
    descriptors,
    wires,
    headerSchemas,
    nestedForms,
    usesMultipartParser,
  };
}
