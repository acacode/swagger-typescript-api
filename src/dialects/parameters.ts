import { isString } from "../input/values.ts";
import { GenerationError } from "../ir.ts";
import type {
  Graph,
  NodeRef,
  Operation,
  Parameter,
  Raw,
  Report,
} from "../ir.ts";
import { isJsonMediaType, mediaType } from "../runtime/fetch.ts";
import {
  description,
  follow,
  media,
  mediaTypes,
  requestBody,
} from "./content.ts";
import { parameterStyle } from "./encoding.ts";
import { fields, isParameterLocation } from "./positions.ts";
import type { VirtualNode } from "./positions.ts";

export const collectionStyles = new Map([
  ["ssv", "spaceDelimited"],
  ["tsv", "tabDelimited"],
  ["pipes", "pipeDelimited"],
]);

const serialisation = (data: Raw, swagger: boolean) => {
  if (swagger) {
    const { collectionFormat, in: location } = data;

    const format = isString(collectionFormat) ? collectionFormat : "csv";

    const usual =
      location === "query" || location === "formData" ? "form" : "simple";

    return {
      style: collectionStyles.get(format) ?? usual,
      explode: format === "multi",
    };
  }

  return parameterStyle(data);
};

const schemaFor = (graph: Graph, node: NodeRef) => {
  const data = fields(node);

  if (data["schema"] !== undefined) {
    return graph.child(node, "schema");
  }

  if (data["type"] === "file") {
    return { ...node, value: { ...data, type: "string", format: "binary" } };
  }

  return node;
};

const parameterValue = (graph: Graph, node: NodeRef) => {
  const data = fields(node);

  if (data["content"] === undefined || graph.dialect === "2.0") {
    return {
      schema: schemaFor(graph, node),
      ...serialisation(data, graph.dialect === "2.0"),
    };
  }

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
      "Use either a parameter schema or a single content media type.",
      node.location
    );
  }

  return {
    schema: graph.child(content, type, "schema"),
    ...(isJsonMediaType(type) && { encoding: "json" as const }),
  };
};

const formBody = (
  graph: Graph,
  operation: NodeRef,
  form: Map<string, NodeRef>
) => {
  const required: string[] = [];

  const nodes = new Map<string, NodeRef>();

  const properties = Object.fromEntries(
    [...form].map(([name, node]) => {
      if (fields(node)["required"] === true) {
        required.push(name);
      }

      const field = schemaFor(graph, node);
      nodes.set(name, field);

      return [name, field.value === undefined ? {} : field.value];
    })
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

  const hasFiles = [...form.values()].some(
    (node) => fields(node)["type"] === "file"
  );

  const fallback = hasFiles
    ? "multipart/form-data"
    : "application/x-www-form-urlencoded";

  const types = mediaTypes(graph, operation, "consumes", fallback);

  const arrays = [...form].filter(
    ([, node]) => fields(node)["type"] === "array"
  );

  return {
    required: required.length > 0,
    content: types.map((type) => {
      const item = media(graph, type, schema);

      if (
        arrays.length &&
        mediaType(type) === "application/x-www-form-urlencoded"
      ) {
        item.urlEncoded = Object.fromEntries(
          arrays.map(([name, node]) => [
            name,
            serialisation(fields(node), true),
          ])
        );
      }

      return item;
    }),
  };
};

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
      ...description(fields(body)),
      content: types.map((type) => media(graph, type, schema)),
    };
  }

  return undefined;
};

const ignoredHeaders = new Set(["accept", "authorization", "content-type"]);

const merged = (graph: Graph, path: NodeRef, operation: NodeRef) => {
  const result = new Map<string, ReturnType<typeof follow>>();

  for (const origin of [path, operation]) {
    const group = graph.child(origin, "parameters");

    if (!Array.isArray(group.value)) {
      continue;
    }

    for (const key of Object.keys(group.value)) {
      const parameter = follow(graph, graph.child(group, key), "parameters");
      const { in: location, name } = fields(parameter.node);

      let normalised = name;

      if (location === "header" && isString(name)) {
        normalised = name.toLowerCase();

        if (graph.dialect !== "2.0" && ignoredHeaders.has(normalised)) {
          continue;
        }
      }

      result.set(JSON.stringify([location, normalised]), parameter);
    }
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
  const swagger = graph.dialect === "2.0";

  for (const { node, ...docs } of merged(graph, path, operation)) {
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
      form.set(name, node);
    } else if (isParameterLocation(location)) {
      parameters.push({
        name,
        in: location,
        required: location === "path" || data["required"] === true,
        ...parameterValue(graph, node),
        ...docs,
      });
    } else {
      throw new GenerationError(
        "INPUT_PARAMETER",
        "Unknown parameter location.",
        node.location
      );
    }
  }

  const body = swagger
    ? swaggerBody(graph, operation, bodies, form, report)
    : requestBody(graph, operation);

  return { parameters, ...(body && { body }) };
};
