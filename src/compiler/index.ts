import type * as ts from "typescript/ast";

import { binaryProjection } from "../dialects/content.ts";
import type {
  ApiModel,
  Direction,
  Media,
  NodeRef,
  Options,
  Report,
} from "../ir.ts";
import { emitDeclarations, emitImports, emitType } from "./emit.ts";
import type { Wire } from "./multipart.ts";
import type { Bindings } from "./names.ts";
import { bind } from "./names.ts";
import { Planner } from "./planner.ts";
import { references } from "./types.ts";
import { emitValidators } from "./validators.ts";
import type { ValidationRoot } from "./validators.ts";

export interface SchemaCompiler {
  forms: Planner["media"]["plans"];
  usesMultipartParser: boolean;
  type: (
    node: NodeRef,
    direction: Direction,
    hint: string,
    media?: Media
  ) => () => ts.TypeNode;
  finish: (reserved: readonly string[]) => {
    statements: ts.Statement[];
    validators: ReturnType<typeof emitValidators>;
    names: string[];
    imports: ts.ImportDeclaration[];
    importedNames: string[];
  };
}

export const createCompiler = (
  model: ApiModel,
  options: Options,
  report: Report
): SchemaCompiler => {
  const planner = new Planner(model, options, report);
  const roots: ValidationRoot[] = [];
  const used = new Set<string>();
  let bindings: Bindings;

  return {
    forms: planner.media.plans,
    usesMultipartParser: planner.media.usesMultipartParser,
    type(node, direction, hint, media) {
      let wire: Wire = "json";

      if (media?.binary === true) {
        wire = binaryProjection(model.graph, node, direction);
      } else if (media && planner.media.plans.has(media)) {
        wire = "form";
      }

      const expr = planner.lower(node, direction, hint, wire);

      if (options.client && expr !== "unknown") {
        roots.push({
          site: media ?? node,
          direction,
          expr,
          collectProperties:
            media !== undefined &&
            planner.media.plans.get(media)?.branches !== undefined,
        });
      }

      for (const id of references(expr, "types")) {
        used.add(id);
      }

      return () => emitType(expr, direction, bindings);
    },
    finish(reserved) {
      const declarations = planner.declarations();

      if (planner.imports.size > 0) {
        for (const { input, output } of declarations) {
          for (const id of [
            ...references(input, "types"),
            ...references(output, "types"),
          ]) {
            used.add(id);
          }
        }
      }

      const imported = new Map(
        [...planner.imports].filter(([id]) => used.has(id))
      );

      bindings = bind(declarations, imported, reserved, options);

      return {
        statements: emitDeclarations(bindings, options),
        validators: emitValidators(roots, bindings, options.client, reserved),
        names: bindings.models.map(({ identifier }) => identifier),
        imports: emitImports(bindings),
        importedNames: bindings.imports.map(({ local }) => local),
      };
    },
  };
};
