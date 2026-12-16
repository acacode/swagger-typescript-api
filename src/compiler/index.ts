import type * as ts from "typescript/ast";

import { binaryProjection } from "../dialects/content.ts";
import type {
  ApiModel,
  Direction,
  Media,
  NodeRef,
  Options,
  Parameter,
  Report,
} from "../ir.ts";
import type {
  MultipartDescriptor,
  MultipartSequence,
} from "../runtime/types.ts";
import { emitDeclarations, emitImports } from "./emit.ts";
import { possibleType, urlFormReplies } from "./form-fields.ts";
import type { Wire } from "./multipart.ts";
import { bindTypes } from "./names.ts";
import { TypeTranslator } from "./translate.ts";
import { references } from "./types.ts";
import type { Enumeration, TypeExpr } from "./types.ts";
import { emitValidators } from "./validators.ts";
import type { ValidationRoot } from "./validators.ts";

export interface SchemaCompiler {
  client: boolean;
  allowsObject: (node: NodeRef) => boolean;
  checkText: (site: Media | Parameter, omitNull?: boolean) => void;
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
  let types: ReturnType<typeof emitDeclarations>;

  function collectImports(expr: TypeExpr | Enumeration) {
    for (const id of references(expr, "types")) {
      used.add(id);
    }
  }

  return {
    client: options.client,
    allowsObject: (node) => possibleType(model.graph, node, "object"),
    checkText: (site, omitNull) => {
      translator.checkText(site, omitNull);
    },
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

      const expr =
        media?.schema && media.itemSchema
          ? translator.sequence(
              node,
              media.schema,
              media.itemSchema,
              direction,
              hint,
              wire
            )
          : translator.translate(node, direction, hint, wire);

      if (options.client && expr !== "unknown") {
        const site = node === media?.itemSchema ? node : (media ?? node);
        roots.push({ site, direction, expr });
      }

      if (translator.imports.size > 0) {
        collectImports(expr);
      }

      return () => types.inline(expr, direction, node);
    },
    finish(reserved) {
      const declarations = translator.declarations();

      if (translator.imports.size > 0) {
        for (const { input, output } of declarations) {
          collectImports(input);
          collectImports(output);
        }
      }

      const imported = new Map(
        translator.imports.entries().filter(([id]) => used.has(id))
      );

      const env = bindTypes(declarations, imported, reserved, options);
      types = emitDeclarations(env, options);

      return {
        statements: types.statements,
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
