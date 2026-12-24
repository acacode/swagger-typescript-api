import type { ExtensionValue } from "../api/contracts.ts";
import { isRecord, isString, strings } from "../input/values.ts";
import { GenerationError } from "../ir.ts";
import type {
  ApiModel,
  Graph,
  JsonValue,
  NodeRef,
  Operation,
  Parameter,
  Raw,
  Report,
} from "../ir.ts";
import { description, follow, responses } from "./content.ts";
import { additionalMethodError } from "./methods.ts";
import { inputs, pathBindingError } from "./parameters.ts";
import { fields, supportsMethod } from "./positions.ts";
import { securityFor } from "./security.ts";
import { tagDefinitions } from "./tags.ts";

function extensionReader() {
  const copies = new WeakMap<object, ExtensionValue>();

  function copy(value: JsonValue): ExtensionValue {
    if (!Array.isArray(value) && !isRecord(value)) {
      return value;
    }

    const cached = copies.get(value);

    if (cached !== undefined) {
      return cached;
    }

    const result = Object.freeze(
      Array.isArray(value)
        ? value.map(copy)
        : Object.fromEntries(
            Object.entries(value).map(([key, item]) => [key, copy(item)])
          )
    );

    copies.set(value, result);

    return result;
  }

  return (operation: Raw) =>
    Object.freeze(
      Object.fromEntries(
        Object.entries(operation)
          .filter(([key]) => key.startsWith("x-"))
          .map(([key, value]) => [key, copy(value)])
      )
    );
}

const legacyPlaceholder = /\{(?<name>[\w.-]+)\}/gu;
const serverPlaceholder = /\{(?<name>[^{}]+)\}/gu;

const remoteServer = (path: string, node: NodeRef) => {
  const url = URL.parse(path, node.location.uri);

  return url && (url.protocol === "http:" || url.protocol === "https:")
    ? url.href
    : undefined;
};

function defaultServer(origin: NodeRef) {
  const server = remoteServer("/", origin);

  return server === undefined ? {} : { server };
}

const openApiServer = (graph: Graph, pathItem: NodeRef, operation: NodeRef) => {
  for (const origin of [operation, pathItem, graph.root]) {
    const { servers } = fields(origin);

    if (servers === undefined) {
      continue;
    }

    if (!Array.isArray(servers)) {
      return {};
    }

    if (servers.length === 0) {
      return defaultServer(origin);
    }

    const node = graph.child(origin, "servers", 0);
    const { url, name } = fields(node);

    if (!isString(url)) {
      return {};
    }

    const unique = graph.dialect.uniqueTemplateExpressions;
    const placeholder = unique ? serverPlaceholder : legacyPlaceholder;
    const seen = new Set<string>();

    const server = url.replaceAll(placeholder, (_, key: string) => {
      if (unique && seen.has(key)) {
        throw new GenerationError(
          "INPUT_SERVER",
          `Repeated server variable {${key}}.`,
          graph.child(node, "url").location
        );
      }

      seen.add(key);
      const fallback = graph.child(node, "variables", key, "default");

      if (!isString(fallback.value)) {
        throw new GenerationError(
          "INPUT_SERVER",
          "Server variables require string defaults.",
          fallback.location
        );
      }

      return fallback.value;
    });

    return {
      server: URL.canParse(server)
        ? server
        : (remoteServer(server, node) ?? server),
      ...(graph.dialect.fields.server.includes("name") &&
        isString(name) && { serverName: name }),
    };
  }

  return defaultServer(graph.root);
};

const trimSlashes = (path: string) => {
  let end = path.length;

  while (end > 0 && path[end - 1] === "/") {
    end -= 1;
  }

  return path.slice(0, end);
};

