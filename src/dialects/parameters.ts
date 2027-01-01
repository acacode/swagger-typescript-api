import { isBoolean, isRecord, isString } from "../input/values.ts";
import { GenerationError } from "../ir.ts";
import type {
  Graph,
  JsonValue,
  NodeRef,
  Operation,
  Parameter,
  Raw,
  Report,
} from "../ir.ts";
import { isJsonMediaType, mediaType } from "../runtime/media.ts";
import {
  description,
  follow,
  media,
  mediaEntry,
  mediaTypes,
  requestBody,
} from "./content.ts";
import {
  concreteParameters,
  formEncodings,
  parameterStyle,
  supportsQueryStyle,
} from "./encoding.ts";
import { fields, isParameterLocation, isParameterStyle } from "./positions.ts";
import type { Dialect, VirtualNode } from "./positions.ts";

const collectionStyles = new Map([
  ["ssv", "spaceDelimited"],
  ["tsv", "tabDelimited"],
  ["pipes", "pipeDelimited"],
]);

function collectionStyle(graph: Graph, node: NodeRef, named = false) {
  const { collectionFormat } = fields(node);

  if (
    collectionFormat === undefined ||
    collectionFormat === "csv" ||
    (named && collectionFormat === "multi")
  ) {
    return named ? "form" : "simple";
  }

  const style = isString(collectionFormat)
    ? collectionStyles.get(collectionFormat)
    : undefined;

  if (style !== undefined) {
    return style;
  }

  const formats = named
    ? "csv, ssv, tsv, pipes or multi"
    : "csv, ssv, tsv or pipes";

  throw new GenerationError(
    "INPUT_PARAMETER",
    collectionFormat === "multi"
      ? 'Swagger collectionFormat "multi" is only valid on query and formData parameters.'
      : `Expected a Swagger collectionFormat of ${formats}.`,
    graph.child(node, "collectionFormat").location
  );
}

export function swaggerStyle(graph: Graph, node: NodeRef) {
  const { in: location, collectionFormat, type } = fields(node);
  const named = location === "query" || location === "formData";
  const style = collectionStyle(graph, node, named);

  if (type !== "array") {
    return { style: named ? "form" : "simple", explode: named };
  }

  const itemStyles: string[] = [];
  let parent = node;

  while (fields(parent)["type"] === "array") {
    const item = graph.child(parent, "items");
    const separator = collectionStyle(graph, item);

    if (fields(item)["type"] === "array") {
      itemStyles.push(separator);
    }

    parent = item;
  }

  return { style, explode: collectionFormat === "multi", itemStyles };
}

const schemaFor = (graph: Graph, node: NodeRef): VirtualNode => {
  const data = fields(node);

  if (data["schema"] !== undefined) {
    return graph.child(node, "schema");
  }

  if (data["type"] === "file") {
    return { ...node, value: { ...data, type: "string", format: "binary" } };
  }

  // Swagger 2.0 permits empty query and form values only by explicit opt-in.
  const named = data["in"] === "query" || data["in"] === "formData";
  const unbounded = data["minLength"] === undefined || data["minLength"] === 0;

  if (
    data["type"] === "string" &&
    named &&
    data["allowEmptyValue"] !== true &&
    unbounded
  ) {
    return { ...node, declaredSchema: data, value: { ...data, minLength: 1 } };
  }

  return node;
};

function checkDeclaration(graph: Graph, node: NodeRef, report: Report) {
  const data = fields(node);
  const { in: location, required, allowEmptyValue } = data;

  for (const key of ["required", "allowEmptyValue"]) {
    if (data[key] !== undefined && !isBoolean(data[key])) {
      throw new GenerationError(
        "INPUT_PARAMETER",
        `Expected a boolean for ${key}.`,
        graph.child(node, key).location
      );
    }
  }

  const { swagger } = graph.dialect;

  if (
    allowEmptyValue !== undefined &&
    location !== "query" &&
    !(swagger && location === "formData")
  ) {
    throw new GenerationError(
      "INPUT_PARAMETER",
      `allowEmptyValue is only valid on ${swagger ? "query and formData" : "query"} parameters.`,
      graph.child(node, "allowEmptyValue").location
    );
  }

  if (
    location === "cookie" &&
    isParameterStyle(graph, location, "cookie") &&
    data["explode"] === false
  ) {
    throw new GenerationError(
      "INPUT_PARAMETER",
      "Cookie parameters require explode to be true.",
      graph.child(node, "explode").location
    );
  }

  if (location === "path" && required !== true) {
    report({
      code: "INPUT_PARAMETER",
      severity: "warning",
      message: "Treating this path parameter as required.",
      source: graph.child(node, "required").location,
    });
  }

  if (swagger && location !== "body") {
    let parent = node;

    while (fields(parent)["type"] === "array") {
      parent = graph.child(parent, "items");

      if (!isRecord(parent.value)) {
        throw new GenerationError(
          "INPUT_PARAMETER",
          "Expected an Items Object for a Swagger array.",
          parent.location
        );
      }
    }
  }
}

