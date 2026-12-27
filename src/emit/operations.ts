import * as ts from "typescript/ast";

import type { SchemaCollector, EmittedSchemas } from "../compiler/index.ts";
import type { TypeUse } from "../compiler/types.ts";
import { RuntimeRef } from "../compiler/validators.ts";
import type { ValidationSite } from "../compiler/validators.ts";
import { isString } from "../input/values.ts";
import type {
  Operation,
  OperationDescriptor,
  InputMedia,
  OutputMedia,
  ResponseInfo,
  Media,
  Direction,
  Parameter,
} from "../ir.ts";
import {
  acceptsMedia,
  mediaType,
  compareMedia,
  mediaPreference,
  mediaSpecificity,
} from "../runtime/media.ts";
import {
  bodyEncoding,
  parameterEncoding,
  styleEncoding,
} from "../runtime/representations.ts";
import type {
  FormEncodings,
  MultipartDescriptor,
  MultipartSequence,
  ParameterStyle,
  Part,
  RequestMedia,
  ResponseContent,
} from "../runtime/types.ts";
import * as compilerApi from "../typescript.ts";

const f = compilerApi.factory;

type Inline = EmittedSchemas["inline"];

type Deferred<T = ts.TypeNode> = (inline: Inline) => T;

function defer(use: TypeUse): Deferred {
  return (inline) => inline(use);
}

const literal = (s: string) =>
  f.createLiteralTypeNode(f.createStringLiteral(s));

const unknownType = () => f.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword);
const never = () => f.createKeywordTypeNode(ts.SyntaxKind.NeverKeyword);

const prop = (name: string, required: boolean, type: ts.TypeNode) =>
  f.createPropertySignature(
    undefined,
    f.createStringLiteral(name),
    required ? undefined : f.createToken(ts.SyntaxKind.QuestionToken),
    type
  );

const object = (...fields: ts.PropertySignatureDeclaration[]) =>
  f.createTypeLiteralNode(fields);

const commentText = (description: string) =>
  description
    .replaceAll("*/", "*\\/")
    .replaceAll(/[\r\n\u2028\u2029]+/gu, "\n * ");

function describe<T extends ts.Node>(node: T, description?: string): T {
  if (description === undefined || description === "") {
    return node;
  }

  return compilerApi.addSyntheticLeadingComment(
    node,
    ts.SyntaxKind.MultiLineCommentTrivia,
    `* ${commentText(description)} `,
    true
  );
}

function itemEncoding({ style, itemStyles }: ParameterStyle) {
  return object(prop("item", true, literal(styleEncoding(style, itemStyles))));
}

function urlFieldEncoding(encoding: FormEncodings[string]) {
  if (isString(encoding)) {
    return encoding === "json" ? "json" : null;
  }

  if ("item" in encoding) {
    if (isString(encoding.item)) {
      return encoding.item === "json" ? "jsonItems" : null;
    }

    return itemEncoding(encoding.item);
  }

  return styleEncoding(encoding.style, encoding.itemStyles);
}

function nestedParts(
  message: MultipartSequence | MultipartDescriptor
): ts.TypeNode | undefined {
  const repeated = f.createArrayTypeNode(literal("ordered"));

  function partRule(part: Part): ts.TypeNode | undefined {
    if (!part.nested) {
      return undefined;
    }

    const nested = nestedParts(part.nested);

    if (part.repeated === true || part.repeated === "optional") {
      return nested ? f.createArrayTypeNode(nested) : repeated;
    }

    const rule =
      nested ?? (part.nested.prefix ? literal("ordered") : undefined);

    return rule && part.name !== undefined
      ? object(prop(part.name, true, rule))
      : rule;
  }

  if (!message.prefix) {
    const entries = [message, ...(message.branches ?? [])].flatMap((form) =>
      Object.entries(form.fields)
    );

    const fields = [...Map.groupBy(entries, ([name]) => name)].flatMap(
      ([name, parts]) => {
        const rules = new Set(
          parts.flatMap(([, part]) => partRule(part) ?? [])
        );

        return rules.size
          ? [prop(name, true, f.createUnionTypeNode([...rules]))]
          : [];
      }
    );

    return fields.length ? object(...fields) : undefined;
  }

  const prefix = message.prefix.map(partRule);
  const tail = message.tail && partRule(message.tail);

  if (!tail && !prefix.some(Boolean)) {
    return undefined;
  }

  const items = prefix.map((rule) => rule ?? unknownType());

  if (message.tail) {
    const rest = f.createArrayTypeNode(tail ?? unknownType());

    if (!items.length) {
      return rest;
    }

    items.push(f.createRestTypeNode(rest));
  }

  return f.createTupleTypeNode(items);
}