function swaggerRoutes(graph: Graph, report: Report) {
  const { host, basePath } = fields(graph.root);
  const base = isString(basePath) ? trimSlashes(basePath) : "";
  const hosted = isString(host) && host.length > 0;

  const fallback = graph.root.location.uri.startsWith("http:")
    ? "http"
    : "https";

  const warned = new Set<string>();

  return (path: string, operation: NodeRef) => {
    const override = fields(operation)["schemes"];

    const owner =
      override === undefined || override === null ? graph.root : operation;

    const declared = strings(fields(owner)["schemes"]);

    const protocol =
      declared.length === 0
        ? fallback
        : declared.find((scheme) => scheme === "https" || scheme === "http");

    if (hosted && protocol !== undefined) {
      return { server: `${protocol}://${host}${base}`, path };
    }

    if (protocol === undefined && !warned.has(owner.id)) {
      warned.add(owner.id);
      report({
        code: "INPUT_SERVER",
        severity: "warning",
        message:
          "Swagger schemes include neither http nor https. Supply an absolute HTTP(S) baseUrl to use Fetch.",
        source: graph.child(owner, "schemes").location,
      });
    }

    return { path: hosted ? path : base + path };
  };
}

const pathOwner = (graph: Graph, entry: NodeRef, key: string) => {
  let current = entry;

  while (fields(current)[key] === undefined) {
    const ref = fields(current)["$ref"];

    if (!isString(ref)) {
      break;
    }

    current = graph.resolve(current, ref, "pathItems");
  }

  return current;
};

const colonSegment = /^:(?<name>[\w.-]+)(?<suffix>:.*)?$/u;

const normalisePath = (
  path: string,
  operation: NodeRef,
  parameters: Parameter[],
  report: Report
) =>
  path
    .split("/")
    .map((segment) => {
      const groups = colonSegment.exec(segment)?.groups;
      const name = groups?.["name"];

      if (name === undefined || name === "") {
        return segment;
      }

      if (
        !parameters.some(
          (parameter) => parameter.in === "path" && parameter.name === name
        )
      ) {
        const schema = {
          ...operation,
          id: `${operation.id}/@path/${name}`,
          value: { type: "string" },
        };

        parameters.push({ name, schema, in: "path", required: true });
        report({
          code: "INPUT_IMPLICIT_PATH",
          severity: "warning",
          message: `Inferred a required string parameter for :${name}.`,
          source: operation.location,
        });
      }

      const suffix = groups?.["suffix"] ?? "";

      return `{${name}}${suffix === ":" ? "" : suffix}`;
    })
    .join("/");

function* operationsAt(graph: Graph, entry: NodeRef, report: Report) {
  for (const method of graph.dialect.operationKeys) {
    const operation = graph.child(pathOwner(graph, entry, method), method);

    if (operation.value === undefined) {
      continue;
    }

    const wireMethod = method.toUpperCase();

    if (!supportsMethod(graph, method)) {
      report({
        code: "INPUT_LEGACY",
        severity: "warning",
        message: `Using ${wireMethod} outside its declared specification version.`,
        source: operation.location,
      });
    }

    yield { operation, method, wireMethod };
  }

  if (!graph.dialect.additionalOperations) {
    return;
  }

  const key = "additionalOperations";
  const group = graph.child(pathOwner(graph, entry, key), key);

  if (group.value === undefined) {
    return;
  }

  if (!isRecord(group.value)) {
    throw new GenerationError(
      "INPUT_OPERATION",
      "Expected additionalOperations to be a map of HTTP methods.",
      group.location
    );
  }

  for (const method of Object.keys(group.value)) {
    const operation = graph.child(group, method);
    const error = additionalMethodError(graph.dialect, method);

    if (error !== null) {
      throw new GenerationError("INPUT_OPERATION", error, operation.location);
    }

    yield { operation, method, wireMethod: method };
  }
}