function checkParameterFields(
  graph: Graph,
  node: NodeRef,
  location: Parameter["in"]
) {
  const data = fields(node);

  for (const key of ["style", "explode", "allowReserved"]) {
    const value = data[key];

    if (value === undefined) {
      continue;
    }

    const invalid = (message: string) => {
      throw new GenerationError(
        "INPUT_PARAMETER",
        message,
        graph.child(node, key).location
      );
    };

    if (data["content"] !== undefined) {
      invalid(`Cannot use ${key} with parameter content.`);
    }

    const reserved = graph.dialect.allowReserved[location];

    if (
      key === "allowReserved" &&
      reserved !== true &&
      reserved !== (data["style"] ?? "form")
    ) {
      invalid(
        graph.dialect.allowReserved["path"] === true
          ? "allowReserved requires a path, query or form-style cookie parameter."
          : `${key} is only valid on query parameters.`
      );
    }

    if (key === "style") {
      if (!isParameterStyle(graph, location, value)) {
        invalid(`Invalid style for a ${location} parameter.`);
      }
    } else if (!isBoolean(value)) {
      invalid(`Expected a boolean for ${key}.`);
    }
  }
}

const urlEncoded = "application/x-www-form-urlencoded";

export function namedLocation(
  location: Exclude<Parameter["in"], "querystring">,
  required: boolean,
  cookieStyle?: "form" | "cookie"
) {
  if (location === "path") {
    return { in: location, required: true } as const;
  }

  if (location === "cookie") {
    return {
      in: location,
      required,
      ...(cookieStyle && { cookieStyle }),
    } as const;
  }

  return { in: location, required } as const;
}

function parameterContent(
  graph: Graph,
  node: NodeRef,
  location: Parameter["in"]
) {
  const data = fields(node);
  const content = graph.child(node, "content");
  const [type, other] = Object.keys(fields(content));

  if (
    data["schema"] !== undefined ||
    type === undefined ||
    type === "" ||
    other !== undefined
  ) {
    throw new GenerationError(
      "INPUT_PARAMETER",
      location === "querystring"
        ? "A querystring parameter requires a single content media type and no schema field."
        : "Use either a parameter schema or a single content media type.",
      node.location
    );
  }

  checkParameterFields(graph, node, location);
  const source = graph.child(content, type);
  const parameters = concreteParameters(source, type, "parameter");

  if ((parameters.get("charset") ?? "utf-8") !== "utf-8") {
    throw new GenerationError(
      "INPUT_PARAMETER",
      "The client supports only UTF-8 for parameter content.",
      source.location
    );
  }

  const entry = mediaEntry(graph, source, "parameter");
  const schema = graph.child(entry, "schema");
  const mime = mediaType(type);
  const required = data["required"] === true;

  if (location === "querystring") {
    if (mime === urlEncoded) {
      const encoding = graph.child(entry, "encoding");

      const encodings =
        encoding.value === undefined
          ? {}
          : formEncodings(graph, encoding, schema);

      return {
        in: location,
        required,
        schema,
        content: { urlEncoded: encodings },
      } as const;
    }

    if (isJsonMediaType(type)) {
      return { in: location, required, schema, content: "json" } as const;
    }

    if (mime === "application/jsonpath" || mime.startsWith("text/")) {
      return { in: location, required, schema, content: "text" } as const;
    }

    throw new GenerationError(
      "INPUT_PARAMETER",
      "Expected form, JSON or text querystring content.",
      source.location
    );
  }

  const encoding = isJsonMediaType(type) ? "json" : "text";
  const cookie = isParameterStyle(graph, location, "cookie");
  const cookieStyle = encoding === "json" ? "form" : "cookie";

  return {
    ...namedLocation(location, required, cookie ? cookieStyle : undefined),
    schema,
    encoding,
  } as const;
}

