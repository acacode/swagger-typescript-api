import * as z from "zod";

import type { Plugin, ScalarView } from "../api/contracts.ts";
import { callPlugin, validIdentifier } from "../api/plugins.ts";
import type { Graph } from "../ir.ts";
import { GenerationError } from "../ir.ts";
import type { Context } from "./containers.ts";
import type { Expr, External, Scalar } from "./types.ts";

const importedScalar = z.object({
  name: z.string().regex(validIdentifier),
  from: z.string().refine((from) => from.trim() !== "" && !from.includes("\0")),
});

const baseType = (
  type: string,
  format: string,
  dialect: Graph["dialect"]
): Scalar => {
  switch (type) {
    case "file": {
      return "Blob";
    }

    case "string": {
      return dialect !== "3.1" && (format === "binary" || format === "file")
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
  imports: Map<string, External>,
  { node, graph, direction }: Context,
  type: string,
  format: string
): Scalar | Extract<Expr, { kind: "mapped" }> => {
  const original = baseType(type, format, graph.dialect);

  const source = Object.freeze({ ...node.location });

  const scalar: ScalarView = Object.freeze(
    format ? { type, direction, source, format } : { type, direction, source }
  );

  for (const plugin of plugins) {
    const mapped = callPlugin(plugin, () => plugin.mapScalar?.(scalar));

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
