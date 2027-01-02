import * as z from "zod";

import type {
  ScalarMapping,
  ScalarView,
  SchemaProjection,
  SchemaView,
} from "../api/contracts.ts";
import { callPlugin, identifier, synchronous } from "../api/plugins.ts";
import type { frozenCopy } from "../input/values.ts";
import { isRecord } from "../input/values.ts";
import type { Options, Direction, NodeRef, JsonValue } from "../ir.ts";
import { GenerationError } from "../ir.ts";
import type { TranslationContext } from "./containers.ts";
import type { Wire } from "./multipart.ts";
import type { TypeExpr, TypeImport, Scalar } from "./types.ts";

export interface WireContext extends TranslationContext {
  wire: Wire;
}

const importedScalar = z.object({
  name: identifier,
  from: z.string().refine((from) => from.trim() !== "" && !from.includes("\0")),
});

export const binaryFormat = (format: JsonValue | undefined) =>
  format === "binary" || format === "file";

const baseType = (
  type: string,
  format: string,
  { graph, wire }: WireContext
): Scalar => {
  if (wire === "opaque") {
    return "Blob";
  }

  switch (type) {
    case "file": {
      return "Blob";
    }

    case "string": {
      return wire === "binary" ||
        (!graph.dialect.jsonSchema2020 && binaryFormat(format))
        ? "Blob"
        : "string";
    }

    case "integer": {
      return format === "int64" ? "int64" : "integer";
    }

    case "number":
    case "boolean": {
      return type;
    }

    default: {
      return "unknown";
    }
  }
};

const projections = z.enum(["string", "boolean", "bigint", "number", "Blob"]);

function defaultType(original: Scalar): ScalarView["defaultType"] {
  if (original === "integer") {
    return "number";
  }

  return original === "int64" ? "bigint" : original;
}

type Mapped = Extract<TypeExpr, { kind: "mapped" }>;

function projection(
  mapped: ScalarMapping | SchemaProjection,
  imports: Map<string, TypeImport>,
  wire: Scalar,
  client: boolean
): Mapped | undefined {
  if (mapped === "unknown") {
    return { kind: "mapped", wire };
  }

  // Standalone consumers own conversion. Keep the original wire kind for
  // schema constraints while projecting their chosen TypeScript type.
  if (!client) {
    const choice = projections.safeParse(mapped);

    if (choice.success) {
      return {
        kind: "mapped",
        wire,
        projection: choice.data === "bigint" ? "int64" : choice.data,
      };
    }
  }

  const parsed = importedScalar.safeParse(mapped);

  if (!parsed.success) {
    return undefined;
  }

  const { from, name } = parsed.data;
  const id = JSON.stringify([from, name]);
  imports.set(id, parsed.data);

  return { kind: "mapped", id, wire };
}

const adjustment = z.strictObject({
  discriminator: z.literal("tagged").optional(),
  omitUndeclaredRequired: z.array(z.string()).optional(),
});

interface SchemaMapping {
  replacement?: Mapped;
  projection?: SchemaProjection;
}

function schemaMapping(
  mapped: ScalarMapping | "object" | SchemaProjection,
  imports: Map<string, TypeImport>
): SchemaMapping | undefined {
  if (mapped === "object") {
    return {
      replacement: { kind: "mapped", wire: "unknown", projection: "object" },
    };
  }

  if (z.util.isObject(mapped) && !("from" in mapped)) {
    const parsed = adjustment.safeParse(mapped);

    if (!parsed.success) {
      return undefined;
    }

    const { discriminator, omitUndeclaredRequired } = parsed.data;

    if (discriminator) {
      return {
        projection: {
          discriminator,
          ...(omitUndeclaredRequired && { omitUndeclaredRequired }),
        },
      };
    }

    return omitUndeclaredRequired
      ? { projection: { omitUndeclaredRequired } }
      : undefined;
  }

  const replacement = projection(mapped, imports, "unknown", false);

  return replacement && { replacement };
}

export function schemaMapper(
  { plugins, client }: Options,
  copy: ReturnType<typeof frozenCopy>,
  imports: Map<string, TypeImport>
) {
  if (client || !plugins.some((plugin) => plugin.mapSchema !== undefined)) {
    return (): SchemaMapping => ({});
  }

  return (node: NodeRef, direction: Direction): SchemaMapping => {
    if (!isRecord(node.value)) {
      return {};
    }

    const view: SchemaView = Object.freeze({
      source: Object.freeze({ ...node.location }),
      schema: copy(node.value),
      direction,
    });

    for (const plugin of plugins) {
      const mapped = callPlugin(
        plugin,
        () => synchronous("mapSchema", plugin.mapSchema?.(view)),
        view.source
      );

      if (mapped === undefined) {
        continue;
      }

      const result = schemaMapping(mapped, imports);

      if (!result) {
        throw new GenerationError(
          "PLUGIN_SCHEMA",
          `Plugin "${plugin.name}" returned an invalid schema mapping.`,
          node.location
        );
      }

      return result;
    }

    return {};
  };
}

export const mapScalar = (
  { plugins, client }: Options,
  copy: ReturnType<typeof frozenCopy>,
  imports: Map<string, TypeImport>,
  context: WireContext,
  type: string,
  format: string
): Scalar | Mapped => {
  const original = baseType(type, format, context);

  if (!plugins.some((plugin) => plugin.mapScalar !== undefined)) {
    return original;
  }

  const { node, direction } = context;
  const source = Object.freeze({ ...node.location });

  const scalar: ScalarView = Object.freeze({
    type,
    direction,
    source,
    client,
    defaultType: defaultType(original),
    schema: copy(context.schema),
    ...(format && { format }),
  });

  for (const plugin of plugins) {
    const mapped = callPlugin(
      plugin,
      () => synchronous("mapScalar", plugin.mapScalar?.(scalar)),
      source
    );

    if (mapped === undefined) {
      continue;
    }

    if (mapped === scalar.defaultType) {
      return original;
    }

    const mappedType = projection(mapped, imports, original, client);

    if (mappedType) {
      return mappedType;
    }

    throw new GenerationError(
      "PLUGIN_SCALAR",
      `Plugin "${plugin.name}" returned an invalid or wire-incompatible scalar mapping for ${type}.`,
      node.location
    );
  }

  return original;
};
