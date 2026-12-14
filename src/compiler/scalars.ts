import * as z from "zod";

import type { Plugin, ScalarView } from "../api/contracts.ts";
import { callPlugin, validIdentifier } from "../api/plugins.ts";
import type { Direction, NodeRef } from "../ir.ts";
import { GenerationError } from "../ir.ts";
import type { Expr, External, Scalar } from "./types.ts";

const importedScalar = z.object({
  name: z.string().regex(validIdentifier),
  from: z.string().refine((from) => from.trim() !== "" && !from.includes("\0")),
});

const baseType = (type: string, format: string): Scalar => {
  if (
    type === "file" ||
    (type === "string" && (format === "binary" || format === "file"))
  ) {
    return "Blob";
  }

  switch (type) {
    case "integer": {
      return format === "int64" ? "int64" : "integer";
    }

    case "number":
    case "boolean":
    case "string": {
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
  node: NodeRef,
  type: string,
  format: string,
  direction: Direction
): Expr => {
  const original = baseType(type, format);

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
