import { readFileSync } from "node:fs";

import metadata from "../package.json" with { type: "json" };
import applicator from "../vendor/json-schema/applicator.json" with { type: "json" };
import content from "../vendor/json-schema/content.json" with { type: "json" };
import core from "../vendor/json-schema/core.json" with { type: "json" };
import unevaluated from "../vendor/json-schema/unevaluated.json" with { type: "json" };
import swagger from "../vendor/openapi/2.0.json" with { type: "json" };
import openapi30 from "../vendor/openapi/3.0.json" with { type: "json" };
import dialect31 from "../vendor/openapi/3.1-dialect.json" with { type: "json" };
import openapi31 from "../vendor/openapi/3.1.json" with { type: "json" };
import dialect32 from "../vendor/openapi/3.2-dialect.json" with { type: "json" };
import openapi32 from "../vendor/openapi/3.2.json" with { type: "json" };
import { isRecord, isString } from "./input/values.ts";
import type { Raw } from "./ir.ts";

function operationNames(properties: Record<string, Raw>, target: string) {
  const methods = Object.entries(properties).flatMap(([name, schema]) =>
    schema["$ref"] === target ? [name] : []
  );

  if (!methods.length) {
    throw new Error(`No Path Item operations reference ${target}`);
  }

  return methods;
}

type Definitions = typeof openapi31.$defs | typeof openapi32.$defs;

export type Section = Exclude<
  keyof typeof openapi32.$defs.components.properties,
  "examples"
>;

export type Target = Section | "operation" | "media" | "encoding";

type Mode = "one" | "many" | "list";

type Child = [key: string, kind: Target, mode: Mode];

function syntax(defs: Definitions) {
  const components = defs.components.properties;

  const sections = Object.keys(components).filter(
    (key): key is Section => key !== "examples"
  );

  const targets = new Map<string, [Target, Mode]>([
    ["#/$defs/operation", ["operation", "one"]],
    ["#/$defs/responses", ["responses", "many"]],
    ["#/$defs/schemaArray", ["schemas", "list"]],
  ]);

  for (const section of sections) {
    const rule =
      section === "mediaTypes"
        ? openapi32.$defs.components.properties.mediaTypes.additionalProperties
        : components[section].additionalProperties;

    targets.set("$ref" in rule ? rule.$ref : rule.$dynamicRef, [
      section,
      "one",
    ]);
  }

  const mediaType =
    targets.get(defs.content.additionalProperties.$ref)?.[0] ?? "media";

  targets.set("#/$defs/content", [mediaType, "many"]);

  if ("parameters" in defs) {
    targets.set("#/$defs/parameters", ["parameters", "list"]);
    targets.set("#/$defs/encoding", ["encoding", "one"]);
  }

  function children(
    properties: Record<string, Raw>,
    trailingDiagnosticKeys: string[] = []
  ) {
    const slots: Child[] = [];

    for (const [key, field] of Object.entries(properties)) {
      const nested = field["items"] ?? field["additionalProperties"];
      const target = isRecord(nested) ? nested : field;
      const ref = target["$ref"] ?? target["$dynamicRef"];
      const slot = isString(ref) ? targets.get(ref) : undefined;

      if (slot) {
        const [kind, mode] = slot;
        slots.push([key, kind, target === field ? mode : "many"]);
      }
    }

    return slots.toSorted(
      ([a], [b]) =>
        trailingDiagnosticKeys.indexOf(a) - trailingDiagnosticKeys.indexOf(b)
    );
  }

  // Swagger and older JSON Schema drafts also put schemas in these positions.
  const { schema } = defs["media-type"].properties;
  const parameter = children({ items: schema, ...defs.parameter.properties });

  const media = children(defs["media-type"].properties);

  const positions = {
    pathItems: children(defs["path-item"].properties, ["parameters"]),
    operation: children(defs.operation.properties),
    responses: children({ schema, ...defs.response.properties }, [
      "headers",
      "schema",
      "content",
    ]),
    requestBodies: children(defs["request-body"].properties),
    parameters: parameter,
    headers: parameter,
    media,
    mediaTypes: media,
    encoding: children(defs.encoding.properties),
    schemas: children(
      {
        ...applicator.properties,
        ...core.properties,
        ...content.properties,
        ...unevaluated.properties,
        definitions: core.properties.$defs,
        additionalItems: applicator.properties.items,
      },
      [
        "oneOf",
        "anyOf",
        "allOf",
        "prefixItems",
        "additionalProperties",
        "unevaluatedProperties",
        "unevaluatedItems",
        "propertyNames",
        "not",
        "contains",
        "if",
        "then",
        "else",
        "contentSchema",
        "additionalItems",
        "items",
      ]
    ),
    links: [],
    securitySchemes: [],
  };

  type Styles = Definitions["parameter"]["dependentSchemas"]["schema"]["$defs"];

  const styles = Object.values<Styles[keyof Styles]>(
    defs.parameter.dependentSchemas.schema.$defs
  );

  const parameterStyles = styles.map<[string, string[]]>((rule) => {
    const location = rule.if.properties.in.const;
    const { style } = rule.then.properties;

    return [location, "enum" in style ? [...style.enum] : [style.const]];
  });

  const [statusPattern, other] = Object.keys(defs.responses.patternProperties);

  if (statusPattern === undefined || other !== undefined) {
    throw new Error("Expected one response status pattern");
  }

  return {
    sections,
    positions,
    statusPattern,
    parameterLocations: defs.parameter.properties.in.enum,
    parameterStyles: Object.fromEntries(parameterStyles),
    methods: operationNames(defs["path-item"].properties, "#/$defs/operation"),
  };
}

export function dialectTables() {
  if (
    openapi31.properties.jsonSchemaDialect.default !== dialect31.$id ||
    openapi32.properties.jsonSchemaDialect.default !== dialect32.$id
  ) {
    throw new Error("OpenAPI schema defaults must match the bundled dialects.");
  }

  return {
    draft2020: core.$schema,
    schemaDialects: [
      dialect31.$id,
      "https://spec.openapis.org/oas/3.1/dialect/base",
      dialect32.$id,
    ],
    anchorPattern: core.$defs.anchorString.pattern,
    methodPattern: openapi32.$defs.token.pattern,
    swaggerMethods: operationNames(
      swagger.definitions.pathItem.properties,
      "#/definitions/operation"
    ),
    openapi30Methods: operationNames(
      openapi30.definitions.PathItem.properties,
      "#/definitions/Operation"
    ),
    classic: syntax(openapi31.$defs),
    extended: syntax(openapi32.$defs),
  };
}

// Import only field types and enumerations. Applying defaults would lose the distinction
// between an omitted multipart style and an explicit one.
export function encodingFields(extended = false) {
  const defs = extended ? openapi32.$defs : openapi31.$defs;

  const entries = Object.entries(defs.encoding.properties).map(
    ([key, field]) => {
      if ("enum" in field) {
        return [key, field] as const;
      }

      const type = "$ref" in field ? "object" : field.type;

      if (
        type !== "string" &&
        type !== "boolean" &&
        type !== "object" &&
        type !== "array"
      ) {
        throw new Error(`Unexpected Encoding Object field ${key}`);
      }

      return [key, { type }] as const;
    }
  );

  return {
    type: "object",
    properties: Object.fromEntries<(typeof entries)[number][1]>(entries),
  } as const;
}

export function packageVersion(): string {
  return metadata.version;
}

export function fetchSource(): string {
  return readFileSync(new URL("runtime/fetch.ts", import.meta.url), "utf-8");
}