function partEncoding(part: Part) {
  if (part.deferred === true || part.unrestricted === true) {
    return null;
  }

  if (part.style !== undefined) {
    return styleEncoding(part.style, part.itemStyles);
  }

  if (part.itemStyle) {
    return itemEncoding(part.itemStyle);
  }

  if (part.repeated === true || part.repeated === "optional") {
    return part.kind === "json" ? "jsonParts" : "parts";
  }

  return part.kind === "json" ? null : "part";
}

function formField(name: string, rule: string | ts.TypeNode | null) {
  return rule === null
    ? []
    : [prop(name, true, isString(rule) ? literal(rule) : rule)];
}

function formInput(
  build: Deferred,
  encodings?: FormEncodings,
  multipart?: MultipartDescriptor
): Deferred {
  const fields = multipart
    ? Object.entries(multipart.fields).flatMap(([name, part]) =>
        formField(name, partEncoding(part))
      )
    : Object.entries(encodings ?? {}).flatMap(([name, encoding]) =>
        formField(name, urlFieldEncoding(encoding))
      );

  return (inline) => {
    const input = build(inline);

    const form =
      multipart && !fields.length
        ? input
        : f.createTypeReferenceNode("FormFields", [
            input,
            ...(fields.length ? [object(...fields)] : []),
            ...(multipart ? [literal("multipart")] : []),
          ]);

    const nested = multipart && nestedParts(multipart);

    return nested
      ? f.createTypeReferenceNode("MultipartItems", [form, nested])
      : form;
  };
}

function encodedPayload(
  compiler: SchemaCollector,
  media: Media,
  direction: Direction,
  build: Deferred | undefined,
  multipart?: MultipartDescriptor
): Deferred {
  const form = multipart !== undefined || bodyEncoding(media.type) === "form";

  if (compiler.client && direction === "input" && build && form) {
    return formInput(build, media.urlEncoded, multipart);
  }

  if (
    compiler.client &&
    compiler.usesText(media, direction) &&
    !mediaType(media.type).includes("*")
  ) {
    compiler.checkText(media);

    return (inline) =>
      f.createTypeReferenceNode("TextValue", [
        build?.(inline) ?? unknownType(),
        ...(direction === "input" ? [f.createTypeReferenceNode("Blob")] : []),
      ]);
  }

  if (build) {
    return build;
  }

  if (
    compiler.client &&
    direction === "output" &&
    bodyEncoding(media.type) === "form"
  ) {
    return () => f.createKeywordTypeNode(ts.SyntaxKind.StringKeyword);
  }

  if (mediaType(media.type) === "multipart/form-data") {
    return () => f.createTypeReferenceNode("FormData");
  }

  return unknownType;
}

