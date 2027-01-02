import { binaryProjection } from "../dialects/content.ts";
import { fields } from "../dialects/positions.ts";
import {
  constantMatch,
  kindAnalysis,
  possibleType,
} from "../dialects/predicate.ts";
import type {
  ApiModel,
  Direction,
  Media,
  NodeRef,
  Options,
  Parameter,
  Report,
} from "../ir.ts";
import { mediaSpecificity } from "../runtime/media.ts";
import { bodyEncoding } from "../runtime/representations.ts";
import type {
  MultipartDescriptor,
  MultipartSequence,
  TextDecoding,
} from "../runtime/types.ts";
import type { ClosedBound } from "./composition.ts";
import {
  closedBodyKeys,
  evaluatedKeys,
  parameterObjects,
} from "./composition.ts";
import { emitDecoders } from "./decoders.ts";
import { emitDeclarations } from "./emit.ts";
import { urlFormReplies } from "./form-fields.ts";
import { compilerGraph } from "./limits.ts";
import { predicates } from "./literals.ts";
import type { Wire } from "./multipart.ts";
import { bindTypes } from "./names.ts";
import { allowsPlainText, TypeTranslator } from "./translate.ts";
import { nestedJsonFields, references } from "./types.ts";
import type { Enumeration, TypeExpr, TypeUse } from "./types.ts";
import { emitValidators, RuntimeRef } from "./validators.ts";
import type { ValidationRoot } from "./validators.ts";

interface Forms {
  multipartDescriptors: ReadonlyMap<
    Media,
    MultipartDescriptor | MultipartSequence
  >;
  multipartHeaders: ReadonlyMap<Media, NodeRef[]>;
  nestedForms: ReadonlyMap<Media, (Media & { schema: NodeRef })[]>;
  urlFormReplies: ReadonlyMap<Media, MultipartDescriptor>;
}

export interface SchemaCollector {
  readonly client: boolean;
  readonly forms: Forms;
  parameterObject: ReturnType<typeof parameterObjects>;
  inferBody: (
    media: Media
  ) => ClosedBound | ReturnType<typeof evaluatedKeys> | null;
  usesText: (media: Media, direction: Direction) => boolean;
  checkText: (site: Media | Parameter, omitNull?: boolean) => void;
  type: (
    node: NodeRef,
    direction: Direction,
    hint: string,
    media?: Media
  ) => TypeUse & { excludeString: boolean };
}

