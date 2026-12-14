import { readFileSync } from "node:fs";

import metadata from "../package.json" with { type: "json" };
import applicator from "../vendor/json-schema/applicator.json" with { type: "json" };
import content from "../vendor/json-schema/content.json" with { type: "json" };
import core from "../vendor/json-schema/core.json" with { type: "json" };
import unevaluated from "../vendor/json-schema/unevaluated.json" with { type: "json" };
import swagger from "../vendor/openapi/2.0.json" with { type: "json" };
import openapi30 from "../vendor/openapi/3.0.json" with { type: "json" };
import openapi31 from "../vendor/openapi/3.1.json" with { type: "json" };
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

const defs = openapi31.$defs;
const components = defs.components.properties;

const traversedSections = Object.keys(components).filter(
  (key): key is Exclude<keyof typeof components, "examples"> =>
    key !== "examples"
);

export type Section = (typeof traversedSections)[number];

export type Target = Section | "operation" | "media";

type Mode = "one" | "many" | "list";

type Child = [key: string, kind: Target, mode: Mode];

export function dialectTables() {
  const targets = new Map<string, [Target, Mode]>([
    ["#/$defs/operation", ["operation", "one"]],
    ["#/$defs/responses", ["responses", "many"]],
    ["#/$defs/content", ["media", "many"]],
    ["#/$defs/schemaArray", ["schemas", "list"]],
  ]);

  for (const kind of traversedSections) {
    const rule = components[kind].additionalProperties;
    targets.set("$ref" in rule ? rule.$ref : rule.$dynamicRef, [kind, "one"]);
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
    media: children(defs["media-type"].properties),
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

  const styles = Object.values(defs.parameter.dependentSchemas.schema.$defs);

  const parameterStyles = styles.map<[string, string[]]>((rule) => {
    const location = rule.if.properties.in.const;
    const { style } = rule.then.properties;

    return [location, "enum" in style ? style.enum : [style.const]];
  });

  const [statusPattern, other] = Object.keys(defs.responses.patternProperties);

  if (statusPattern === undefined || other !== undefined) {
    throw new Error("Expected one response status pattern");
  }

  return {
    traversedSections,
    positions,
    statusPattern,
    anchorPattern: core.$defs.anchorString.pattern,
    parameterStyles,
    methods: {
      "2.0": operationNames(
        swagger.definitions.pathItem.properties,
        "#/definitions/operation"
      ),
      "3.0": operationNames(
        openapi30.definitions.PathItem.properties,
        "#/definitions/Operation"
      ),
      "3.1": operationNames(defs["path-item"].properties, "#/$defs/operation"),
    },
  };
}

// Import only field types and enumerations. Applying defaults would lose the distinction
// between an omitted multipart style and an explicit one.
export function encodingFields() {
  const entries = Object.entries(defs.encoding.properties).map(
    ([key, field]) => {
      if ("enum" in field) {
        return [key, field] as const;
      }

      const { type } = field;

      if (type !== "string" && type !== "boolean" && type !== "object") {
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