function payload(
  compiler: SchemaCollector,
  media: Media,
  direction: "input" | "output",
  hint: string
): Deferred {
  const body =
    media.schema && compiler.type(media.schema, direction, hint, media);

  if (media.kind === "binary" && body?.expr === "Blob") {
    return defer(body);
  }

  const build = body && defer(body);

  const item =
    media.itemSchema &&
    defer(compiler.type(media.itemSchema, direction, `${hint}Item`, media));

  for (const header of compiler.forms.multipartHeaders.get(media) ?? []) {
    compiler.type(header, direction, `${hint}PartHeader`);
  }

  for (const form of compiler.forms.nestedForms.get(media) ?? []) {
    compiler.type(form.schema, direction, `${hint}Form`, form);
  }

  const multipart = compiler.forms.multipartDescriptors.get(media);
  const ordered = multipart?.prefix !== undefined;

  if (media.kind === "sequence" || ordered) {
    return (inline) => {
      const sse = media.sequence === "sse";

      const fields =
        item?.(inline) ??
        (ordered && !build ? f.createTypeReferenceNode("Blob") : unknownType());

      const element = sse
        ? f.createTypeReferenceNode("ParsedEvent", [fields])
        : fields;

      if (!build && direction === "output") {
        return f.createTypeReferenceNode("AsyncIterable", [element]);
      }

      const sequence = build
        ? f.createTypeReferenceNode("SequenceItems", [
            build(inline),
            fields,
            ...(sse ? [literal("sse")] : []),
          ])
        : f.createArrayTypeNode(element);

      if (compiler.client && ordered && direction === "input") {
        const nested = nestedParts(multipart);

        return f.createTypeReferenceNode(
          "MultipartItems",
          nested ? [sequence, nested] : [sequence]
        );
      }

      return sequence;
    };
  }

  if (media.kind === "events" && direction === "output") {
    return (inline) =>
      f.createTypeReferenceNode("AsyncIterable", [
        f.createTypeReferenceNode("ServerEvent", [
          build?.(inline) ??
            f.createKeywordTypeNode(ts.SyntaxKind.StringKeyword),
        ]),
      ]);
  }

  const value = encodedPayload(compiler, media, direction, build, multipart);

  return body?.excludeString === true
    ? (inline) =>
        f.createTypeReferenceNode("Exclude", [
          value(inline),
          f.createKeywordTypeNode(ts.SyntaxKind.StringKeyword),
        ])
    : value;
}

function parameterType(
  compiler: SchemaCollector,
  parameter: Parameter,
  hint: string,
  inferred: string[]
): Deferred {
  const build = defer(compiler.type(parameter.schema, "input", hint));
  const encoding = parameterEncoding(parameter);

  if (!compiler.client || encoding === "json") {
    return build;
  }

  if (parameter.in === "querystring" && !isString(parameter.content)) {
    return formInput(
      (inline) => f.createTypeReferenceNode("FormQuery", [build(inline)]),
      parameter.content.urlEncoded
    );
  }

  if (encoding === "text") {
    const omitNull = parameter.in !== "querystring" && !parameter.required;
    compiler.checkText(parameter, omitNull);

    return (inline) =>
      f.createTypeReferenceNode("TextValue", [
        build(inline),
        ...(omitNull ? [f.createLiteralTypeNode(f.createNull())] : []),
      ]);
  }

  const supplied: ts.TypeNode[] = [];

  const objectMode = parameter.required
    ? compiler.parameterObject(parameter.schema)
    : null;

  if (objectMode !== null) {
    const name = `Supplied${inferred.length}`;
    inferred.push(name);
    supplied.push(f.createTypeReferenceNode(name));

    if (objectMode === "closed") {
      supplied.push(f.createKeywordTypeNode(ts.SyntaxKind.StringKeyword));
    } else if (objectMode !== "open") {
      supplied.push(
        objectMode.length
          ? f.createUnionTypeNode(objectMode.map(literal))
          : never()
      );
    }
  }

  return (inline) =>
    f.createTypeReferenceNode("StyledParameter", [
      build(inline),
      f.createLiteralTypeNode(
        parameter.required ? f.createTrue() : f.createFalse()
      ),
      literal(encoding),
      ...supplied,
    ]);
}

// The tuple follows the same precedence as matchMedia. A stable sort keeps
// document order when two declarations have the same specificity.
function requestChoices(
  inline: Inline,
  variants: { type: string; build: Deferred }[],
  description?: string
) {
  const choices = variants
    .map(({ type, build }) => ({
      ...mediaPreference(type, false),
      type,
      entry: f.createTupleTypeNode([literal(type), build(inline)]),
    }))
    .toSorted(compareMedia);

  const args: ts.TypeNode[] = [
    f.createTypeReferenceNode("SelectedContentType"),
    f.createTupleTypeNode(choices.map(({ entry }) => entry)),
  ];

  // Omitted JSON charset changes the order only when UTF-8 is declared.
  // Emit indices so even large inline body types appear just once.
  if (choices.some(({ required }) => required.get("charset") === "utf-8")) {
    const implicit = choices
      .map(({ type }, index) => ({ ...mediaPreference(type, true), index }))
      .toSorted(compareMedia);

    args.push(
      f.createTupleTypeNode(
        implicit.map(({ index }) =>
          f.createLiteralTypeNode(f.createNumericLiteral(index))
        )
      )
    );
  }

  return describe(
    f.createTypeReferenceNode("RequestContent", args),
    description
  );
}

