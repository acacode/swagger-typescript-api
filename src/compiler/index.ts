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
import type {
  MultipartDescriptor,
  MultipartSequence,
} from "../runtime/fetch.ts";
import { emitDeclarations, emitImports, emitType } from "./emit.ts";
import { urlFormReplies } from "./form-fields.ts";
import type { Wire } from "./multipart.ts";
import type { TypeEnvironment } from "./names.ts";
import { bindTypes } from "./names.ts";
import { TypeTranslator } from "./translate.ts";
import { references } from "./types.ts";
import { emitValidators } from "./validators.ts";
import type { ValidationRoot } from "./validators.ts";

export interface SchemaCompiler {
  multipartDescriptors: ReadonlyMap<
    Media,
    MultipartDescriptor | MultipartSequence
  >;
  multipartHeaders: ReadonlyMap<Media, NodeRef[]>;
  nestedForms: ReadonlyMap<Media, (Media & { schema: NodeRef })[]>;
  urlFormReplies: ReadonlyMap<Media, MultipartDescriptor>;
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
  const translator = new TypeTranslator(model, options, report);
  const roots: ValidationRoot[] = [];
  const used = new Set<string>();
  let env: TypeEnvironment;

  return {
    multipartDescriptors: translator.multipart.descriptors,
    multipartHeaders: translator.multipart.headerSchemas,
    nestedForms: translator.multipart.nestedForms,
    urlFormReplies: urlFormReplies(model),
    usesMultipartParser: translator.multipart.usesMultipartParser,
    type(node, direction, hint, media) {
      let wire: Wire = "json";

      if (media?.binary === true) {
        wire = binaryProjection(model.graph, node, direction);
      } else if (media) {
        const root = translator.multipart.wires.get(media);

        const nested =
          node === media.itemSchema ? root?.children.get(node.id) : undefined;

        wire = nested ?? root ?? "json";
      }

      const expr = translator.translate(node, direction, hint, wire);

      if (options.client && expr !== "unknown") {
        const site = node === media?.itemSchema ? node : (media ?? node);
        roots.push({ site, direction, expr });
      }

      for (const id of references(expr, "types")) {
        used.add(id);
      }

      return () => emitType(expr, direction, env, node);
    },
    finish(reserved) {
      const declarations = translator.declarations();

      if (translator.imports.size > 0) {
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
        [...translator.imports].filter(([id]) => used.has(id))
      );

      env = bindTypes(declarations, imported, reserved, options);

      return {
        statements: emitDeclarations(env, options),
        validators: emitValidators(roots, env, options.client, reserved),
        names: env.models.map(({ identifier }) => identifier),
        imports: emitImports(env),
        importedNames: [
          ...env.imports.map(({ local }) => local),
          ...env.models.flatMap(({ containers }) =>
            containers.map(({ name }) => name)
          ),
        ],
      };
    },
  };
};