function reportIncoming(graph: Graph, callbacks: NodeRef[], report: Report) {
  const seen = new Set<string>();

  function visit(paths: NodeRef, kind: "webhook" | "callback") {
    for (const key of Object.keys(fields(paths))) {
      if (kind === "callback" && key.startsWith("x-")) {
        continue;
      }

      const entry = graph.child(paths, key);

      for (const { operation, wireMethod } of operationsAt(
        graph,
        entry,
        report
      )) {
        const id = `${kind}:${operation.id}`;

        if (seen.has(id)) {
          continue;
        }

        seen.add(id);
        report({
          code: kind === "webhook" ? "INPUT_WEBHOOK" : "INPUT_CALLBACK",
          severity: "warning",
          message: `Skipped incoming ${wireMethod} ${kind}. Only operations under paths are generated.`,
          source: operation.location,
        });

        if (fields(operation)["callbacks"] !== undefined) {
          callbacks.push(graph.child(operation, "callbacks"));
        }
      }
    }
  }

  visit(graph.child(graph.root, "webhooks"), "webhook");

  for (const group of callbacks) {
    for (const name of Object.keys(fields(group))) {
      const entry = graph.child(group, name);
      visit(follow(graph, entry, "callbacks").node, "callback");
    }
  }
}

function operationReader(graph: Graph, callbacks: NodeRef[], report: Report) {
  const swaggerRoute = graph.dialect.swagger
    ? swaggerRoutes(graph, report)
    : undefined;

  const extensions = extensionReader();

  return (path: string, entry: NodeRef): Operation[] => {
    const result: Operation[] = [];
    const pathParameters = pathOwner(graph, entry, "parameters");
    const pathServers = pathOwner(graph, entry, "servers");

    for (const { operation, method, wireMethod } of operationsAt(
      graph,
      entry,
      report
    )) {
      if (!isRecord(operation.value)) {
        throw new GenerationError(
          "INPUT_OPERATION",
          "Expected an operation object.",
          operation.location
        );
      }

      const { operationId, deprecated, tags, summary } = operation.value;

      if (operation.value["callbacks"] !== undefined) {
        callbacks.push(graph.child(operation, "callbacks"));
      }

      const route = swaggerRoute
        ? swaggerRoute(path, operation)
        : { path, ...openApiServer(graph, pathServers, operation) };

      const request = inputs(graph, pathParameters, operation, report);

      const normalised = normalisePath(
        route.path,
        operation,
        request.parameters,
        report
      );

      const error = pathBindingError(
        graph.dialect,
        normalised,
        request.parameters
      );

      if (error !== null) {
        throw new GenerationError("INPUT_PARAMETER", error, operation.location);
      }

      result.push({
        source: operation.location,
        method,
        wireMethod,
        ...route,
        path: normalised,
        ...(isString(operationId) && { operationId }),
        deprecated: deprecated === true,
        extensions: extensions(operation.value),
        ...(isString(summary) && { summary }),
        ...description(operation.value),
        tags: strings(tags),
        ...request,
        responses: responses(graph, operation, report),
        ...securityFor(graph, operation),
      });
    }

    return result;
  };
}

export const normalise = (graph: Graph, report: Report): ApiModel => {
  const { root } = graph;

  const group = graph.dialect.swagger
    ? graph.child(root, "definitions")
    : graph.child(root, "components", "schemas");

  const schemas = new Map(
    Object.keys(fields(group)).map((name) => [name, graph.child(group, name)])
  );

  const paths = graph.child(root, "paths");
  const operations: Operation[] = [];
  const callbacks: NodeRef[] = [];
  const operationsFor = operationReader(graph, callbacks, report);

  for (const key of Object.keys(fields(paths))) {
    if (key.startsWith("x-")) {
      continue;
    }

    const entry = graph.child(paths, key);
    const path = key.startsWith("/") ? key : `/${key}`;

    if (path !== key) {
      report({
        code: "INPUT_LEGACY",
        severity: "warning",
        message: `Added a missing leading slash to path "${key}".`,
        source: entry.location,
      });
    }

    operations.push(...operationsFor(path, entry));
  }

  if (!graph.dialect.swagger) {
    reportIncoming(graph, callbacks, report);
  }

  return { graph, schemas, operations, tagDefinitions: tagDefinitions(graph) };
};