function requestType(
  compiler: SchemaCollector,
  op: Operation,
  hint: string,
  ranged: boolean,
  inferred: string[]
): Deferred {
  const fields: Deferred<ts.PropertySignatureDeclaration>[] = [];

  for (const [location, key] of [
    ["path", "path"],
    ["query", "query"],
    ["header", "headers"],
    ["cookie", "cookies"],
  ] as const) {
    const params = op.parameters.filter((p) => p.in === location);

    if (!params.length) {
      continue;
    }

    const members = params.map((p) => {
      const type = parameterType(compiler, p, hint + key + p.name, inferred);

      return (inline: Inline) =>
        describe(prop(p.name, p.required, type(inline)), p.description);
    });

    fields.push((inline) =>
      prop(
        key,
        params.some((p) => p.required),
        object(...members.map((fn) => fn(inline)))
      )
    );
  }

  const whole = op.parameters.find((p) => p.in === "querystring");

  if (whole) {
    const type = parameterType(compiler, whole, `${hint}Query`, inferred);
    fields.push((inline) =>
      describe(prop("query", whole.required, type(inline)), whole.description)
    );
  }

  const { body } = op;

  if (body) {
    const variants = body.content.map((m) => ({
      type: m.type,
      build: payload(compiler, m, "input", `${hint}Body`),
    }));

    const [single] = variants;

    const infer = variants.length === 1 && single !== undefined && ranged;

    if (variants.length > 1 || infer) {
      return (inline) => {
        const branches: ts.TypeNode[] = ranged
          ? [requestChoices(inline, variants, body.description)]
          : variants.map((v) =>
              object(
                prop("contentType", true, literal(v.type)),
                describe(prop("body", true, v.build(inline)), body.description)
              )
            );

        if (infer) {
          branches.push(
            object(
              prop("contentType", false, never()),
              prop(
                "body",
                true,
                f.createIntersectionTypeNode([
                  single.build(inline),
                  f.createTypeReferenceNode("Blob"),
                ])
              )
            )
          );
        }

        if (!body.required) {
          branches.push(
            object(
              prop("contentType", false, never()),
              prop("body", false, never())
            )
          );
        }

        const union = f.createUnionTypeNode(branches);

        return fields.length
          ? f.createIntersectionTypeNode([
              object(...fields.map((fn) => fn(inline))),
              union,
            ])
          : union;
      };
    }

    fields.push((inline) =>
      describe(
        prop(
          "body",
          body.required,
          single ? single.build(inline) : unknownType()
        ),
        body.description
      )
    );
  }

  return (inline) =>
    fields.length
      ? object(...fields.map((fn) => fn(inline)))
      : f.createTypeReferenceNode("Record", [
          f.createKeywordTypeNode(ts.SyntaxKind.StringKeyword),
          never(),
        ]);
}

const empty = () => object(prop("kind", true, literal("empty")));
const bodyless = [204, 205, 304];

export function withReachableResponseMedia(op: Operation): Operation {
  return {
    ...op,
    responses: op.responses.map((response) =>
      op.wireMethod === "HEAD" || bodyless.includes(Number(response.status))
        ? { ...response, content: [] }
        : response
    ),
  };
}

