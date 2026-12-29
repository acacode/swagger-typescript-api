import { consola } from "consola";
import { compact, flattenDeep, isEqual, mapValues, uniq } from "es-toolkit";
import { camelCase, get, reduce } from "es-toolkit/compat";
import * as ts from "typescript";
import { callFunction } from "yummies/common";
import { typeGuard } from "yummies/type-guard";
import type { AnyObject } from "yummies/types";
import type {
  GenerateApiConfiguration,
  ParsedRoute,
  ParsedSchema,
  RequestResponseInfo,
  RouteLinkInfo,
  RouteNameInfo,
  SchemaTypeEnumContent,
  SchemaTypeObjectContent,
  SchemaTypePrimitiveContent,
} from "../../types/index.js";
import type { CodeGenConfig } from "../configuration.js";
import {
  DEFAULT_BODY_ARG_NAME,
  RESERVED_BODY_ARG_NAMES,
  RESERVED_HEADER_ARG_NAMES,
  RESERVED_PATH_ARG_NAMES,
  RESERVED_QUERY_ARG_NAMES,
} from "../constants.js";
import type { ResolvedSwaggerSchema } from "../resolved-swagger-schema.js";
import type { SchemaComponentsMap } from "../schema-components-map.js";
import type { SchemaParserFabric } from "../schema-parser/schema-parser-fabric.js";
import type { SchemaUtils } from "../schema-parser/schema-utils.js";
import type { TemplatesWorker } from "../templates-worker.js";
import type { TypeNameFormatter } from "../type-name-formatter.js";
import { escapeJsTemplateLiteralStatic } from "../util/escape-js-template-literal-with-path-params.js";
import { generateId } from "../util/id.js";
import { pascalCase } from "../util/pascal-case.js";
import { SpecificArgNameResolver } from "./util/specific-arg-name-resolver.js";

const CONTENT_KIND = {
  JSON: "JSON",
  JSON_API: "JSON_API",
  URL_ENCODED: "URL_ENCODED",
  FORM_DATA: "FORM_DATA",
  IMAGE: "IMAGE",
  OTHER: "OTHER",
  TEXT: "TEXT",
};

function resolveBodyArgumentName(
  resolver: SpecificArgNameResolver,
  name: string,
) {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    name,
  );
  const token = scanner.scan();
  const identifier = scanner.getTokenValue();
  if (
    scanner.getTextPos() === name.length &&
    (token === ts.SyntaxKind.Identifier ||
      (token > ts.SyntaxKind.LastFutureReservedWord &&
        token <= ts.SyntaxKind.LastKeyword)) &&
    token !== ts.SyntaxKind.AwaitKeyword &&
    identifier !== "eval" &&
    identifier !== "arguments"
  ) {
    const resolved = resolver.resolve([identifier, ...RESERVED_BODY_ARG_NAMES]);
    return resolved === identifier ? name : resolved;
  }
  return resolver.resolve(RESERVED_BODY_ARG_NAMES);
}

function hasFileField(content: string, fileTypes: string[]) {
  if (!fileTypes.some((type) => content.includes(type))) return false;

  const source = ts.createSourceFile(
    "body.ts",
    `type Body = ${content}`,
    ts.ScriptTarget.Latest,
  );

  const hasFileType = (node: ts.Node): boolean => {
    if (ts.isTypeNode(node) && fileTypes.includes(node.getText(source))) {
      return true;
    }
    if (ts.isUnionTypeNode(node)) {
      const ends = new Set(node.types.map((member) => member.end));
      for (const member of node.types) {
        const start = member.getStart(source);
        if (
          fileTypes.some(
            (type) =>
              ends.has(start + type.length) &&
              source.text.startsWith(type, start),
          )
        ) {
          return true;
        }
      }
    }
    return !!ts.forEachChild(node, hasFileType);
  };

  const visit = (node: ts.Node): boolean =>
    ts.isPropertySignature(node) && node.type
      ? hasFileType(node.type)
      : !!ts.forEachChild(node, visit);

  return visit(source);
}

/**
 * When a colliding extract name is repeatedly resolved, cap iterations so a resolver
 * bug cannot loop forever. In practice 1–2 attempts are enough (suffix list is short).
 */
const MAX_EXTRACT_SCHEMA_KEY_COLLISION_ATTEMPTS = 32;

export class SchemaRoutes {
  schemaUtils: SchemaUtils;
  FORM_DATA_TYPES: string[] = [];

  routes: ParsedRoute[] = [];
  // Counts per `${pascalCase(moduleName)}|${typeNamespaceBase}` so
  // preserved operationIds that PascalCase-collide (e.g. `sample_getInfo`
  // and `sampleGetInfo`) still get unique route-type namespaces.
  routeTypeNamespaceDuplicatesMap = new Map<string, number>();
  usedRouteTypeNamespaces = new Set<string>();
  hasSecurityRoutes = false;
  hasQueryRoutes = false;
  hasFormDataRoutes = false;

  constructor(
    public config: CodeGenConfig,
    public schemaParserFabric: SchemaParserFabric,
    public schemaComponentsMap: SchemaComponentsMap,
    public templatesWorker: TemplatesWorker,
    public typeNameFormatter: TypeNameFormatter,
  ) {
    this.schemaUtils = this.schemaParserFabric.schemaUtils;

    this.FORM_DATA_TYPES = uniq([
      this.schemaUtils.getSchemaType({ type: "string", format: "file" }),
      this.schemaUtils.getSchemaType({ type: "string", format: "binary" }),
    ]);
  }

  /**
   * `extractResponseBody` / `extractResponseError` / `extractRequestParams` call
   * `createParsedComponent`, which registers `#/components/schemas/<typeName>`. If that
   * key already exists (e.g. `MergeFluffyData` in definitions, or a request-body model
   * named `GetOrderParams` next to a `getOrder` operation), the map entry would be
   * overwritten unless we pick another name via `resolveTypeName` after reserving the
   * colliding one.
   *
   * `getComponents` may be missing in narrow unit tests that pass a stub map.
   *
   * `resolveTypeName` ends in `NameResolver.resolve`, which **reserves** the chosen
   * string when `shouldReserve` is true (default). So after a colliding first pick,
   * the next `resolveTypeName` skips that variant. The extra `reserve([typeName])`
   * is still needed when callers pass `shouldReserve: false` — then the first pick
   * is not auto-reserved and we must block it before retrying.
   */
  extractTypeNameWithoutSchemaKeyCollision = (
    routeNameUsage: string,
    // Mirrors `SchemaUtils.resolveTypeName` options (loosely typed in this file).
    options: any,
  ) => {
    const refFor = (name: string) =>
      this.schemaComponentsMap.createRef(["components", "schemas", name]);
    const existingComponents =
      callFunction(this.schemaComponentsMap.getComponents) ?? [];
    const collides = (name: string | null) =>
      !!name && existingComponents.some((c) => c.$ref === refFor(name));

    let typeName = this.schemaUtils.resolveTypeName(routeNameUsage, options);
    for (
      let attempt = 0;
      attempt < MAX_EXTRACT_SCHEMA_KEY_COLLISION_ATTEMPTS;
      attempt++
    ) {
      if (!collides(typeName)) break;
      this.config.componentTypeNameResolver.reserve([typeName as string]);
      typeName = this.schemaUtils.resolveTypeName(routeNameUsage, options);
    }
    return typeName;
  };