export function collectSchemas<T>(
  model: ApiModel,
  options: Options,
  report: Report,
  collect: (collector: SchemaCollector) => T
) {
  const graph = compilerGraph(model.graph);
  const scoped = { ...model, graph };
  const translator = new TypeTranslator(scoped, options, report);
  const roots: ValidationRoot[] = [];
  const inlineTypes = new Set<TypeExpr>();
  const jsonBodies = new Map<Media, TypeExpr>();
  const inputs = new Set<TypeExpr>();
  const textScalars = new Map<Media, TextDecoding>();
  const textChecks = new Set<Media>();
  const stringDomain = kindAnalysis(graph, "string");
  const used = new Set<string>();

  const forms: Forms = {
    multipartDescriptors: translator.multipart.descriptors,
    multipartHeaders: translator.multipart.headerSchemas,
    nestedForms: translator.multipart.nestedForms,
    urlFormReplies: urlFormReplies(scoped),
  };

  function collectImports(expr: TypeExpr | Enumeration) {
    for (const id of references(expr, "types")) {
      used.add(id);
    }
  }

  function usesText(media: Media, direction: Direction) {
    if (media.kind === "urlEncodedResponse") {
      return !forms.urlFormReplies.has(media);
    }

    const scalar =
      media.kind === "value" ||
      (media.kind === "binary" && direction === "input");

    return scalar && bodyEncoding(media.type) === "text";
  }

  function collectTextScalar(
    media: Media | undefined,
    direction: Direction,
    node: NodeRef
  ) {
    if (
      options.validation === "zod" ||
      direction !== "output" ||
      !media ||
      !usesText(media, direction)
    ) {
      return;
    }

    if (stringDomain.evaluate(node) === true) {
      return;
    }

    const candidates = new Set<string>();

    const kinds = (["number", "boolean"] as const).filter((kind) =>
      possibleType(graph, node, kind)
    );

    if (allowsPlainText(graph, node, candidates)) {
      if (kinds.length) {
        textChecks.add(media);
        textScalars.set(media, { textScalars: kinds });
      }

      return;
    }

    if (!candidates.size) {
      textScalars.set(media, { textScalars: kinds });

      return;
    }

    const accepts = predicates(graph)(node);
    const strings = [...candidates].filter((value) => accepts(value) !== false);

    if (kinds.length || !strings.length) {
      textScalars.set(media, { textScalars: kinds, textLiterals: strings });
    }
  }

  const matches = new Map<string, boolean | null>();
  const parameterObject = parameterObjects(graph);

  function needsValidator(
    expr: TypeExpr,
    media: Media | undefined,
    direction: Direction
  ) {
    if (!options.client || expr === "unknown") {
      return false;
    }

    if (direction === "output" || media?.kind !== "value") {
      return true;
    }

    const raw =
      bodyEncoding(media.type) === "form" || mediaSpecificity(media.type) < 2;

    return (
      !raw ||
      (media.schema !== undefined &&
        constantMatch(graph, media.schema, matches) !== true)
    );
  }

  function collectInput(
    expr: TypeExpr,
    media: Media | undefined,
    direction: Direction
  ) {
    if (!options.client || direction !== "input") {
      return;
    }

    inputs.add(expr);

    if (media?.kind !== "value" && media?.kind !== "binary") {
      return;
    }

    if (
      bodyEncoding(media.type) === "json" ||
      mediaSpecificity(media.type) < 2
    ) {
      jsonBodies.set(media, expr);
    }
  }

  function inferBody(media: Media) {
    if (media.kind !== "value" && media.kind !== "urlEncodedRequest") {
      return null;
    }

    const encoding = bodyEncoding(media.type);

    if (
      encoding !== "form" &&
      encoding !== "json" &&
      mediaSpecificity(media.type) === 2
    ) {
      return null;
    }

    const mode = media.schema ? parameterObject(media.schema) : "open";

    if (
      mode === "open" &&
      media.schema &&
      encoding !== "form" &&
      graph.dialect.jsonSchema2020
    ) {
      return evaluatedKeys(graph, media.schema);
    }

    if (mode === null || mode === "open" || !media.schema) {
      return mode;
    }

    return encoding === "form"
      ? "open"
      : closedBodyKeys(graph, media.schema, mode);
  }

  const operations = collect({
    client: options.client,
    forms,
    parameterObject,
    inferBody,
    usesText,
    checkText: (site, omitNull) => {
      translator.checkText(site, omitNull);
    },
    type(node, direction, hint, media) {
      let wire: Wire = "json";

      if (media?.kind === "binary") {
        wire = binaryProjection(graph, node, direction);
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

      inlineTypes.add(expr);
      collectInput(expr, media, direction);

      if (needsValidator(expr, media, direction)) {
        const site = node === media?.itemSchema ? node : (media ?? node);
        roots.push({ site, direction, expr });

        collectTextScalar(media, direction, node);
      }

      if (translator.imports.size > 0) {
        collectImports(expr);
      }

      // An untyped alternative can widen the input back to unknown.
      const excludeString =
        options.client &&
        wire === "mixed" &&
        fields(node)["type"] === undefined &&
        !allowsPlainText(graph, node);

      return { expr, direction, node, excludeString };
    },
  });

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

  return {
    operations,
    schemas: {
      declarations,
      imported,
      options,
      roots,
      inlineTypes,
      inputs,
      jsonBodies,
      textScalars,
      textChecks,
      forms,
      usesMultipartParser: translator.multipart.usesMultipartParser,
    },
  };
}

export function bindSchemas(
  {
    declarations,
    imported,
    ...context
  }: ReturnType<typeof collectSchemas>["schemas"],
  reserved: readonly string[]
) {
  const { env, unique } = bindTypes(
    declarations,
    imported,
    reserved,
    context.options
  );

  const names = env.models.map(({ identifier }) => identifier);

  return {
    ...context,
    env,
    reserved,
    names,
    unique,
  };
}

function branchForms({ multipartDescriptors, nestedForms }: Forms) {
  const sites = new Set<Media>([...nestedForms.values()].flat());

  for (const [media, descriptor] of multipartDescriptors) {
    if ("branches" in descriptor) {
      sites.add(media);
    }
  }

  return sites;
}

export function emitSchemas({
  env,
  options,
  roots,
  inlineTypes,
  inputs,
  jsonBodies,
  textScalars,
  textChecks,
  reserved,
  unique,
  forms,
  usesMultipartParser,
}: ReturnType<typeof bindSchemas>) {
  const textMatchers = new Map(
    [...textChecks].map((media) => [
      media,
      new RuntimeRef(unique("acceptsText")),
    ])
  );

  const declarations = emitDeclarations(env, options, unique, inlineTypes);

  const { arrays, nested, required } = nestedJsonFields(
    inputs,
    declarations.inputType
  );

  const mediaWith = (types: Set<TypeExpr>) =>
    new Set(
      [...jsonBodies].flatMap(([media, type]) =>
        types.has(type) ? [media] : []
      )
    );

  return {
    ...declarations,
    jsonArrays: mediaWith(arrays),
    checkedJsonValues: required.union(nested),
    nestedJson: mediaWith(nested),
    requiredJson: mediaWith(required),
    textScalars,
    textMatchers,
    validators:
      options.validation === "zod"
        ? emitValidators(roots, env, options.client, reserved)
        : emitDecoders(roots, env, unique, textMatchers, branchForms(forms)),
    forms,
    usesMultipartParser,
  };
}

export type EmittedSchemas = ReturnType<typeof emitSchemas>;