const parameterValue = (
  graph: Graph,
  node: NodeRef,
  location: Parameter["in"]
) => {
  if (location === "querystring") {
    return parameterContent(graph, node, location);
  }

  const data = fields(node);
  const required = data["required"] === true;

  if (graph.dialect.swagger) {
    return {
      ...namedLocation(location, required),
      schema: schemaFor(graph, node),
      ...swaggerStyle(graph, node),
    };
  }

  if (data["schema"] !== undefined && data["content"] === undefined) {
    checkParameterFields(graph, node, location);
    const schema = graph.child(node, "schema");
    const style = parameterStyle(data);

    if (location === "query" && !supportsQueryStyle(graph, schema, style)) {
      throw new GenerationError(
        "INPUT_PARAMETER",
        `The ${style.style} style has no defined representation for this schema and explode setting.`,
        graph.child(node, "style").location
      );
    }

    const cookie = isParameterStyle(graph, location, "cookie");
    const cookieStyle = style.style === "cookie" ? "cookie" : "form";

    return {
      ...namedLocation(location, required, cookie ? cookieStyle : undefined),
      schema,
      ...style,
    };
  }

  return parameterContent(graph, node, location);
};

const formBody = (
  graph: Graph,
  operation: NodeRef,
  form: Map<string, NodeRef>
) => {
  const required: string[] = [];
  const arrays: [string, NodeRef][] = [];
  const nodes = new Map<string, NodeRef>();
  let hasFiles = false;

  for (const [name, node] of form) {
    const parameter = fields(node);
    hasFiles ||= parameter["type"] === "file";

    if (parameter["type"] === "array") {
      arrays.push([name, node]);
    }

    if (parameter["required"] === true) {
      required.push(name);
    }

    nodes.set(name, schemaFor(graph, node));
  }

  const properties = Object.fromEntries(
    nodes.entries().map(([name, { value = {} }]) => [name, value] as const)
  );

  const parameterList = graph.child(operation, "parameters");

  const propertyGroup: VirtualNode = {
    ...parameterList,
    id: `${parameterList.id}/@form/properties`,
    value: properties,
    children: nodes,
  };

  const schema: VirtualNode = {
    ...parameterList,
    children: new Map([["properties", propertyGroup]]),
    id: `${parameterList.id}/@form`,
    value: { type: "object", properties, required },
  };

  const fallback = hasFiles ? "multipart/form-data" : urlEncoded;

  const types = mediaTypes(graph, operation, "consumes", fallback);

  return {
    required: required.length > 0,
    content: types.map((type) => {
      if (arrays.length && mediaType(type) === urlEncoded) {
        return {
          kind: "urlEncodedRequest" as const,
          type,
          schema,
          urlEncoded: Object.fromEntries(
            arrays.map(([name, node]) => [name, swaggerStyle(graph, node)])
          ),
        };
      }

      return media(graph, type, schema);
    }),
  };
};

function parameterDocs(data: Raw, docs = description(data)) {
  if (data["deprecated"] !== true) {
    return docs;
  }

  return {
    description: [docs.description, "@deprecated"].filter(Boolean).join("\n"),
  };
}

const swaggerBody = (
  graph: Graph,
  operation: NodeRef,
  bodies: NodeRef[],
  form: Map<string, NodeRef>,
  report: Report
): Operation["body"] => {
  if (fields(operation)["requestBody"] !== undefined) {
    const { location } = graph.child(operation, "requestBody");

    if (bodies.length > 0 || form.size > 0) {
      throw new GenerationError(
        "INPUT_MIXED",
        "An OpenAPI request body conflicts with Swagger body or form parameters.",
        location
      );
    }

    report({
      code: "INPUT_LEGACY",
      severity: "warning",
      message: "Using an OpenAPI request body in a Swagger document.",
      source: location,
    });

    return requestBody(graph, operation);
  }

  if (bodies.length > 1 || (bodies.length && form.size)) {
    throw new GenerationError(
      "INPUT_BODY",
      "Swagger permits one body or a set of form fields.",
      operation.location
    );
  }

  if (form.size) {
    return formBody(graph, operation, form);
  }

  const [body] = bodies;

  if (body) {
    const schema = schemaFor(graph, body);
    const types = mediaTypes(graph, operation, "consumes", "application/json");

    return {
      required: fields(body)["required"] === true,
      ...parameterDocs(fields(body)),
      content: types.map((type) => media(graph, type, schema)),
    };
  }

  return undefined;
};