function responsePayload(
  compiler: SchemaCollector,
  media: OutputMedia,
  hint: string
): Deferred {
  const value = payload(compiler, media, "output", hint);

  if (!compiler.client || media.kind !== "value" || !media.schema) {
    return value;
  }

  const binary =
    media.binaryVariant &&
    payload(compiler, media.binaryVariant, "output", `${hint}Binary`);

  const nativeForm = acceptsMedia(media.type, "multipart/form-data");

  if (!binary && !nativeForm) {
    return value;
  }

  return (inline) =>
    f.createUnionTypeNode([
      value(inline),
      ...(binary ? [binary(inline)] : []),
      ...(nativeForm ? [f.createTypeReferenceNode("FormData")] : []),
    ]);
}

function responseType(
  compiler: SchemaCollector,
  info: ResponseInfo,
  hint: string
): Deferred {
  const { status } = info;
  const exact = /^[1-5]\d\d$/u.test(status);

  const canBeEmpty =
    !exact &&
    bodyless.some(
      (code) => status === "default" || status.startsWith(String(code)[0] ?? "")
    );

  const media = info.content.map((m) => ({
    type: m.type,
    build: responsePayload(compiler, m, `${hint}Response${status}`),
  }));

  return (inline) => {
    const variants: ts.TypeNode[] = media.map((m) =>
      f.createTypeReferenceNode("Decoded", [literal(m.type), m.build(inline)])
    );

    if (!media.length || canBeEmpty) {
      variants.push(empty());
    }

    const node = f.createTypeReferenceNode("HttpCase", [
      literal(status),
      exact
        ? f.createLiteralTypeNode(f.createNumericLiteral(Number(status)))
        : f.createKeywordTypeNode(ts.SyntaxKind.NumberKeyword),
      f.createUnionTypeNode(variants),
    ]);

    return describe(
      node,
      [info.summary, info.description, ...(info.links ?? [])]
        .filter(Boolean)
        .join("\n")
    );
  };
}

function operationDescriptor(
  op: Operation,
  method: string,
  {
    validators: { lookup },
    textScalars,
    forms: {
      multipartDescriptors,
      multipartHeaders,
      nestedForms,
      urlFormReplies,
    },
  }: EmittedSchemas
) {
  const validation = (site: ValidationSite, direction: Direction) => {
    const validator = lookup(site, direction);

    return validator ? { validator } : {};
  };

  const itemValidation = (media: Media, direction: Direction) => {
    const itemValidator =
      media.itemSchema && lookup(media.itemSchema, direction);

    return itemValidator ? { itemValidator } : {};
  };

  function requestMedia(media: InputMedia): RequestMedia<RuntimeRef> {
    const base = { type: media.type, ...validation(media, "input") };

    switch (media.kind) {
      case "value":
      case "binary": {
        return base;
      }

      case "yaml": {
        return { ...base, yaml: true };
      }

      case "sequence": {
        return {
          ...base,
          sequence: media.sequence,
          ...itemValidation(media, "input"),
        };
      }

      case "urlEncodedRequest": {
        return { ...base, urlEncoded: media.urlEncoded };
      }

      case "multipart": {
        const form = multipartDescriptors.get(media);

        if (!form) {
          return base;
        }

        const formValidators = nestedForms
          .get(media)
          ?.map((child) => validation(child, "input"));

        const message = { ...base, ...(formValidators && { formValidators }) };

        return form.prefix
          ? { ...message, ordered: form, ...itemValidation(media, "input") }
          : { ...message, form };
      }

      default: {
        media satisfies never;
        throw new Error("Unknown request representation");
      }
    }
  }

  function responseMedia(
    media: OutputMedia
  ): ResponseContent<RuntimeRef, RuntimeRef> {
    const base = { type: media.type, ...validation(media, "output") };

    function sequenceResponse() {
      const item = itemValidation(media, "output");

      return media.schema
        ? { ...base, ...item, complete: true as const }
        : { type: media.type, ...item };
    }

    switch (media.kind) {
      case "binary": {
        return { ...base, binary: true };
      }

      case "yaml": {
        return { ...base, yaml: true };
      }

      case "events": {
        return { ...base, events: media.events };
      }

      case "sequence": {
        return {
          ...sequenceResponse(),
          sequence: media.sequence,
        };
      }

      case "value":
      case "urlEncodedResponse": {
        const urlEncoded = urlFormReplies.get(media);

        if (urlEncoded) {
          return { ...base, urlEncoded };
        }

        const scalars = textScalars.get(media);

        const binaryValidator =
          media.binaryVariant && lookup(media.binaryVariant, "output");

        return {
          ...base,
          ...(scalars && { textScalars: scalars }),
          ...(binaryValidator && { binaryValidator }),
        };
      }

      case "multipart": {
        const form = multipartDescriptors.get(media);

        if (!form) {
          return base;
        }

        const headerValidators = multipartHeaders
          .get(media)
          ?.map((schema) => validation(schema, "output"));

        const reader = {
          parse: new RuntimeRef("parseMultipartStream"),
          ...(headerValidators && { headerValidators }),
        };

        return form.prefix
          ? {
              ...sequenceResponse(),
              ordered: { ...form, ...reader },
            }
          : { ...base, form: { ...form, ...reader } };
      }

      default: {
        media satisfies never;
        throw new Error("Unknown response representation");
      }
    }
  }

  return {
    method: op.wireMethod,
    path: op.path,
    operationId: op.operationId ?? method,
    ...(op.server !== undefined && { server: op.server }),
    parameters: op.parameters.map(
      ({ schema, description: _, ...parameter }) => ({
        ...parameter,
        ...validation(schema, "input"),
      })
    ),
    security: op.security,
    ...(op.securitySchemes && { securitySchemes: op.securitySchemes }),
    ...(op.body && {
      body: {
        required: op.body.required,
        media: op.body.content.map(requestMedia),
      },
    }),
    responses: op.responses.map(({ status, content }) => ({
      status,
      media: content.map(responseMedia),
    })),
  } satisfies OperationDescriptor<RuntimeRef, RuntimeRef>;
}

