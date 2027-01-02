import * as z from "zod/mini";

import {
  binaryTextConstraints,
  binaryUpload,
  follow,
} from "../dialects/content.ts";
import {
  encoded,
  invalidMultipart as invalid,
  multipartEncoding,
} from "../dialects/encoding.ts";
import type { Part } from "../dialects/encoding.ts";
import { swaggerStyle } from "../dialects/parameters.ts";
import {
  arrayPositions,
  declarationGroups,
  fields,
  schemaLayers,
  fallbackKeyword,
} from "../dialects/positions.ts";
import {
  constantMatch,
  evaluateSchema,
  kindAnalysis,
  possibleType,
  typesOf,
} from "../dialects/predicate.ts";
import { isRecord, isString, list } from "../input/values.ts";
import { GenerationError } from "../ir.ts";
import type {
  ApiModel,
  Graph,
  Media,
  MultipartMedia,
  NodeRef,
  Raw,
} from "../ir.ts";
import {
  isJsonMediaType,
  isTextPart,
  matchingParts,
  mediaType,
} from "../runtime/media.ts";
import {
  multipartContentKind,
  validMultipartName,
} from "../runtime/request.ts";
import type {
  MultipartDescriptor,
  MultipartSequence,
} from "../runtime/types.ts";
import { hasUntypedContainer, propertyPatterns } from "./composition.ts";
import {
  fieldLayers,
  narrowTypes,
  positionSchemas,
  dynamicFields,
  formProperties,
  formScopes,
  responseForm,
} from "./form-fields.ts";
import type { FieldLayer, FormScope, Layer } from "./form-fields.ts";
import { finite, literals } from "./literals.ts";
import { binaryFormat } from "./scalars.ts";

type FileWire = "file" | "binary" | "mixed" | "legacyFile";

interface FormWire {
  kind: "form" | "part";
  binary: Map<string, FileWire>;
  projected: Set<string>;
  children: Map<string, FormWire>;
  branches: Map<string, string>;
  inherited: string[];
  defaults: string;
  key: string;
}

type NestedForm = MultipartMedia & { schema: NodeRef };

type MediaContext =
  | { request: true; forms: { media: NestedForm; wire: FormWire }[] }
  | { request: false; headers: NodeRef[] };

function formWire(projected: Set<string>): FormWire {
  return {
    kind: "form",
    binary: new Map(),
    children: new Map(),
    branches: new Map(),
    inherited: [],
    defaults: "",
    projected,
    key: "",
  };
}

export type Wire =
  | FormWire
  | "raw"
  | FileWire
  | "json"
  | "predicate"
  | "opaque";

export const mixedWire = (wire: Wire) =>
  wire === "mixed" || wire === "predicate";

export function wireKey(wire: Wire) {
  return isString(wire) ? wire : wire.kind + wire.key;
}

export function filePart(wire: Wire, node: NodeRef) {
  if (wire === "raw") {
    return { wire: "file", base: "Blob" } as const;
  }

  const part =
    !isString(wire) && wire.kind === "part"
      ? wire.binary.get(node.id)
      : undefined;

  const mode = wire === "legacyFile" ? wire : part;

  if (!mode) {
    return null;
  }

  // Even a required file can have an inner oneOf with a plain text arm.
  return {
    wire: mode === "legacyFile" ? "mixed" : mode,
    base: mode === "mixed" ? "unknown" : "Blob",
  } as const;
}

function binaryPart(graph: Graph, { contentEncoding, format }: Raw) {
  if (graph.dialect.jsonSchema2020) {
    return contentEncoding === "binary";
  }

  return graph.dialect.swagger ? format === "binary" : binaryFormat(format);
}

const binaryString = (graph: Graph, parts: Layer[]) =>
  parts.find(({ schema }) => binaryPart(graph, schema));

