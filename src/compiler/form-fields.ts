import * as z from "zod/mini";

import { formEncodings } from "../dialects/encoding.ts";
import type { Part } from "../dialects/encoding.ts";
import { fields, schemaLayers } from "../dialects/positions.ts";
import { evaluateSchema } from "../dialects/predicate.ts";
import { isRecord, isString, list, strings } from "../input/values.ts";
import { GenerationError } from "../ir.ts";
import type { ApiModel, Graph, Media, NodeRef, Raw } from "../ir.ts";
import type { FormEncodings, MultipartDescriptor } from "../runtime/fetch.ts";
import { matchesPart, mediaType } from "../runtime/fetch.ts";
import { hidden, propertyPatterns } from "./composition.ts";
import { fallbackKeyword } from "./containers.ts";
import { acceptsAll, finite, inferredType, literals } from "./literals.ts";

export interface Layer {
  node: NodeRef;
  schema: Raw;
  parent?: NodeRef | undefined;
}

export interface FieldLayer extends Layer {
  types: string[];
}

const normalise = (type: string) => (type === "integer" ? "number" : type);

// Discard only types ruled out by the whole applicator, leaving undecided
// assertions to the generated validator. Integer and number share a codec.
export function possibleType(graph: Graph, root: NodeRef, type: string) {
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

export function narrowTypes(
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

export function fieldLayers(graph: Graph, roots: NodeRef[]): FieldLayer[] {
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

export function formProperties(
  graph: Graph,
  layers: Layer[],
  encodings: Iterable<string> = []
) {
  const properties = new Map<string, NodeRef[]>();

  for (const { node } of layers) {
    const names = fields(graph.child(node, "properties"));

    for (const name of Object.keys(names)) {
      const nodes = properties.get(name) ?? [];
      nodes.push(graph.child(node, "properties", name));
      properties.set(name, nodes);
    }
  }

  // Encoding by name also applies when only a different alternative
  // declares this property (OAS 3.2.1, Encoding by Name).
  for (const name of encodings) {
    if (!properties.has(name)) {
      properties.set(name, []);
    }
  }

  return properties;
}

export function dynamicFields(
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
export function formScopes(graph: Graph, layers: Layer[]) {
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

export type FormScope = ReturnType<typeof formScopes>[number];

function tagValues(graph: Graph, layers: Layer[], name: string) {
  if (!layers.some(({ schema }) => list(schema["required"]).includes(name))) {
    return null;
  }

  let accepted: string[] | undefined;

  for (const { node } of layers) {
    const field = graph.child(node, "properties", name);

    if (field.value === undefined) {
      continue;
    }

    if (hidden(field, graph, "output")) {
      return null;
    }

    const values = finite(graph, field)?.map(({ value }) => value);

    if (values && values.every(isString)) {
      const allowed = new Set(values);
      accepted = accepted?.filter((value) => allowed.has(value)) ?? values;
    }
  }

  return accepted && accepted.length ? accepted : null;
}

// A single part cannot tell us whether a field is a scalar or a singleton
// array. Select a codec only when a required string identifies exactly one
// alternative. The enclosing response validator still checks that branch.
function taggedForms(graph: Graph, fixed: FormScope, choices: FormScope[]) {
  const [first] = choices;
  const parent = first?.parent;

  if (!first || !parent || choices.length < 2) {
    return null;
  }

  const singleChoice = ["oneOf", "anyOf"].some(
    (key) =>
      list(fields(parent)[key]).length === choices.length &&
      choices.every(
        ({ node }, index) => node.id === graph.child(parent, key, index).id
      )
  );

  if (!singleChoice) {
    return null;
  }

  const names = new Set(
    [...fixed.layers, ...first.layers].flatMap(({ schema }) =>
      strings(schema["required"])
    )
  );

  for (const name of names) {
    const used = new Set<string>();
    const variants = [];

    for (const choice of choices) {
      const layers = [...fixed.layers, ...choice.layers];
      const values = tagValues(graph, layers, name);

      if (!values || values.some((value) => used.has(value))) {
        break;
      }

      for (const value of values) {
        used.add(value);
      }

      variants.push({ layers, values });
    }

    if (variants.length === choices.length) {
      return { name, variants };
    }
  }

  return null;
}

export function responseForm(
  graph: Graph,
  declarations: Layer[],
  compile: (layers: Layer[]) => MultipartDescriptor,
  untagged: (fixed: Layer[]) => MultipartDescriptor
): MultipartDescriptor {
  const [fixed, ...choices] = formScopes(graph, declarations);

  if (!fixed || !choices.length) {
    return compile(declarations);
  }

  const tag = taggedForms(graph, fixed, choices);

  if (!tag) {
    return untagged(fixed.layers);
  }

  const alternatives = tag.variants.map(({ layers, values }) => ({
    values,
    form: compile(layers),
  }));

  return { fields: {}, tagged: { name: tag.name, alternatives } };
}

export function positionSchemas(graph: Graph, layers: Layer[], index: number) {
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

  return values;
}

function invalidReply(source: NodeRef, message: string): never {
  throw new GenerationError("INPUT_BODY", message, source.location);
}

function replyPositions(layers: Layer[]) {
  const positions: Set<string>[] = [];

  for (const { schema } of layers) {
    for (const index of list(schema["prefixItems"]).keys()) {
      positions[index] ??= new Set<string>();
    }

    for (const { value } of literals(schema) ?? []) {
      for (const [index, item] of list(value).entries()) {
        positions[index] ??= new Set<string>();
        positions[index].add(z.util.getParsedType(item));
      }
    }
  }

  return positions;
}

function replyField(
  graph: Graph,
  roots: NodeRef[],
  source: NodeRef,
  rule?: FormEncodings[string]
): Part {
  const layers = fieldLayers(graph, roots);
  const types = new Set(layers.flatMap((layer) => layer.types));

  const codec =
    rule !== undefined && !isString(rule) && "item" in rule
      ? rule.item
      : undefined;

  function valueKind(values: Set<string>) {
    if (codec === "json") {
      return "json";
    }

    if (codec !== undefined && (values.has("object") || values.has("array"))) {
      invalidReply(
        source,
        "A structured URL-encoded response field needs application/json to recover each value."
      );
    }

    if (values.has("string") && values.size > 1) {
      invalidReply(
        roots[0] ?? source,
        "A URL-encoded response field mixing strings and other values needs an explicit application/json encoding."
      );
    }

    return !values.size || values.has("string") ? "string" : "json";
  }

  // A single value cannot distinguish an array from a scalar.
  if (!types.has("array")) {
    return {
      kind: valueKind(types),
      ...(!types.size && { unrestricted: true }),
    };
  }

  if (types.size > 1) {
    invalidReply(
      roots[0] ?? source,
      "A URL-encoded response field cannot alternate between an array and a single value."
    );
  }

  function itemKind(index: number, hints = new Set<string>()) {
    const items = positionSchemas(graph, layers, index);
    const values = fieldLayers(graph, items).flatMap((layer) => layer.types);

    return valueKind(new Set([...hints, ...values]));
  }

  const prefixKinds = replyPositions(layers).map((hints, index) =>
    itemKind(index, hints)
  );

  return {
    kind: itemKind(prefixKinds.length),
    repeated: true,
    ...(prefixKinds.length && { prefixKinds }),
  };
}

function replyFields(
  graph: Graph,
  root: NodeRef,
  encoding: NodeRef
): MultipartDescriptor | null {
  const layers = fieldLayers(graph, [root]);
  const types = new Set(layers.flatMap((layer) => layer.types));

  if (!types.has("object")) {
    return null;
  }

  if (types.size > 1) {
    invalidReply(
      root,
      "A URL-encoded object response needs one object representation."
    );
  }

  // A branch with no explicit type can still accept non-object instances.
  if (
    ["string", "number", "boolean", "null", "array"].some((type) =>
      possibleType(graph, root, type)
    )
  ) {
    return null;
  }

  const codecs = new Map<string, FormEncodings[string]>(
    Object.entries(
      encoding.value === undefined ? {} : formEncodings(graph, encoding, root)
    )
  );

  function field(roots: NodeRef[], name?: string): Part {
    const rule = name === undefined ? undefined : codecs.get(name);

    const source =
      rule !== undefined && name !== undefined
        ? graph.child(encoding, name)
        : (roots[0] ?? root);

    return replyField(graph, roots, source, rule);
  }

  function compile(branch: Layer[]) {
    const properties = formProperties(graph, branch, codecs.keys());

    const dynamic = dynamicFields(graph, branch, properties, field);

    const declared = [...properties].map(
      ([name, roots]) => [name, field(roots, name)] as const
    );

    return { fields: Object.fromEntries(declared), ...dynamic };
  }

  return responseForm(graph, layers, compile, (fixed) => {
    const unconditional = new Set(fixed.map(({ node }) => node.id));

    for (const { node, schema } of layers) {
      if (
        !unconditional.has(node.id) &&
        [
          "properties",
          "patternProperties",
          "additionalProperties",
          "unevaluatedProperties",
        ].some((key) => isRecord(schema[key]))
      ) {
        invalidReply(
          node,
          "Declare URL-encoded response fields outside conditional branches."
        );
      }
    }

    return compile(layers);
  });
}

export function urlFormReplies({ graph, operations }: ApiModel) {
  const replies = new Map<Media, MultipartDescriptor>();

  for (const op of operations) {
    for (const response of op.responses) {
      for (const media of response.content) {
        if (
          media.schema &&
          media.encoding &&
          mediaType(media.type) === "application/x-www-form-urlencoded"
        ) {
          const descriptor = replyFields(graph, media.schema, media.encoding);

          if (descriptor) {
            replies.set(media, descriptor);
          }
        }
      }
    }
  }

  return replies;
}