const typeParameter = (
  name: string,
  constraint?: ts.TypeNode,
  defaultType?: ts.TypeNode
) =>
  f.createTypeParameterDeclaration(
    undefined,
    f.createIdentifier(name),
    constraint,
    undefined,
    defaultType
  );

const alias = (
  name: string,
  type: ts.TypeNode,
  ranged = false,
  inferred: string[] = []
) =>
  f.createTypeAliasDeclaration(
    [f.createModifier(ts.SyntaxKind.ExportKeyword)],
    f.createIdentifier(name),
    [
      ...(ranged
        ? [
            typeParameter(
              "SelectedContentType",
              f.createKeywordTypeNode(ts.SyntaxKind.StringKeyword)
            ),
          ]
        : []),
      ...inferred.map((id) => typeParameter(id, undefined, unknownType())),
    ],
    type
  );

export function compileOperation(
  compiler: SchemaCollector,
  op: Operation,
  method: string,
  hint: string
) {
  const choices = op.body?.content ?? [];

  const ranged = choices.some(({ type }) => mediaSpecificity(type) < 2);

  const inferred: string[] = [];
  const input = requestType(compiler, op, hint, ranged, inferred);

  const docs = [
    op.summary,
    op.description,
    `@request ${op.wireMethod}:${op.path}`,
    op.deprecated && "@deprecated",
  ]
    .filter(Boolean)
    .join("\n");

  const responses = op.responses.map((info) =>
    responseType(compiler, info, hint)
  );

  return {
    inferred,
    emit(schemas: EmittedSchemas, inputName: string, resultName: string) {
      const { inline } = schemas;
      const cases = responses.map((make) => make(inline));

      if (!op.responses.some((r) => r.status === "default")) {
        cases.push(
          f.createTypeReferenceNode("HttpCase", [
            f.createLiteralTypeNode(f.createNull()),
            f.createKeywordTypeNode(ts.SyntaxKind.NumberKeyword),
            empty(),
          ])
        );
      }

      return {
        method,
        ranged,
        inferred,
        input: inputName,
        result: resultName,
        comment: `/** ${commentText(docs)} */\n`,
        required:
          op.parameters.some((p) => p.required) || op.body?.required === true,
        declarations: [
          describe(alias(inputName, input(inline), ranged, inferred), docs),
          alias(resultName, f.createUnionTypeNode(cases)),
        ],
        descriptor: operationDescriptor(op, method, schemas),
      };
    },
  };
}