// An allOf applies the format to the whole string. A format inside a
// choice only applies to that branch, so keep the enclosing string mixed.
function legacyFileWire(graph: Graph, values: NodeRef[]) {
  const groups = declarationGroups(graph, values);
  const root = groups.next().value;

  if (root && binaryString(graph, root)) {
    const strings = root.filter(({ schema }) => schema["type"] === "string");

    // A directly formatted string already projects to Blob.
    if (
      !strings.length ||
      strings.some(({ schema }) => !binaryFormat(schema["format"]))
    ) {
      return "legacyFile";
    }
  }

  return groups.some((layers) => binaryString(graph, layers))
    ? "mixed"
    : "json";
}

export function childWire(
  graph: Graph,
  wire: Wire,
  parent: NodeRef,
  child: NodeRef
): Wire {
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
  const file = wire === "binary" || wire === "file" || mixedWire(wire);

  if (wire === "mixed") {
    if (path === "/if" || path === "/not") {
      return "predicate";
    }

    if (/^\/(?:anyOf|oneOf|then|else)\b/u.test(path)) {
      return graph.dialect.jsonSchema2020
        ? binaryUpload(graph, child)
        : legacyFileWire(graph, [child]);
    }
  }

  if (file && (path.startsWith("/prefixItems/") || path === "/items")) {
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

const explicitJson = Symbol("json");
const jsonTypes = new Set(["string", "number", "boolean", "object", "array"]);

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

// RFC 2045 §6.2 defines binary as an identity transfer. RFC 7578 §4.7
// discourages sending a Content-Transfer-Encoding header over HTTP.
function checkTransfer(graph: Graph, items: Layer[], binary = false) {
  for (const { node, schema } of items) {
    if (
      graph.dialect.jsonSchema2020
        ? schema["contentEncoding"] !== undefined &&
          !(binary && schema["contentEncoding"] === "binary")
        : schema["format"] === "byte"
    ) {
      invalid(
        node,
        "Content-Transfer-Encoding is unsupported. Use a raw file part or a string inside JSON."
      );
    }
  }
}

type PartStep =
  | "items"
  | { index: number }
  | { name: string }
  | { additional: true };

function partNodes(graph: Graph, { node, schema }: Layer, step: PartStep) {
  if (step === "items") {
    return [graph.child(node, step)];
  }

  if ("index" in step) {
    return [arrayPositions(graph, node, schema).at(step.index)];
  }

  if ("additional" in step) {
    return [graph.child(node, "additionalProperties")];
  }

  const declared = graph.child(node, "properties", step.name);

  const matches = propertyPatterns(graph, node).flatMap(({ pattern, child }) =>
    pattern?.test(step.name) === true ? [child] : []
  );

  if (declared.value !== undefined) {
    matches.push(declared);
  }

  return matches.length
    ? matches
    : [graph.child(node, fallbackKeyword(schema))];
}

// A binary annotation in one array alternative says nothing about its
// siblings. Start at the field before descending into the item or position.
function requiresBinary(
  graph: Graph,
  roots: NodeRef[],
  [step, ...rest]: PartStep[]
) {
  const known = new Map<string, boolean>();
  const minUnvisitedChoices = graph.dialect.jsonSchema2020 ? 2 : 1;

  function required(root: NodeRef): boolean {
    const cached = known.get(root.id);

    if (cached !== undefined) {
      return cached;
    }

    known.set(root.id, false);

    const result = schemaLayers(graph, root, "unconditional").some((layer) => {
      const { node, schema } = layer;

      const binary =
        step === undefined
          ? binaryPart(graph, schema)
          : requiresBinary(graph, partNodes(graph, layer, step), rest);

      if (binary) {
        return true;
      }

      for (const key of ["oneOf", "anyOf"]) {
        const choices = list(schema[key]);

        if (
          choices.length >= minUnvisitedChoices &&
          choices.every((_, i) => required(graph.child(node, key, i)))
        ) {
          return true;
        }
      }

      return (
        schema["if"] !== undefined &&
        required(graph.child(node, "then")) &&
        required(graph.child(node, "else"))
      );
    });

    known.set(root.id, result);

    return result;
  }

  return roots.some(required);
}

function* assertionLayers(graph: Graph, roots: NodeRef[], scalar = false) {
  const assertions = scalar ? binaryTextConstraints : ["enum", "const"];

  const pending: { root: NodeRef; guard?: string }[] = roots.map((root) => ({
    root,
  }));

  const seen = new Set<string>();

  for (const { root, guard } of pending) {
    for (const layer of schemaLayers(graph, root, "declarations")) {
      if (!seen.has(layer.node.id)) {
        if (assertions.some((key) => layer.schema[key] !== undefined)) {
          invalid(layer.node, "A binary part cannot enforce text constraints.");
        }

        seen.add(layer.node.id);
        yield { ...layer, guard };

        for (const key of ["if", "not"]) {
          if (isRecord(layer.schema[key])) {
            pending.push({
              root: graph.child(layer.node, key),
              guard: guard ?? layer.node.id,
            });
          }
        }
      }
    }
  }
}

function checkBinaryValue(
  graph: Graph,
  wire: FormWire,
  root: NodeRef,
  project: boolean
) {
  for (const { node, schema } of assertionLayers(graph, [root], true)) {
    if (hasUntypedContainer(schema)) {
      invalid(
        node,
        "A binary part cannot enforce an untyped container predicate."
      );
    }

    if (wire.binary.has(root.id) || !typesOf(schema).includes("string")) {
      continue;
    }

    if (!project) {
      invalid(
        node,
        "A shared string predicate cannot be projected to a binary part."
      );
    }

    wire.binary.set(root.id, "binary");
  }
}

function checkBinaryAssertions(
  graph: Graph,
  wire: FormWire,
  roots: NodeRef[],
  [step, ...rest]: PartStep[],
  project = false
) {
  if (step === undefined) {
    for (const root of roots) {
      checkBinaryValue(graph, wire, root, project);
    }

    return;
  }

  const children = [];

  for (const layer of assertionLayers(graph, roots)) {
    const { node, schema } = layer;
    wire.projected.add(node.id);
    children.push(...partNodes(graph, layer, step));

    if (step === "items" || "index" in step) {
      children.push(
        graph.child(node, "contains"),
        graph.child(node, "unevaluatedItems")
      );
    }

    if (step === "items") {
      for (const i of list(schema["prefixItems"]).keys()) {
        children.push(graph.child(node, "prefixItems", i));
      }
    }
  }

  checkBinaryAssertions(graph, wire, children, rest, project);
}

function checkBinaryTransfer(
  graph: Graph,
  source: NodeRef,
  targets: { roots: NodeRef[]; steps: PartStep[] }[]
) {
  if (
    !targets.some(({ roots, steps }) => requiresBinary(graph, roots, steps))
  ) {
    invalid(source, "A binary transfer must apply to every alternative.");
  }
}

function binaryFields(
  graph: Graph,
  layers: Layer[],
  roots: NodeRef[],
  name?: string
) {
  if (name !== undefined) {
    return { exact: true, matches: (key: string) => name === key };
  }

  const ids = new Set(roots.map(({ id }) => id));

  // An unevaluated fallback may depend on the success of the predicate
  // itself. It cannot determine a predicate's representation in advance.
  const deferred = layers.some(
    ({ node, schema }) =>
      fallbackKeyword(schema) !== "unevaluatedProperties" &&
      ids.has(graph.child(node, "unevaluatedProperties").id)
  );

  const matches = (key: string) =>
    layers.some((layer) =>
      partNodes(graph, layer, { name: key }).some(
        ({ id, value }) => ids.has(id) || (deferred && value === undefined)
      )
    );

  return { exact: !deferred, matches };
}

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
): Exclude<Part["kind"], "multipart"> {
  if (
    graph.dialect.jsonSchema2020 ||
    parts.some(({ types }) => types.includes("string"))
  ) {
    checkTransfer(graph, parts, type === "string" || type === undefined);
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

// A request supplies a value before encoding. On a reply, one text part
// cannot identify a scalar type or distinguish it from a singleton array.
function requestChoice(
  graph: Graph,
  entries: FieldLayer[],
  items: FieldLayer[],
  repeated: boolean
): Part | undefined {
  const types = new Set(entries.flatMap((entry) => entry.types));
  types.delete("null");

  if (types.size < 2 || !types.values().every((type) => jsonTypes.has(type))) {
    return undefined;
  }

  checkTransfer(graph, entries);

  if (!repeated) {
    return { kind: "choice" };
  }

  const type = fieldType(items);

  const scalar = type === "string" || type === "number" || type === "boolean";

  if (scalar && types.size === 2 && types.has(type)) {
    checkTransfer(graph, items);

    return { kind: type, repeated: "optional" };
  }

  return undefined;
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
      matchingParts(context.descriptor, name).find(typedPart) ??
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

function untaggedResponse(
  graph: Graph,
  root: NodeRef,
  declarations: Layer[],
  descriptor: MultipartDescriptor,
  nested: boolean
) {
  const scopes = new Set(declarations.map(({ node }) => node.id));

  for (const [name, field] of Object.entries(descriptor.fields)) {
    if (field.repeated !== true) {
      continue;
    }

    // Could this name occur without reaching a declaration? An open
    // alternative cannot tell a singleton array from a scalar on the wire.
    const open = evaluateSchema(graph, root, (schema, node) => {
      if (!scopes.has(node.id)) {
        return null;
      }

      if (
        schema["additionalProperties"] === false ||
        schema["unevaluatedProperties"] === false ||
        graph.child(node, "properties", name).value !== undefined
      ) {
        return false;
      }

      return null;
    });

    if (open !== false) {
      invalid(
        root,
        `${nested ? "Nested" : "Multipart"} response field ${name} may be repeated or undeclared. Use a required string tag with disjoint values.`
      );
    }
  }

  return descriptor;
}

function childScopes(graph: Graph, choices: FormScope[]) {
  const children = new Map<string, FormScope[]>();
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
  choices: FormScope[],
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
      context.layers.values().flatMap(({ node }) => names.get(node.id) ?? [])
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

// A field declared only by another alternative has no schema here.
// Its media type still applies, but its nested schema does not.
function undeclaredPart(options: Encoding = null): Part {
  if (options?.contentType === undefined) {
    return { kind: "string", unrestricted: true };
  }

  const { source, contentType } = options;
  const type = mediaType(contentType);

  const kind = isJsonMediaType(type) || isTextPart(type) ? "string" : "binary";

  return encoded({ source, contentType }, { kind, unrestricted: true }, true);
}

// A rule may apply to an encoded name only for some submissions. Keep
// unsupported combinations local to that match, including catch-all rules.
function encodedMatch(options: Encoding, source: Part): Part {
  if (source.kind === "multipart") {
    return { ...source, unsupported: true };
  }

  const { kind, repeated, deferred } = source;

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

const transferWire = (transfer?: Layer) => (transfer ? "binary" : "file");

function projectFiles(
  wire: FormWire,
  values: NodeRef[],
  layers: Layer[],
  mode: FileWire
) {
  for (const { node } of layers) {
    wire.projected.add(node.id);
  }

  for (const node of values) {
    wire.binary.set(node.id, mode);
  }
}

// A name can occur in several form alternatives. Likewise, an array can
// declare different item schemas in each alternative. Only combine allOf
// declarations when descending to the field or item.
function* legacyValues(
  graph: Graph,
  roots: NodeRef[],
  [step, ...rest]: PartStep[]
): Generator<NodeRef[]> {
  if (step === undefined) {
    yield roots;

    return;
  }

  for (const layers of declarationGroups(graph, roots)) {
    const children = layers
      .flatMap((layer) => partNodes(graph, layer, step))
      .filter(({ value }) => isRecord(value));

    if (children.length) {
      yield* legacyValues(graph, children, rest);
    }
  }
}

function allowsLegacyText(graph: Graph, values: NodeRef[]) {
  const strings = kindAnalysis(graph, "string");

  return values.every(
    (value) =>
      evaluateSchema(graph, value, (schema) =>
        binaryFormat(schema["format"]) ? false : strings.local(schema)
      ) !== false
  );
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
    const files = wire.binary
      .entries()
      .filter(([id, mode]) => typed.has(id) || mode !== "file")
      .map(([id, mode]) => mode + id)
      .toArray()
      .toSorted();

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

function schemaRegistry(graph: Graph) {
  const branches = new Map<string, string>();
  const typed = new Set<string>();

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

  return { graph, mark, requireTyped, typed };
}

interface MessageScope {
  registry: ReturnType<typeof schemaRegistry>;
  context: MediaContext;
  depth: number;
  nestedPart: (
    options: Extract<Encoding, { nested: NodeRef }>,
    roots: NodeRef[],
    wire: FormWire,
    enclosing: Layer[]
  ) => Part;
}

function compileNamedForm(
  message: MessageScope,
  media: MultipartMedia,
  root: NodeRef
) {
  const {
    registry: { graph, requireTyped, mark },
    context: { request },
    depth,
  } = message;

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

      const options = multipartEncoding(graph, entry, { form: true, request });

      if (options) {
        encodings.set(key, options);
      }
    }
  }

  const projected = new Set<string>();

  function encodeField(
    part: Part,
    type: ReturnType<typeof fieldType>,
    source: NodeRef,
    fieldsOfValue: FieldLayer[],
    options: Encoding
  ) {
    if (graph.dialect.swagger && part.repeated === true) {
      return request
        ? swaggerArray(graph, fieldsOfValue[0]?.node ?? root, part)
        : part;
    }

    const result = encoded(options, part, !request);

    const needsJson =
      (type === "array" && !graph.dialect.form.byItem) || type === "null";

    if (request && needsJson && result.contentTypes === undefined) {
      invalid(
        source,
        "Declare application/json for a null-only field or a nested array."
      );
    }

    return result;
  }

  // An array schema may also serve a text field. Scope its file projection
  // to the named property and leave catch-all declarations alone.
  function encodedFileWire(wire: FormWire, name: string) {
    const files = formWire(wire.projected);
    files.kind = "part";

    for (const { node } of declarations) {
      const property = graph.child(node, "properties", name);

      if (property.value !== undefined) {
        wire.children.set(property.id, files);
      }
    }

    wire.inherited.push(JSON.stringify([name, "binary"]));

    return files;
  }

  function legacyFilePart(
    wire: FormWire,
    roots: NodeRef[],
    layers: Layer[],
    part: Exclude<Part, { kind: "multipart" }>,
    name?: string
  ): Part {
    if (graph.dialect.swagger) {
      return part;
    }

    const steps: PartStep[] = part.repeated === true ? ["items"] : [];
    const multiple = roots.length > 1;

    if (multiple) {
      steps.unshift(name === undefined ? { additional: true } : { name });
    }

    const targets = multiple ? [root] : roots;
    const mixed = request && !requiresBinary(graph, targets, steps);

    const textEncoding =
      mixed &&
      (!part.contentTypes ||
        multipartContentKind(part.contentTypes) === "string");

    const files =
      mixed && !textEncoding && name !== undefined
        ? encodedFileWire(wire, name)
        : undefined;

    let text = false;

    for (const values of legacyValues(graph, targets, steps)) {
      const mode = legacyFileWire(graph, values);

      if (files) {
        const required = mode === "json" ? "file" : "legacyFile";
        projectFiles(files, values, layers, required);
      } else if (mode !== "json") {
        projectFiles(wire, values, layers, mode);
      }

      text ||= textEncoding && allowsLegacyText(graph, values);
    }

    return text ? { ...part, kind: "binaryOrText" } : part;
  }

  function checkBinaryField(
    wire: FormWire,
    local: Layer[],
    roots: NodeRef[],
    source: NodeRef,
    repeated: boolean,
    name?: string
  ) {
    const steps: PartStep[] = repeated ? ["items"] : [];

    const target =
      name !== undefined && local === declarations
        ? { roots: [root], steps: [{ name }, ...steps] }
        : { roots, steps };

    checkBinaryTransfer(graph, source, [target]);
    checkBinaryAssertions(graph, wire, roots, steps, true);

    const own = new Set(local.map(({ node }) => node.id));

    const descendants = new Set<string>();

    for (const { node, parent } of declarations) {
      if (
        parent &&
        !own.has(node.id) &&
        (own.has(parent.id) || descendants.has(parent.id))
      ) {
        descendants.add(node.id);
      }
    }

    const { exact, matches } = binaryFields(graph, local, roots, name);

    for (const layer of assertionLayers(graph, [root])) {
      const { node, guard } = layer;

      if (guard === undefined && !descendants.has(node.id)) {
        continue;
      }

      wire.projected.add(node.id);

      const names = Object.keys(fields(graph.child(node, "properties"))).filter(
        matches
      );

      const named = names.map((key) => graph.child(node, "properties", key));

      const dynamic =
        name === undefined
          ? [
              ...propertyPatterns(graph, node).map(({ child }) => child),
              graph.child(node, "additionalProperties"),
            ]
          : partNodes(graph, layer, { name }).filter(
              (child) => child.id !== named[0]?.id
            );

      if (
        (name === undefined || !named.length) &&
        layer.schema["additionalProperties"] === undefined
      ) {
        dynamic.push(graph.child(node, "unevaluatedProperties"));
      }

      // A predicate on one known field can use that field's Blob projection.
      // A pattern or catch-all may also evaluate text fields.
      const project = exact && guard !== undefined && own.has(guard);

      const predicates = named.filter(
        (child) => guard !== undefined || !requiresBinary(graph, [child], steps)
      );

      checkBinaryAssertions(graph, wire, predicates, steps, project);
      checkBinaryAssertions(graph, wire, dynamic, steps);
    }
  }

  function field(
    wire: FormWire,
    local: Layer[],
    roots: NodeRef[],
    options: Encoding = null,
    inherited?: Part,
    name?: string
  ): Part {
    const fieldsOfValue = fieldLayers(graph, roots);

    const { values, items, repeated } = partValues(graph, roots, fieldsOfValue);

    if (scoped && !options && !inherited && roots.length === 1) {
      const choice = requestChoice(graph, fieldsOfValue, items, repeated);

      if (choice) {
        requireTyped(wire, [...roots, ...values]);

        return choice;
      }
    }

    if (repeated) {
      fieldType(fieldsOfValue);
      requireTyped(wire, roots);
    }

    if (options && "nested" in options) {
      const part = message.nestedPart(options, values, wire, [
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

    const transfer = binaryString(graph, items);

    if (context && (!transfer || context.kind !== "binary")) {
      checkTransfer(graph, items, context.kind === "binary");
      requireTyped(wire, values);
      rememberRole(wire, roots, context);

      return encoded(options, context);
    }

    const result = encodeField(part, type, source, fieldsOfValue, options);

    if (result.kind !== "binary") {
      requireTyped(wire, values);
    } else if (graph.dialect.jsonSchema2020) {
      projectFiles(
        wire,
        values,
        [...declarations, ...fieldsOfValue, ...items],
        transferWire(transfer)
      );

      if (transfer) {
        checkBinaryField(wire, local, roots, transfer.node, repeated, name);
      }
    } else {
      return legacyFilePart(
        wire,
        roots,
        [...declarations, ...fieldsOfValue, ...items],
        result,
        name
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
      const defer =
        shared && nodes.some((node) => constantMatch(graph, node) !== true);

      return field(
        wire,
        layers,
        nodes,
        undefined,
        defer ? { kind: "binary", deferred: true } : undefined
      );
    };

    const properties = formProperties(
      graph,
      layers,
      !request && graph.dialect.form.responses ? encodings.keys() : []
    );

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

    const declared = properties.entries().map(([name, roots]) => {
      const context = inherited.get(name);
      const options = encodings.get(name);

      return [
        name,
        roots.length
          ? field(wire, layers, roots, options, context, name)
          : undeclaredPart(options),
      ] as const;
    });

    return { fields: Object.fromEntries(declared), ...dynamic };
  }

  const [fixed, ...choices] = scoped ? formScopes(graph, declarations) : [];
  const rootWire = formWire(projected);
  const layers = fixed?.layers ?? declarations;
  const inherited = new Map<string, Part>();

  if (!request && graph.dialect.form.responses) {
    const compile = (branch: Layer[]) => scope(branch, rootWire, inherited);

    const descriptor = responseForm(graph, declarations, compile, () =>
      untaggedResponse(
        graph,
        root,
        declarations,
        compile(declarations),
        depth > 0
      )
    );

    return {
      descriptor: { ...descriptor, repeatUnknown: true },
      wire: rootWire,
    };
  }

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
      byItem: graph.dialect.form.byItem,
      branches: variants.map(applyEncodings),
    },
    wire: rootWire,
  };
}

function formItem(graph: Graph, declarations: FieldLayer[], source: NodeRef) {
  const properties = formProperties(graph, declarations);

  const [property] = properties;

  if (!property || properties.size !== 1) {
    invalid(source, "Each ordered form-data item needs one declared property.");
  }

  const [name, roots] = property;

  if (!validMultipartName(name)) {
    invalid(roots[0] ?? source, "Invalid multipart field name.");
  }

  return property;
}

function compileOrderedParts(
  message: MessageScope,
  media: MultipartMedia,
  entry: NodeRef,
  layers: FieldLayer[]
) {
  const {
    registry: { graph, requireTyped },
    context,
  } = message;

  const headers = context.request ? undefined : context.headers;
  const wire = formWire(new Set());

  wire.kind = "part";
  wire.defaults = entry.id;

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

  for (const { node, schema } of layers) {
    count = Math.max(count, arrayPositions(graph, node, schema).count);
  }

  if (media.schema) {
    for (const { node, schema } of schemaLayers(
      graph,
      media.schema,
      "unconditional"
    )) {
      max = Math.min(max, arrayPositions(graph, node, schema).max);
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
          files.push(...nested.binary.keys());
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

  const unrestricted =
    media.itemSchema !== undefined &&
    constantMatch(graph, media.itemSchema) === true;

  function checkPosition(index: number, source: NodeRef, name?: string) {
    const steps = name === undefined ? [] : [{ name }];

    const targets = [
      {
        roots: media.schema ? [media.schema] : [],
        steps: [{ index }, ...steps],
      },
      { roots: media.itemSchema ? [media.itemSchema] : [], steps },
    ];

    checkBinaryTransfer(graph, source, targets);

    for (const target of targets) {
      checkBinaryAssertions(graph, wire, target.roots, target.steps);
    }
  }

  function position(index: number): Part {
    const values = positionSchemas(graph, layers, index);

    // An empty itemSchema adds no constraint to a declared position.
    // Projecting it as binary in the tail would narrow every prefix item.
    if (media.itemSchema && (!values.length || !unrestricted)) {
      values.push(media.itemSchema);
    }

    const source =
      index < prefixes.length
        ? graph.child(entry, "prefixEncoding", index)
        : graph.child(entry, "itemEncoding");

    const options = multipartEncoding(graph, source, {
      form,
      request: context.request,
    });

    const metadata = form ? {} : partHeaders(graph, source, headers);
    const declarations = fieldLayers(graph, values);
    let name: string | undefined;
    let roots = values;

    if (form) {
      [name, roots] = formItem(graph, declarations, values[0] ?? source);

      for (const root of roots) {
        wire.children.set(root.id, wire);
      }
    }

    if (options && "nested" in options) {
      const part = message.nestedPart(options, roots, wire, [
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
      const transfer = binaryString(graph, items);

      projectFiles(
        wire,
        roots,
        [...layers, ...declarations, ...items],
        transferWire(transfer)
      );

      if (transfer) {
        checkPosition(index, transfer.node, name);
      }
    } else {
      requireTyped(wire, roots);
    }

    return encoded(
      options,
      { kind, ...metadata, ...(name !== undefined && { name }) },
      !context.request
    );
  }

  const prefix = [];

  for (let index = 0; index < count && index < max; index += 1) {
    prefix.push(position(index));
  }

  const descriptor = { prefix, ...(count < max && { tail: position(count) }) };

  return { wire, descriptor };
}

function compileMessage(
  registry: ReturnType<typeof schemaRegistry>,
  context: MediaContext,
  media: MultipartMedia,
  depth: number
):
  | { wire: FormWire; descriptor: MultipartDescriptor | MultipartSequence }
  | undefined {
  const { graph } = registry;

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
      (node) => node.value !== undefined && constantMatch(graph, node) !== true
    );

    const [schema] = candidates;

    if (!schema || candidates.length > 1) {
      invalid(
        entry,
        "A nested multipart message needs a single object or array schema."
      );
    }

    const type = options.contentType;

    const child: NestedForm = {
      type,
      kind: "multipart",
      entry,
      schema,
      encoding: graph.child(entry, "encoding"),
    };

    const nested = compileMessage(registry, context, child, depth + 1);

    if (!nested) {
      invalid(entry, "Expected a nested multipart message.");
    }

    for (const { node } of enclosing) {
      wire.projected.add(node.id);
    }

    wire.inherited.push(JSON.stringify([schema.id, entry.id]));
    wire.children.set(schema.id, nested.wire);

    let { descriptor } = nested;

    if (context.request && "branches" in descriptor) {
      descriptor = { ...descriptor, scope: context.forms.length };
      context.forms.push({ media: child, wire: nested.wire });
    }

    return {
      kind: "multipart",
      nested: descriptor,
      contentTypes: [type],
    };
  }

  const message = { registry, context, depth, nestedPart };
  const { schema, entry: multipart } = media;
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

      return compileOrderedParts(message, media, multipart, layers);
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

  return form && schema ? compileNamedForm(message, media, schema) : undefined;
}

export function translateMultipart({ graph, operations }: ApiModel) {
  const descriptors = new Map<Media, MultipartDescriptor | MultipartSequence>();
  const headerSchemas = new Map<Media, NodeRef[]>();
  const nestedForms = new Map<Media, NestedForm[]>();
  const wires = new Map<Media, FormWire>();
  const registry = schemaRegistry(graph);
  let usesMultipartParser = false;

  function add(media: Media, request: boolean) {
    if (media.kind !== "multipart") {
      return;
    }

    const context: MediaContext = request
      ? { request, forms: [] }
      : { request, headers: [] };

    const result = compileMessage(registry, context, media, 0);

    if (context.request && context.forms.length) {
      for (const child of context.forms) {
        wires.set(child.media, child.wire);
      }

      nestedForms.set(
        media,
        context.forms.map((child) => child.media)
      );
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

  projectionKeys(wires, registry.typed);

  return {
    descriptors,
    wires,
    headerSchemas,
    nestedForms,
    usesMultipartParser,
  };
}