  createRequestsMap = (
    resolvedSwaggerSchema: ResolvedSwaggerSchema,
    routesByMethod,
  ) => {
    const parameters = get(routesByMethod, "parameters");

    const result = {};
    for (const [method, requestInfo] of Object.entries(routesByMethod)) {
      if (method.startsWith("x-") || ["parameters"].includes(method)) {
        continue;
      }

      if (method === "$ref") {
        const refData = resolvedSwaggerSchema.getRef(requestInfo);
        if (typeGuard.isObject(refData)) {
          Object.assign(
            result,
            this.createRequestsMap(resolvedSwaggerSchema, refData),
          );
        }
        continue;
      }

      const mergedParameters = new Map<string | AnyObject, AnyObject>();
      for (const parameter of compact([
        ...(parameters || []),
        ...((requestInfo as any).parameters || []),
      ])) {
        const resolved = this.resolveRouteObject(parameter, (ref) =>
          resolvedSwaggerSchema.getRef(ref),
        );
        const key =
          resolved.in && typeof resolved.name === "string"
            ? JSON.stringify([resolved.in, resolved.name])
            : parameter;
        mergedParameters.set(key, parameter);
      }

      result[method] = {
        ...(requestInfo as object),
        parameters: [...mergedParameters.values()],
      };
    }

    return result;
  };

