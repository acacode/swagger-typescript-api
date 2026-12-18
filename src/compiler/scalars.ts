import * as z from "zod";

import type { Plugin, ScalarView } from "../api/contracts.ts";
import { callPlugin, synchronous, validIdentifier } from "../api/plugins.ts";
import { GenerationError } from "../ir.ts";
import type { TranslationContext } from "./containers.ts";
import type { Wire } from "./multipart.ts";
import type { TypeExpr, TypeImport, Scalar } from "./types.ts";

export interface WireContext extends TranslationContext {
  wire: Wire;
}

const importedScalar = z.object({
  name: z.string().regex(validIdentifier),
  from: z.string().refine((from) => from.trim() !== "" && !from.includes("\0")),
});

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
      const file = format === "binary" || format === "file";

      return wire === "binary" || (!graph.dialect.jsonSchema2020 && file)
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

export const mapScalar = (
  plugins: readonly Plugin[],
  imports: Map<string, TypeImport>,
  context: WireContext,
  type: string,
  format: string
): Scalar | Extract<TypeExpr, { kind: "mapped" }> => {
  const original = baseType(type, format, context);

  if (!plugins.length) {
    return original;
  }

  const { node, direction } = context;
  const source = Object.freeze({ ...node.location });

  const scalar: ScalarView = Object.freeze(
    format ? { type, direction, source, format } : { type, direction, source }
  );

  for (const plugin of plugins) {
    const mapped = callPlugin(
      plugin,
      () => synchronous("mapScalar", plugin.mapScalar?.(scalar)),
      source
    );

    if (mapped === undefined) {
      continue;
    }

    if (mapped === "unknown") {
      return { kind: "mapped", wire: original };
    }

    const primitive = original === "integer" ? "number" : original;

    if (
      (primitive === "int64" && mapped === "bigint") ||
      (primitive !== "Blob" && mapped === primitive)
    ) {
      return original;
    }

    const parsed = importedScalar.safeParse(mapped);

    if (parsed.success) {
      const { from, name } = parsed.data;
      const id = JSON.stringify([from, name]);
      imports.set(id, parsed.data);

      return { kind: "mapped", id, wire: original };
    }

    throw new GenerationError(
      "PLUGIN_SCALAR",
      `Plugin "${plugin.name}" returned an invalid or wire-incompatible scalar mapping for ${type}.`,
      node.location
    );
  }

  return original;
};