const ignoredHeaders = new Set(["accept", "authorization", "content-type"]);

export function parameterIdentity(
  location: JsonValue | undefined,
  name: JsonValue | undefined
) {
  return JSON.stringify([
    location,
    location === "header" && isString(name) ? name.toLowerCase() : name,
  ]);
}

export function pathBindingError(
  dialect: Dialect,
  path: string,
  parameters: readonly Pick<Parameter, "in" | "name" | "required">[]
) {
  const placeholders = new Set<string>();

  for (const [expression] of path.matchAll(/\{[^{}]*\}/gu)) {
    if (dialect.uniqueTemplateExpressions && placeholders.has(expression)) {
      return `Repeated path expression ${expression}.`;
    }

    placeholders.add(expression);
  }

  for (const parameter of parameters) {
    if (parameter.in !== "path") {
      continue;
    }

    if (!parameter.required || !placeholders.delete(`{${parameter.name}}`)) {
      return `Expected a matching placeholder and required path parameter for "${parameter.name}".`;
    }
  }

  const [missing] = placeholders;

  return missing === undefined
    ? null
    : `Missing path parameter for ${missing}.`;
}

function checkQueryLocations(parameters: Iterable<ReturnType<typeof follow>>) {
  let query: "query" | "querystring" | undefined;

  for (const { node } of parameters) {
    const location = fields(node)["in"];

    if (location !== "query" && location !== "querystring") {
      continue;
    }

    if (query === "querystring" || (query && location === "querystring")) {
      throw new GenerationError(
        "INPUT_PARAMETER",
        "Use either named query parameters or a single querystring parameter.",
        node.location
      );
    }

    query = location;
  }
}

const merged = (
  graph: Graph,
  path: NodeRef,
  operation: NodeRef,
  report: Report
) => {
  const result = new Map<string, ReturnType<typeof follow>>();

  for (const origin of [path, operation]) {
    const group = graph.child(origin, "parameters");

    if (!Array.isArray(group.value)) {
      continue;
    }

    const seen = new Set<string>();

    for (const key of Object.keys(group.value)) {
      const entry = graph.child(group, key);
      const parameter = follow(graph, entry, "parameters");
      const { in: location, name } = fields(parameter.node);

      if (
        location === "header" &&
        !graph.dialect.swagger &&
        isString(name) &&
        ignoredHeaders.has(name.toLowerCase())
      ) {
        continue;
      }

      const identity = parameterIdentity(location, name);

      if (seen.has(identity)) {
        throw new GenerationError(
          "INPUT_PARAMETER",
          "Duplicate parameter name and location in the same list.",
          entry.location
        );
      }

      checkDeclaration(graph, parameter.node, report);
      const overridden = result.get(identity);

      if (
        overridden &&
        graph.dialect.declarations === "strict" &&
        isParameterLocation(graph, location)
      ) {
        parameterValue(graph, overridden.node, location);
      }

      seen.add(identity);
      result.set(identity, parameter);
    }
  }

  if (isParameterLocation(graph, "querystring")) {
    checkQueryLocations(result.values());
  }

  return result.values();
};

export const inputs = (
  graph: Graph,
  path: NodeRef,
  operation: NodeRef,
  report: Report
): Pick<Operation, "parameters" | "body"> => {
  const parameters: Parameter[] = [];
  const bodies: NodeRef[] = [];
  const form = new Map<string, NodeRef>();
  const { swagger } = graph.dialect;

  for (const { node, ...docs } of merged(graph, path, operation, report)) {
    const data = fields(node);
    const { name, in: location } = data;

    if (!isString(name)) {
      throw new GenerationError(
        "INPUT_PARAMETER",
        "Expected a parameter name.",
        node.location
      );
    }

    if (swagger && location === "body") {
      bodies.push(node);
    } else if (swagger && location === "formData") {
      if (data["type"] !== "array") {
        collectionStyle(graph, node, true);
      }

      form.set(name, node);
    } else if (isParameterLocation(graph, location)) {
      parameters.push({
        name,
        ...parameterValue(graph, node, location),
        ...parameterDocs(data, docs),
      });
    } else {
      throw new GenerationError(
        "INPUT_PARAMETER",
        "Unknown parameter location.",
        graph.child(node, "in").location
      );
    }
  }

  const body = swagger
    ? swaggerBody(graph, operation, bodies, form, report)
    : requestBody(graph, operation);

  return { parameters, ...(body && { body }) };
};