  parseRouteName = (rawRoute) => {
    const routeName =
      this.config.hooks.onPreBuildRoutePath(rawRoute) || rawRoute;

    // TODO forbid leading symbols [\]^` in a major release (allowed yet for backwards compatibility)
    // `:paramName` is an Express-style param only at the start of a path segment;
    // a mid-segment colon (e.g. AIP-136 `/v1/items:search`) is a literal suffix.
    const pathParamMatches = (routeName || "").match(
      /({[\w[\\\]^`][-_.\w]*})|((?<=^|\/):[\w[\\\]^`][-_.\w]*(?::(?=\/|$))?)/g,
    );

    // used in case when path parameters is not declared in requestInfo.parameters ("in": "path")
    const pathParams: any[] = [];
    for (const match of pathParamMatches || []) {
      const paramName = match.replace(/\{|\}|:/g, "");

      if (!paramName) continue;

      if (paramName.includes("-")) {
        consola.warn("wrong path param name", paramName);
      }

      pathParams.push({
        $match: match,
        name: camelCase(paramName),
        required: true,
        type: "string",
        description: "",
        schema: {
          type: "string",
        },
        in: "path",
      });
    }

    const escapedRouteName = escapeJsTemplateLiteralStatic(routeName || "");

    let fixedRoute = pathParams.reduce((fixedRoute, pathParam, i, arr) => {
      const insertion =
        this.config.hooks.onInsertPathParam(
          pathParam.name,
          i,
          arr,
          fixedRoute,
        ) || pathParam.name;
      // a leading `:param` has no `/` before it
      const prefix =
        pathParam.$match.startsWith(":") &&
        !fixedRoute.startsWith(pathParam.$match)
          ? "/"
          : "";
      return fixedRoute.replace(
        `${prefix}${pathParam.$match}`,
        `${prefix}\${${insertion}}`,
      );
    }, escapedRouteName);

    const queryParamMatches = fixedRoute.match(/(\{\?.*\})/g);
    const queryParams: any[] = [];

    if (queryParamMatches?.length) {
      for (const match of queryParamMatches) {
        fixedRoute = fixedRoute.replace(match, "");
      }

      const paramNames = uniq(
        queryParamMatches
          .join(",")
          .replace(/(\{\?)|(\})|\s/g, "")
          .split(","),
      );

      for (const paramName of paramNames) {
        if (typeof paramName === "string" && paramName.includes("-")) {
          consola.warn("wrong query param name", paramName);
        }

        queryParams.push({
          $match: paramName,
          name:
            typeof paramName === "string"
              ? camelCase(paramName)
              : camelCase(String(paramName)),
          required: true,
          type: "string",
          description: "",
          schema: {
            type: "string",
          },
          in: "query",
        });
      }
    }

    const result = {
      originalRoute: rawRoute || "",
      route: fixedRoute,
      pathParams,
      queryParams,
    };

    return this.config.hooks.onBuildRoutePath(result) || result;
  };

  private resolveRouteObject(
    value: AnyObject,
    lookup: (ref: string) => unknown = (ref) =>
      this.schemaComponentsMap.get(ref)?.rawTypeData,
  ): AnyObject {
    if (typeof value?.$ref !== "string") return value;

    // Route metadata needs the concrete object. Leave the schemas inside it as references.
    const visited = new Set<string>();
    let current = value;
    while (typeof current.$ref === "string") {
      if (visited.has(current.$ref)) return value;
      visited.add(current.$ref);
      const target = lookup(current.$ref);
      if (!typeGuard.isObject(target)) return value;
      current = target;
    }
    return current;
  }

  private resolveBodyAlias(value: AnyObject): AnyObject {
    const target = this.schemaUtils.getSchemaRefType(value)?.rawTypeData;
    // Direct references already have their own naming and extraction rules.
    if (!target || !this.schemaUtils.isRefSchema(target)) return value;

    const body = this.resolveRouteObject(target);
    return body.content ? body : value;
  }

  getRouteParams = (
    routeInfo,
    pathParamsFromRouteName,
    queryParamsFromRouteName,
  ) => {
    const { parameters } = routeInfo;

    const routeParams = {
      path: [],
      header: [],
      body: [],
      query: [],
      formData: [],
      cookie: [],
    };

    for (const parameter of parameters || []) {
      const resolved = this.resolveRouteObject(parameter);
      if (!resolved.in) continue;

      const routeParam = { ...resolved, ...resolved.schema };
      if (parameter.required && !routeParam.required) {
        routeParam.required = parameter.required;
      }
      routeParams[routeParam.in] ??= [];

      if (routeParam.in === "path") {
        if (!routeParam.name) continue;

        routeParam.name = camelCase(routeParam.name);
      }

      routeParams[routeParam.in].push(routeParam);
    }

    // used in case when path parameters is not declared in requestInfo.parameters ("in": "path")
    for (const pathParam of pathParamsFromRouteName) {
      const alreadyExist = routeParams.path.some(
        (parameter) => parameter.name === pathParam.name,
      );

      if (!alreadyExist) {
        routeParams.path.push(pathParam);
      }
    }

    // used in case when path parameters is not declared in requestInfo.parameters ("in": "path")
    for (const queryParam of queryParamsFromRouteName) {
      const alreadyExist = routeParams.query.some(
        (parameter) => parameter.name === queryParam.name,
      );

      if (!alreadyExist) {
        routeParams.query.push(queryParam);
      }
    }

    return routeParams;
  };

  getContentTypes = (requestInfo, extraContentTypes) => {
    const requestInfoArray = Array.isArray(requestInfo)
      ? requestInfo
      : Object.values(requestInfo || {});
    return uniq(
      compact([
        ...(extraContentTypes || []),
        ...flattenDeep(
          requestInfoArray.map(
            (requestInfoData) =>
              requestInfoData && Object.keys(requestInfoData?.content || {}),
          ),
        ),
      ]),
    );
  };

  getContentKind = (contentTypes) => {
    if (contentTypes.includes("application/vnd.api+json")) {
      return CONTENT_KIND.JSON_API;
    }

    if (
      contentTypes.some((contentType) =>
        contentType.startsWith("application/json"),
      ) ||
      contentTypes.some((contentType) => contentType.endsWith("+json"))
    ) {
      return CONTENT_KIND.JSON;
    }

    if (contentTypes.includes("application/x-www-form-urlencoded")) {
      return CONTENT_KIND.URL_ENCODED;
    }

    if (contentTypes.includes("multipart/form-data")) {
      return CONTENT_KIND.FORM_DATA;
    }

    if (contentTypes.some((contentType) => contentType.includes("image/"))) {
      return CONTENT_KIND.IMAGE;
    }

    if (contentTypes.some((contentType) => contentType.startsWith("text/"))) {
      return CONTENT_KIND.TEXT;
    }

    return CONTENT_KIND.OTHER;
  };

  /** True when response produces only binary media types (e.g. file download). */
  isBinaryOnlyContentTypes = (contentTypes: string[]) =>
    !!contentTypes?.length &&
    contentTypes.every((ct) => this.schemaUtils.isBinaryLikeMimeType(ct));

  isSuccessStatus = (status) =>
    (this.config.defaultResponseAsSuccess && status === "default") ||
    (+status >= this.config.successResponseStatusRange[0] &&
      +status <= this.config.successResponseStatusRange[1]) ||
    status === "2xx";

  getSchemaFromRequestType = (requestInfo) => {
    const content = get(requestInfo, "content");

    if (!content) return null;

    /* content: { "multipart/form-data": { schema: {...} }, "application/json": { schema: {...} } } */

    /* for example: dataType = "multipart/form-data" */
    for (const dataType in content) {
      if (content[dataType]?.schema) {
        return {
          ...content[dataType].schema,
          dataType,
        };
      }
    }

    return null;
  };

  getTypeFromRequestInfo = ({
    requestInfo,
    parsedSchemas,
    operationId,
    defaultType,
    typeName,
  }) => {
    // TODO: make more flexible pick schema without content type
    const schema = this.getSchemaFromRequestType(requestInfo);
    const refTypeInfo =
      this.schemaParserFabric.schemaUtils.getSchemaRefType(requestInfo);

    if (schema) {
      const content = this.schemaParserFabric.getInlineParseContent(
        schema,
        typeName,
        [operationId],
      );
      const foundedSchemaByName = parsedSchemas.find(
        (parsedSchema) =>
          this.typeNameFormatter.format(parsedSchema.name) === content,
      );
      const foundSchemaByContent = parsedSchemas.find((parsedSchema) =>
        isEqual(parsedSchema.content, content),
      );

      const foundSchema = foundedSchemaByName || foundSchemaByContent;

      return foundSchema
        ? this.typeNameFormatter.format(foundSchema.name)
        : content;
    }

    if (refTypeInfo) {
      // const refTypeWithoutOpId = refType.replace(operationId, '');
      // const foundedSchemaByName = _.find(parsedSchemas, ({ name }) => name === refType || name === refTypeWithoutOpId)

      // TODO:HACK fix problem of swagger2openapi
      const typeNameWithoutOpId = refTypeInfo.typeName.replace(operationId, "");
      if (parsedSchemas.find((schema) => schema.name === typeNameWithoutOpId)) {
        return this.typeNameFormatter.format(typeNameWithoutOpId);
      }

      switch (refTypeInfo.componentName) {
        case "schemas":
          return this.typeNameFormatter.format(refTypeInfo.typeName);
        case "responses":
        case "requestBodies":
          return this.schemaParserFabric.getInlineParseContent(
            this.getSchemaFromRequestType(refTypeInfo.rawTypeData),
            refTypeInfo.typeName || null,
            [operationId],
          );
        default:
          return this.schemaParserFabric.getInlineParseContent(
            refTypeInfo.rawTypeData,
            refTypeInfo.typeName || null,
            [operationId],
          );
      }
    }

    return defaultType || this.config.Ts.Keyword.Any;
  };

  getRequestInfoTypes = ({
    requestInfos,
    parsedSchemas,
    operationId,
    defaultType,
    resolvedSwaggerSchema,
  }) => {
    const result: any[] = [];

    for (const [status, requestInfo] of Object.entries(requestInfos || {})) {
      // content types are derived from response `content` keys; never mix in operationId
      const contentTypes = this.getContentTypes([requestInfo]);
      const links = this.getRouteLinksFromResponse(
        resolvedSwaggerSchema,
        requestInfo,
        status,
      );

      result.push({
        ...((requestInfo as object) || {}),
        contentTypes: contentTypes,
        contentKind: this.getContentKind(contentTypes),
        type: this.schemaParserFabric.schemaUtils.safeAddNullToType(
          requestInfo,
          // @ts-expect-error TS(2345) FIXME: Argument of type '{ requestInfo: any; parsedSchema... Remove this comment to see the full error message
          this.getTypeFromRequestInfo({
            requestInfo,
            parsedSchemas,
            operationId,
            defaultType,
          }),
        ),
        description: this.schemaParserFabric.schemaFormatters.formatDescription(
          (requestInfo as any).description || "",
          true,
        ),
        links,
        status: Number.isNaN(+status) ? status : +status,
        isSuccess: this.isSuccessStatus(status),
      });
    }

    return result;
  };

  getRouteLinksFromResponse = (
    resolvedSwaggerSchema: ResolvedSwaggerSchema,
    responseInfo: AnyObject,
    status: string,
  ): RouteLinkInfo[] => {
    const links = get(responseInfo, "links");
    if (!typeGuard.isObject(links)) {
      return [];
    }

    return reduce(
      links,
      (acc, linkInfo, linkName) => {
        if (!typeGuard.isObject(linkInfo)) {
          return acc;
        }

        const normalizedLinkInfo = this.resolveRouteObject(linkInfo, (ref) =>
          resolvedSwaggerSchema.getRef(ref),
        );

        const operationId =
          typeof normalizedLinkInfo.operationId === "string"
            ? normalizedLinkInfo.operationId
            : undefined;
        const operationRef =
          typeof normalizedLinkInfo.operationRef === "string"
            ? normalizedLinkInfo.operationRef
            : typeof linkInfo.$ref === "string"
              ? linkInfo.$ref
              : undefined;

        if (!operationId && !operationRef) {
          return acc;
        }

        const parameters = typeGuard.isObject(normalizedLinkInfo.parameters)
          ? mapValues(normalizedLinkInfo.parameters, (value) => String(value))
          : undefined;

        acc.push({
          status: Number.isNaN(+status) ? status : +status,
          name: String(linkName),
          operationId,
          operationRef,
          parameters,
        });

        return acc;
      },
      [] as RouteLinkInfo[],
    );
  };

  getResponseBodyInfo = (
    routeInfo,
    parsedSchemas,
    resolvedSwaggerSchema,
    pathName?: string,
    method?: string,
  ) => {
    const { produces, operationId } = routeInfo;
    const responses = mapValues(routeInfo.responses ?? {}, (response) =>
      this.resolveBodyAlias(response),
    );

    const contentTypes = this.getContentTypes(responses, [
      ...(produces || []),
      routeInfo["x-accepts"],
    ]);

    const successStatus = Object.keys(responses || {}).find((s) =>
      this.isSuccessStatus(s),
    );
    const successResponseContent =
      successStatus && (responses as AnyObject)?.[successStatus];
    const successContentTypes =
      successResponseContent?.content &&
      typeof successResponseContent.content === "object"
        ? Object.keys(successResponseContent.content)
        : null;

    const originalProduces =
      pathName && method
        ? (resolvedSwaggerSchema.getOriginalProduces(pathName, method) ??
          get(resolvedSwaggerSchema.originalSchema, [
            "paths",
            pathName,
            method,
            "produces",
          ]))
        : undefined;

    const responseInfos = this.getRequestInfoTypes({
      requestInfos: responses,
      parsedSchemas,
      operationId,
      defaultType: this.config.defaultResponseType,
      resolvedSwaggerSchema,
    });
    const links = responseInfos.flatMap(
      (responseInfo) => responseInfo.links || [],
    );

    const successResponse = responseInfos.find(
      (response) => response.isSuccess,
    );
    const errorResponses = responseInfos.filter(
      (response) =>
        !response.isSuccess && response.type !== this.config.Ts.Keyword.Any,
    );

    const handleResponseHeaders = (src) => {
      if (!src) {
        return "headers: {},";
      }
      const headerTypes = Object.fromEntries(
        Object.entries(src).map(([k, v]) => {
          return [k, this.schemaUtils.getSchemaType(v)];
        }),
      );
      const r = `headers: { ${Object.entries(headerTypes)
        .map(([k, v]) => `"${k}": ${v}`)
        .join(",")} },`;
      return r;
    };

    /* Prefer operation-level produces for binary check. After Swagger 2→OAS3 conversion, response content is often filled from global produces (e.g. application/json), so use original schema's produces when available. */
    const typesToCheck =
      (Array.isArray(originalProduces) && originalProduces.length > 0
        ? originalProduces
        : null) ??
      (produces?.length ? produces : null) ??
      (successContentTypes?.length ? successContentTypes : null) ??
      contentTypes;
    const isBinarySuccessType = this.isBinaryOnlyContentTypes(typesToCheck);

    const successType = isBinarySuccessType
      ? this.config.Ts.Keyword.Blob
      : successResponse?.type || this.config.Ts.Keyword.Any;

    return {
      contentTypes,
      responses: responseInfos,
      links,
      typesToCheck,
      success: {
        isBinary: isBinarySuccessType,
        schema: successResponse,
        type: successType,
      },
      error: {
        schemas: errorResponses,
        type:
          this.config.Ts.UnionType(
            errorResponses.map((response) => response.type),
          ) || this.config.Ts.Keyword.Any,
      },
      full: {
        types:
          this.config.Ts.UnionType(
            responseInfos.map(
              (response) => `{
      data: ${response.type}, status: ${response.status}, statusCode: ${
        response.status
      }, statusText: "${response.description}", ${handleResponseHeaders(
        response.headers,
      )} config: {} }`,
            ),
          ) || this.config.Ts.Keyword.Any,
      },
    };
  };

  convertRouteParamsIntoObject = (params) => {
    return params.reduce(
      (objectSchema, schemaPart) => {
        if (!schemaPart || !schemaPart.name) return objectSchema;

        return {
          ...objectSchema,
          properties: {
            ...objectSchema.properties,
            [schemaPart.name]: {
              ...schemaPart,
              ...(schemaPart.schema || {}),
            },
          },
        };
      },
      {
        properties: {},
        type: "object",
      },
    );
  };

  getRequestBodyInfo = (routeInfo, routeParams, parsedSchemas, routeName) => {
    const { consumes, requestBodyName, operationId } = routeInfo;
    const requestBody = this.resolveBodyAlias(routeInfo.requestBody);
    let schema = null;
    let content = null;

    const contentTypes = this.getContentTypes(
      [requestBody],
      [...(consumes || []), routeInfo["x-contentType"]],
    );
    let contentKind = this.getContentKind(contentTypes);

    let typeName = null;

    if (this.config.extractRequestBody) {
      typeName = this.schemaUtils.resolveTypeName(routeName.usage, {
        suffixes: this.config.extractingOptions.requestBodySuffix,
        resolver: this.config.extractingOptions.requestBodyNameResolver,
      });
    }

    if (routeParams.formData.length) {
      contentKind = CONTENT_KIND.FORM_DATA;
      schema = this.convertRouteParamsIntoObject(routeParams.formData);
      content = this.schemaParserFabric.getInlineParseContent(
        schema,
        typeName,
        [operationId],
      );
    } else if (contentKind === CONTENT_KIND.FORM_DATA) {
      schema = this.getSchemaFromRequestType(requestBody);
      content = this.schemaParserFabric.getInlineParseContent(
        schema,
        typeName,
        [operationId],
      );
    } else if (requestBody) {
      schema = this.getSchemaFromRequestType(requestBody);
      content = this.schemaParserFabric.schemaUtils.safeAddNullToType(
        requestBody,
        // @ts-expect-error TS(2345) FIXME: Argument of type '{ requestInfo: any; parsedSchema... Remove this comment to see the full error message
        this.getTypeFromRequestInfo({
          requestInfo: requestBody,
          parsedSchemas,
          operationId,
          typeName,
        }),
      );

      if (hasFileField(content, this.FORM_DATA_TYPES)) {
        contentKind = CONTENT_KIND.FORM_DATA;
      }
    }

    if (schema && !schema.$ref && this.config.extractRequestBody) {
      schema = this.schemaParserFabric.createParsedComponent({
        schema,
        typeName,
        schemaPath: [operationId],
      });

      if (schema?.typeData) {
        schema.typeData.isExtractedRequestBody = true;
      }
      content = this.schemaParserFabric.getInlineParseContent({
        $ref: schema.$ref,
      });
    }

    if (
      schema &&
      schema.typeData &&
      !schema.typeData.description &&
      requestBody?.description
    ) {
      schema.typeData.description = requestBody.description;
    }

    return {
      ...(requestBody || {}),
      paramName: requestBodyName || requestBody?.name || DEFAULT_BODY_ARG_NAME,
      contentTypes,
      contentKind,
      schema,
      type: content,
      required: !!this.resolveRouteObject(requestBody)?.required,
    };
  };

  createRequestParamsSchema = ({
    queryParams,
    queryObjectSchema,
    pathArgsSchemas,
    extractRequestParams,
    routeName,
  }) => {
    if (
      (!queryParams || !queryParams.length) &&
      (!pathArgsSchemas || !pathArgsSchemas.length)
    )
      return null;

    const pathParams = pathArgsSchemas.reduce((acc, pathArgSchema) => {
      if (pathArgSchema.name) {
        acc[pathArgSchema.name] = {
          ...pathArgSchema,
          in: "path",
        };
      }

      return acc;
    }, {});

    const fixedQueryParams = {};
    const queryObjectProperties = get(queryObjectSchema, "properties") || {};
    for (const [name, property] of Object.entries(queryObjectProperties)) {
      if (name && typeof property === "object") {
        fixedQueryParams[name] = {
          ...property,
          in: "query",
        };
      }
    }

    const schema = {
      ...queryObjectSchema,
      properties: {
        ...fixedQueryParams,
        ...pathParams,
      },
    };

    const fixedSchema = this.config.hooks.onCreateRequestParams(schema);

    if (fixedSchema) return fixedSchema;

    if (extractRequestParams) {
      const generatedTypeName = this.extractTypeNameWithoutSchemaKeyCollision(
        routeName.usage,
        {
          suffixes: this.config.extractingOptions.requestParamsSuffix,
          resolver: this.config.extractingOptions.requestParamsNameResolver,
        },
      );

      const component = this.schemaParserFabric.createParsedComponent({
        typeName: generatedTypeName,
        schema: schema,
      });

      if (component.typeData) {
        component.typeData.isExtractedRequestParams = true;
      }

      return component;
    }

    return schema;
  };

  extractResponseBodyIfItNeeded = (routeInfo, responseBodyInfo, routeName) => {
    if (
      responseBodyInfo.responses.length &&
      responseBodyInfo.success &&
      responseBodyInfo.success.schema
    ) {
      const typeName = this.extractTypeNameWithoutSchemaKeyCollision(
        routeName.usage,
        {
          suffixes: this.config.extractingOptions.responseBodySuffix,
          resolver: this.config.extractingOptions.responseBodyNameResolver,
        },
      );

      const idx = responseBodyInfo.responses.indexOf(
        responseBodyInfo.success.schema,
      );

      const successResponse = responseBodyInfo.success;
      const contentKind = successResponse.schema?.contentKind;
      const actualSchema = this.getSchemaFromRequestType(
        successResponse.schema,
      );

      if (actualSchema && !actualSchema.$ref) {
        successResponse.schema = this.schemaParserFabric.createParsedComponent({
          schema: actualSchema,
          typeName,
          schemaPath: [routeInfo.operationId],
        });
        successResponse.schema.contentKind = contentKind;
        if (successResponse.schema.typeData) {
          successResponse.schema.typeData.isExtractedResponseBody = true;
        }
        successResponse.type = this.schemaParserFabric.getInlineParseContent({
          $ref: successResponse.schema.$ref,
        });

        if (idx > -1) {
          Object.assign(responseBodyInfo.responses[idx], {
            ...successResponse.schema,
            type: successResponse.type,
          });
        }
      } else if (responseBodyInfo.success.isBinary) {
        /* Binary response with $ref or OAS3 content: emit type alias GetXxxData = Blob and use Blob in route (same as isBinarySuccessType in getResponseBodyInfo). */
        const blobSchema = { type: "string", format: "byte" };
        successResponse.schema = this.schemaParserFabric.createParsedComponent({
          schema: blobSchema,
          typeName,
          schemaPath: [routeInfo.operationId],
        });
        successResponse.schema.contentKind = contentKind;
        if (successResponse.schema.typeData) {
          successResponse.schema.typeData.isExtractedResponseBody = true;
        }
        successResponse.type = this.config.Ts.Keyword.Blob;

        if (idx > -1) {
          Object.assign(responseBodyInfo.responses[idx], {
            ...successResponse.schema,
            type: successResponse.type,
          });
        }
      } else if (actualSchema?.$ref) {
        /* Non-binary response with $ref: emit type alias GetXxxData = RefType (e.g. GetPetByIdData = Pet). */
        successResponse.schema = this.schemaParserFabric.createParsedComponent({
          schema: actualSchema,
          typeName,
          schemaPath: [routeInfo.operationId],
        });
        successResponse.schema.contentKind = contentKind;
        if (successResponse.schema.typeData) {
          successResponse.schema.typeData.isExtractedResponseBody = true;
        }
        successResponse.type = this.schemaParserFabric.getInlineParseContent({
          $ref: successResponse.schema.$ref,
        });

        if (idx > -1) {
          Object.assign(responseBodyInfo.responses[idx], {
            ...successResponse.schema,
            type: successResponse.type,
          });
        }
      } else if (
        successResponse.schema &&
        actualSchema === null &&
        (responseBodyInfo.success.type === this.config.Ts.Keyword.Any ||
          responseBodyInfo.success.type === this.config.defaultResponseType)
      ) {
        /* Response with no content schema and type Any/void (e.g. form-url-encoded): preserve legacy extracted type alias (= any). When actualSchema is null but type is a real type (e.g. $ref to components/responses), skip so route keeps the correct type from getResponseBodyInfo. */
        const schema = {};
        successResponse.schema = this.schemaParserFabric.createParsedComponent({
          schema,
          typeName,
          schemaPath: [routeInfo.operationId],
        });
        successResponse.schema.contentKind = contentKind;
        if (successResponse.schema.typeData) {
          successResponse.schema.typeData.isExtractedResponseBody = true;
        }
        successResponse.type = this.schemaParserFabric.getInlineParseContent({
          $ref: successResponse.schema.$ref,
        });

        if (idx > -1) {
          Object.assign(responseBodyInfo.responses[idx], {
            ...successResponse.schema,
            type: successResponse.type,
          });
        }
      }
    }
  };

  extractResponseErrorIfItNeeded = (routeInfo, responseBodyInfo, routeName) => {
    if (
      responseBodyInfo.responses.length &&
      responseBodyInfo.error.schemas &&
      responseBodyInfo.error.schemas.length
    ) {
      const typeName = this.extractTypeNameWithoutSchemaKeyCollision(
        routeName.usage,
        {
          suffixes: this.config.extractingOptions.responseErrorSuffix,
          resolver: this.config.extractingOptions.responseErrorNameResolver,
        },
      );

      const errorResponses: RequestResponseInfo[] = [];
      const errorSchemas = [];
      for (const response of responseBodyInfo.error.schemas) {
        const errorSchema = this.getSchemaFromRequestType(response);
        if (!errorSchema) continue;
        errorResponses.push(response);
        errorSchemas.push(errorSchema);
      }

      if (!errorSchemas.length) return;

      const schema = this.schemaParserFabric.parseSchema(
        {
          oneOf: errorSchemas,
          title: compact(errorSchemas.map((schema) => schema.title)).join(" "),
          description: compact(
            errorSchemas.map((schema) => schema.description),
          ).join("\n"),
        },
        null,
        [routeInfo.operationId],
      );
      const component = this.schemaComponentsMap.createComponent(
        this.schemaComponentsMap.createRef(["components", "schemas", typeName]),
        schema,
      );
      if (component.typeData) {
        component.typeData.isExtractedResponseError = true;
      }
      responseBodyInfo.error.type = this.typeNameFormatter.format(
        component.typeName,
      );
      if (new Set(errorResponses.map((response) => response.type)).size === 1) {
        for (const response of errorResponses) {
          response.type = responseBodyInfo.error.type;
        }
      }
      responseBodyInfo.error.schemas = [component];
    }
  };

  getRouteName = (rawRouteInfo) => {
    const { moduleName } = rawRouteInfo;
    const { routeNameDuplicatesMap, templatesToRender } = this.config;
    const routeNameTemplate = templatesToRender.routeName;

    const routeNameFromTemplate = this.templatesWorker.renderTemplate(
      routeNameTemplate,
      {
        routeInfo: rawRouteInfo,
      },
    );

    // Copied/custom route-name templates may predate this option, so preserve
    // valid-identifier operationIds here as well. The onFormatRouteName hook
    // below can still override the result.
    const preserveRouteName =
      this.config.disableFormatRouteNames ||
      this.config.allowSpecialCharacter ||
      this.config.allowSpecialCharacters;
    const operationId = rawRouteInfo.operationId;
    const routeNameTemplateResult =
      preserveRouteName &&
      typeof operationId === "string" &&
      /^[$_\p{ID_Start}](?:[$_\p{ID_Continue}]|\u200C|\u200D)*$/u.test(
        operationId,
      )
        ? operationId
        : routeNameFromTemplate;

    const routeName =
      this.config.hooks.onFormatRouteName?.(
        rawRouteInfo,
        routeNameTemplateResult,
      ) || routeNameTemplateResult;

    const duplicateIdentifier = `${moduleName}|${routeName}`;

    if (routeNameDuplicatesMap.has(duplicateIdentifier)) {
      routeNameDuplicatesMap.set(
        duplicateIdentifier,
        routeNameDuplicatesMap.get(duplicateIdentifier) + 1,
      );

      consola.warn(
        `Module "${moduleName}" already has method "${routeName}()".`,
        `This method has been renamed to "${
          routeName + routeNameDuplicatesMap.get(duplicateIdentifier)
        }()" to solve conflict names.`,
      );
    } else {
      routeNameDuplicatesMap.set(duplicateIdentifier, 1);
    }

    const duplicates = routeNameDuplicatesMap.get(duplicateIdentifier);

    const routeNameInfo: RouteNameInfo = {
      usage: routeName + (duplicates > 1 ? duplicates : ""),
      original: routeName,
      duplicate: duplicates > 1,
    };

    const createdRouteName =
      this.config.hooks.onCreateRouteName?.(routeNameInfo, rawRouteInfo) ||
      routeNameInfo;

    // The route-type namespace is PascalCase(createdRouteName.usage), but
    // distinct usages can collapse to the same PascalCase name (preserved
    // `sample_getInfo` vs `sampleGetInfo`). Dedupe the namespace itself,
    // so colliding namespaces get a suffix (`SampleGetInfo2`) without
    // renaming the distinct route methods. Compute/dedupe only here, after
    // onCreateRouteName, because the hook may rename `usage` (by mutating
    // routeNameInfo or returning a new object) and templates prefer
    // typeNamespace over deriving it from usage. A hook that explicitly
    // sets typeNamespace keeps that base; it is still deduplicated.
    const typeNamespaceBase =
      createdRouteName.typeNamespace ||
      pascalCase(createdRouteName.usage || routeNameInfo.usage);
    // Route-type namespaces sit inside the PascalCase module namespace,
    // so uniqueness is scoped by that (not the raw module name).
    const typeNamespaceScope = pascalCase(moduleName || "");
    const typeNamespaceIdentifier = `${typeNamespaceScope}|${typeNamespaceBase}`;
    const typeNamespaceDuplicates =
      (this.routeTypeNamespaceDuplicatesMap.get(typeNamespaceIdentifier) ?? 0) +
      1;
    this.routeTypeNamespaceDuplicatesMap.set(
      typeNamespaceIdentifier,
      typeNamespaceDuplicates,
    );
    let typeNamespaceSuffix = typeNamespaceDuplicates;
    let typeNamespace =
      typeNamespaceBase + (typeNamespaceSuffix > 1 ? typeNamespaceSuffix : "");
    // A suffixed name can still collide with a route whose natural
    // PascalCase name ends in that digit (e.g. `sample_getInfo2`).
    while (
      this.usedRouteTypeNamespaces.has(`${typeNamespaceScope}|${typeNamespace}`)
    ) {
      typeNamespaceSuffix += 1;
      typeNamespace = `${typeNamespaceBase}${typeNamespaceSuffix}`;
    }
    this.usedRouteTypeNamespaces.add(`${typeNamespaceScope}|${typeNamespace}`);

    // onCreateRouteName may return a frozen object, so return a copy
    // instead of mutating the hook's result.
    return { ...createdRouteName, typeNamespace };
  };

  parseRouteInfo = (
    rawRouteName,
    routeInfo,
    method,
    resolvedSwaggerSchema: ResolvedSwaggerSchema,
    parsedSchemas,
    routeServers,
  ): ParsedRoute => {
    const { security: globalSecurity } = resolvedSwaggerSchema.usageSchema;
    const { moduleNameIndex, moduleNameFirstTag, extractRequestParams } =
      this.config;
    const {
      operationId,
      requestBody,
      security,
      parameters,
      summary,
      description,
      tags,
      responses,
      requestBodyName,
      produces,
      consumes,
    } = routeInfo;

    routeInfo.servers = routeInfo.servers ?? routeServers;

    const {
      route,
      pathParams: pathParamsFromRouteName,
      queryParams: queryParamsFromRouteName,
    } = this.parseRouteName(rawRouteName);

    const routeId = generateId();
    const firstTag = tags && tags.length > 0 ? tags[0] : null;
    const moduleName =
      moduleNameFirstTag && firstTag
        ? camelCase(firstTag)
        : // @ts-expect-error TS(2345) FIXME: Argument of type 'unknown' is not assignable to pa... Remove this comment to see the full error message
          camelCase(compact(route.split("/"))[moduleNameIndex] || "");
    let hasSecurity = !!globalSecurity?.length;
    if (security) {
      hasSecurity = security.length > 0;
    }

    const routeParams = this.getRouteParams(
      routeInfo,
      pathParamsFromRouteName,
      queryParamsFromRouteName,
    );

    const pathArgs = routeParams.path.map((pathArgSchema) => ({
      name: pathArgSchema.name,
      optional: !pathArgSchema.required,
      // mark it as any for now, because "getInlineParseContent" breaks type names of extracted enums
      type: this.config.Ts.Keyword.Any,
      description: pathArgSchema.description,
    }));
    const pathArgsNames = pathArgs.map((arg) => arg.name);

    const responseBodyInfo = this.getResponseBodyInfo(
      routeInfo,
      parsedSchemas,
      resolvedSwaggerSchema,
      rawRouteName,
      method,
    );

    const rawRouteInfo = {
      ...routeInfo,
      pathArgs,
      operationId,
      method,
      route: rawRouteName,
      moduleName,
      responsesTypes: responseBodyInfo.responses,
      links: responseBodyInfo.links,
      description,
      tags,
      summary,
      responses,
      produces,
      requestBody,
      consumes,
      security,
    };

    const queryObjectSchema = this.convertRouteParamsIntoObject(
      routeParams.query,
    );
    const pathObjectSchema = this.convertRouteParamsIntoObject(
      routeParams.path,
    );
    const headersObjectSchema = this.convertRouteParamsIntoObject(
      routeParams.header,
    );

    const routeName = this.getRouteName(rawRouteInfo);

    const requestBodyInfo = this.getRequestBodyInfo(
      routeInfo,
      routeParams,
      parsedSchemas,
      routeName,
    );

    const requestParamsSchema = this.createRequestParamsSchema({
      queryParams: routeParams.query,
      pathArgsSchemas: routeParams.path,
      queryObjectSchema,
      extractRequestParams,
      routeName,
    });

    if (this.config.extractResponseBody) {
      this.extractResponseBodyIfItNeeded(
        routeInfo,
        responseBodyInfo,
        routeName,
      );
    }
    if (this.config.extractResponseError) {
      this.extractResponseErrorIfItNeeded(
        routeInfo,
        responseBodyInfo,
        routeName,
      );
    }

    const typeName = this.schemaUtils.resolveTypeName(routeName.usage, {
      suffixes: this.config.extractingOptions.requestParamsSuffix,
      resolver: this.config.extractingOptions.requestParamsNameResolver,
      shouldReserve: false,
    });

    const queryType = routeParams.query.length
      ? this.schemaParserFabric.getInlineParseContent(queryObjectSchema, null, [
          typeName,
        ])
      : null;
    const pathType = routeParams.path.length
      ? this.schemaParserFabric.getInlineParseContent(pathObjectSchema, null, [
          typeName,
        ])
      : null;
    const headersType = routeParams.header.length
      ? this.schemaParserFabric.getInlineParseContent(
          headersObjectSchema,
          null,
          [typeName],
        )
      : null;

    const nameResolver = new SpecificArgNameResolver(
      this.config,
      pathArgsNames,
    );

    const specificArgs = {
      query: queryType
        ? {
            name: nameResolver.resolve(RESERVED_QUERY_ARG_NAMES),
            optional: this.schemaParserFabric.parseSchema(
              queryObjectSchema,
              null,
              [routeName.usage],
            ).allFieldsAreOptional,
            type: queryType,
          }
        : void 0,
      body: requestBodyInfo.type
        ? {
            ...requestBodyInfo,
            name: resolveBodyArgumentName(
              nameResolver,
              requestBodyInfo.paramName,
            ),
            optional: !requestBodyInfo.required,
            type: requestBodyInfo.type,
          }
        : void 0,
      pathParams: pathType
        ? {
            name: nameResolver.resolve(RESERVED_PATH_ARG_NAMES),
            optional: this.schemaParserFabric.parseSchema(
              pathObjectSchema,
              null,
              [routeName.usage],
            ).allFieldsAreOptional,
            type: pathType,
          }
        : void 0,
      headers: headersType
        ? {
            name: nameResolver.resolve(RESERVED_HEADER_ARG_NAMES),
            optional: this.schemaParserFabric.parseSchema(
              headersObjectSchema,
              null,
              [routeName.usage],
            ).allFieldsAreOptional,
            type: headersType,
          }
        : void 0,
    };

    pathArgs.forEach((pathArg, i) => {
      pathArg.type = this.schemaParserFabric.getInlineParseContent(
        routeParams.path[i].schema,
        null,
        [typeName],
      );
    });

    return {
      id: routeId,
      namespace: moduleName.replace(/^(\d)/, "v$1"),
      routeName,
      routeParams,
      requestBodyInfo,
      responseBodyInfo,
      specificArgs,
      queryObjectSchema,
      pathObjectSchema,
      headersObjectSchema,
      responseBodySchema: responseBodyInfo.success.schema,
      requestBodySchema: requestBodyInfo.schema,
      specificArgNameResolver: nameResolver,
      request: {
        contentTypes: requestBodyInfo.contentTypes,
        parameters: pathArgs,
        path: route,
        formData: requestBodyInfo.contentKind === CONTENT_KIND.FORM_DATA,
        isQueryBody: requestBodyInfo.contentKind === CONTENT_KIND.URL_ENCODED,
        security: hasSecurity,
        method: method,
        requestParams: requestParamsSchema,
        requestParamsOptional:
          requestParamsSchema?.typeData?.allFieldsAreOptional ?? false,

        payload: specificArgs.body,
        query: specificArgs.query,
        commaSeparatedQueryParams: Object.keys(
          queryObjectSchema.properties,
        ).filter((name) => {
          const parameter = queryObjectSchema.properties[name];
          return (
            parameter.explode === false &&
            (parameter.style ?? "form") === "form"
          );
        }),
        pathParams: specificArgs.pathParams,
        headers: specificArgs.headers,
      },
      response: {
        contentTypes: responseBodyInfo.contentTypes,
        type: responseBodyInfo.success.type,
        errorType: responseBodyInfo.error.type,
        fullTypes: responseBodyInfo.full.types,
      },
      raw: rawRouteInfo,
    };
  };

  attachSchema = (
    resolvedSwaggerSchema: ResolvedSwaggerSchema,
    parsedSchemas: ParsedSchema<
      | SchemaTypeObjectContent
      | SchemaTypeEnumContent
      | SchemaTypePrimitiveContent
    >[],
  ) => {
    this.config.routeNameDuplicatesMap.clear();
    this.routeTypeNamespaceDuplicatesMap.clear();
    this.usedRouteTypeNamespaces.clear();

    const pathsEntries = Object.entries(
      resolvedSwaggerSchema.usageSchema.paths || {},
    );

    for (const [rawRouteName, routeInfoByMethodsMap] of pathsEntries) {
      const routeInfosMap: AnyObject = this.createRequestsMap(
        resolvedSwaggerSchema,
        routeInfoByMethodsMap,
      );

      const routeServers = routeInfosMap["servers"];

      for (const [method, routeInfo] of Object.entries(routeInfosMap)) {
        if (method === "servers") {
          continue;
        }

        const parsedRouteInfo = this.parseRouteInfo(
          rawRouteName,
          routeInfo,
          method,
          resolvedSwaggerSchema,
          parsedSchemas,
          routeServers,
        );
        const processedRouteInfo =
          this.config.hooks.onCreateRoute(parsedRouteInfo);
        if (processedRouteInfo !== false) {
          const route = processedRouteInfo || parsedRouteInfo;

          if (!this.hasSecurityRoutes && route.security) {
            this.hasSecurityRoutes = route.security;
          }
          if (!this.hasQueryRoutes && route.hasQuery) {
            this.hasQueryRoutes = route.hasQuery;
          }
          if (!this.hasFormDataRoutes && route.hasFormDataParams) {
            this.hasFormDataRoutes = route.hasFormDataParams;
          }

          this.routes.push(route);
        }
      }
    }
  };

  getGroupedRoutes = () => {
    const groupedRoutes = this.routes.reduce(
      (modules, route) => {
        if (route.namespace) {
          if (!modules[route.namespace]) {
            modules[route.namespace] = [];
          }

          modules[route.namespace].push(route);
        } else {
          modules.$outOfModule.push(route);
        }

        return modules;
      },
      { $outOfModule: [] as ParsedRoute[] },
    );

    const routeGroups: GenerateApiConfiguration["routes"] = {
      outOfModule: undefined,
      combined: undefined,
    };

    for (const [moduleName, routesGroup] of Object.entries(groupedRoutes)) {
      if (moduleName === "$outOfModule") {
        routeGroups.outOfModule = routesGroup;
      } else {
        if (!routeGroups.combined) {
          routeGroups.combined = [];
        }
        routeGroups.combined.push({
          moduleName,
          routes: routesGroup.map((route) => {
            const { original: originalName, usage: usageName } =
              route.routeName;

            // TODO: https://github.com/acacode/swagger-typescript-api/issues/152
            // TODO: refactor
            // Only strip a duplicate-count suffix (`original` + digits, as
            // appended for duplicate route names). An onCreateRouteName hook
            // may rename `usage` to an unrelated name in a multi-route
            // module; reverting any usage !== original would undo that rename.
            const usageBase = usageName || "";
            const originalBase = originalName || "";
            const isDuplicateSuffixUsage =
              usageBase.startsWith(originalBase) &&
              /^\d+$/.test(usageBase.slice(originalBase.length));
            if (
              routesGroup.length > 1 &&
              isDuplicateSuffixUsage &&
              !routesGroup.some(
                ({ routeName, id }) =>
                  id !== route.id && originalName === routeName.original,
              )
            ) {
              return {
                ...route,
                routeName: {
                  ...route.routeName,
                  usage: originalName,
                },
              };
            }

            return route;
          }),
        });
      }
    }

    if (this.config.sortRoutes) {
      if (routeGroups.outOfModule) {
        routeGroups.outOfModule = this.sortRoutes(routeGroups.outOfModule);
      }
      if (routeGroups.combined) {
        for (const routeGroup of routeGroups.combined) {
          routeGroup.routes = this.sortRoutes(routeGroup.routes);
        }
      }
    }

    return routeGroups;
  };

  sortRoutes = (routes: ParsedRoute[]) => {
    return routes
      .slice()
      .sort((routeA, routeB) =>
        routeA.routeName.usage.localeCompare(routeB.routeName.usage),
      );
  };
}
