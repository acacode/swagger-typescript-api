import * as ts from "typescript/ast";

import type { SchemaCompiler } from "../compiler/index.ts";
import { RuntimeRef } from "../compiler/validators.ts";
import type {
  ValidationSite,
  ValidatorLookup,
} from "../compiler/validators.ts";
import { isString } from "../input/values.ts";
import type {
  Operation,
  OperationDescriptor,
  ResponseInfo,
  Media,
  Direction,
  Parameter,
} from "../ir.ts";
import {
  mediaType,
  validMedia,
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
  Part,
} from "../runtime/types.ts";
import * as compilerApi from "../typescript.ts";

const f = compilerApi.factory;

type Deferred = () => ts.TypeNode;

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

function urlFieldEncoding(encoding: FormEncodings[string]) {
  if (isString(encoding)) {
    return encoding === "json" ? "json" : null;
  }

  if ("item" in encoding) {
    return encoding.item === "json" ? "jsonItems" : null;
  }

  return styleEncoding(encoding.style, encoding.itemStyles);
}

function partEncoding(part: Part) {
  if (part.deferred === true || part.unrestricted === true) {
    return null;
  }

  if (part.style !== undefined) {
    return styleEncoding(part.style, part.itemStyles);
  }

  if (part.repeated === true) {
    return part.kind === "json" && !part.itemStyle ? "jsonParts" : "parts";
  }

  return part.kind === "json" ? null : "part";
}

function formField(name: string, rule: string | null) {
  return rule === null ? [] : [prop(name, true, literal(rule))];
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

  if (multipart && !fields.length) {
    return build;
  }

  return () => {
    const args = [build()];

    if (fields.length) {
      args.push(object(...fields));
    }

    if (multipart) {
      args.push(literal("multipart"));
    }

    return f.createTypeReferenceNode("FormFields", args);
  };
}

function encodedPayload(
  compiler: SchemaCompiler,
  media: Media,
  direction: Direction,
  build: Deferred | undefined,
  multipart?: MultipartDescriptor
): Deferred {
  const form = multipart !== undefined || bodyEncoding(media.type) === "form";

  if (compiler.client && direction === "input" && build && form) {
    return formInput(build, media.urlEncoded, multipart);
  }

  const ordinary = media.binary !== true && !media.multipart;

  if (
    compiler.client &&
    ordinary &&
    !mediaType(media.type).includes("*") &&
    bodyEncoding(media.type) === "text"
  ) {
    compiler.checkText(media);

    return () =>
      f.createTypeReferenceNode("TextValue", [
        build?.() ?? unknownType(),
        ...(direction === "input" ? [f.createTypeReferenceNode("Blob")] : []),
      ]);
  }

  if (build) {
    return build;
  }

  if (mediaType(media.type) === "multipart/form-data") {
    return () => f.createTypeReferenceNode("FormData");
  }

  return unknownType;
}

function payload(
  compiler: SchemaCompiler,
  media: Media,
  direction: "input" | "output",
  hint: string
): Deferred {
  const build =
    media.schema && compiler.type(media.schema, direction, hint, media);

  const item =
    media.itemSchema &&
    compiler.type(media.itemSchema, direction, `${hint}Item`, media);

  for (const header of compiler.multipartHeaders.get(media) ?? []) {
    compiler.type(header, direction, `${hint}PartHeader`);
  }

  for (const form of compiler.nestedForms.get(media) ?? []) {
    compiler.type(form.schema, direction, `${hint}Form`, form);
  }

  const multipart = compiler.multipartDescriptors.get(media);
  const ordered = multipart !== undefined && "prefix" in multipart;

  if (media.sequence || item || ordered) {
    return () => {
      const sse = media.sequence === "sse";

      const fields =
        item?.() ??
        (ordered && !build ? f.createTypeReferenceNode("Blob") : unknownType());

      if (build) {
        return f.createTypeReferenceNode("SequenceItems", [
          build(),
          fields,
          ...(sse ? [literal("sse")] : []),
        ]);
      }

      const element = sse
        ? f.createTypeReferenceNode("ParsedEvent", [fields])
        : fields;

      return direction === "output"
        ? f.createTypeReferenceNode("AsyncIterable", [element])
        : f.createArrayTypeNode(element);
    };
  }

  if (media.events && direction === "output") {
    return () =>
      f.createTypeReferenceNode("AsyncIterable", [
        f.createTypeReferenceNode("ServerEvent", [
          build?.() ?? f.createKeywordTypeNode(ts.SyntaxKind.StringKeyword),
        ]),
      ]);
  }

  return encodedPayload(compiler, media, direction, build, multipart);
}

function parameterType(
  compiler: SchemaCompiler,
  parameter: Parameter,
  hint: string,
  inferred: string[]
): Deferred {
  const build = compiler.type(parameter.schema, "input", hint);
  const encoding = parameterEncoding(parameter);

  if (!compiler.client || encoding === "json") {
    return build;
  }

  if (parameter.in === "querystring" && !isString(parameter.content)) {
    return formInput(
      () => f.createTypeReferenceNode("FormQuery", [build()]),
      parameter.content.urlEncoded
    );
  }

  if (encoding === "text") {
    const omitNull = parameter.in !== "querystring" && !parameter.required;
    compiler.checkText(parameter, omitNull);

    return () =>
      f.createTypeReferenceNode("TextValue", [
        build(),
        ...(omitNull ? [f.createLiteralTypeNode(f.createNull())] : []),
      ]);
  }

  const supplied: ts.TypeNode[] = [];

  if (parameter.required && compiler.allowsObject(parameter.schema)) {
    const name = `Supplied${inferred.length}`;
    inferred.push(name);
    supplied.push(f.createTypeReferenceNode(name));
  }

  return () =>
    f.createTypeReferenceNode("StyledParameter", [
      build(),
      f.createLiteralTypeNode(
        parameter.required ? f.createTrue() : f.createFalse()
      ),
      literal(encoding),
      ...supplied,
    ]);
}

function requestContentType(type: string) {
  const mime = mediaType(type);

  if (!mime.endsWith("/*") || !validMedia(mime, "range")) {
    return literal(type);
  }

  const string = () => f.createKeywordTypeNode(ts.SyntaxKind.StringKeyword);
  const flags = ts.TokenFlags.None;
  const head = mime === "*/*" ? "" : mime.slice(0, -1);
  const spans = [];

  if (!head) {
    spans.push(
      f.createTemplateLiteralTypeSpan(
        string(),
        f.createTemplateMiddle("/", "/", flags)
      )
    );
  }

  spans.push(
    f.createTemplateLiteralTypeSpan(
      string(),
      f.createTemplateTail("", "", flags)
    )
  );

  return f.createTemplateLiteralTypeNode(
    f.createTemplateHead(head, head.replaceAll("`", "\\`"), flags),
    spans
  );
}

// The tuple follows the same precedence as matchMedia. A stable sort keeps
// document order when two declarations have the same specificity.
function requestChoices(
  variants: { type: string; build: Deferred }[],
  description?: string
) {
  const choices = variants
    .map(({ type, build }) => ({
      ...mediaPreference(type, false),
      type,
      entry: f.createTupleTypeNode([literal(type), build()]),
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
  compiler: SchemaCompiler,
  op: Operation,
  hint: string,
  ranged: boolean,
  inferred: string[]
): Deferred {
  const fields: (() => ts.PropertySignatureDeclaration)[] = [];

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

      return () => describe(prop(p.name, p.required, type()), p.description);
    });

    fields.push(() =>
      prop(
        key,
        params.some((p) => p.required),
        object(...members.map((fn) => fn()))
      )
    );
  }

  const whole = op.parameters.find((p) => p.in === "querystring");

  if (whole) {
    const type = parameterType(compiler, whole, `${hint}Query`, inferred);
    fields.push(() =>
      describe(prop("query", whole.required, type()), whole.description)
    );
  }

  const { body } = op;

  if (body) {
    const variants = body.content.map((m) => ({
      type: m.type,
      build: payload(compiler, m, "input", `${hint}Body`),
    }));

    const [single] = variants;

    const infer =
      variants.length === 1 &&
      single !== undefined &&
      mediaType(single.type).endsWith("/*");

    if (variants.length > 1 || infer) {
      return () => {
        const branches: ts.TypeNode[] = ranged
          ? [requestChoices(variants, body.description)]
          : variants.map((v) =>
              object(
                prop("contentType", true, requestContentType(v.type)),
                describe(prop("body", true, v.build()), body.description)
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
                  single.build(),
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
              object(...fields.map((fn) => fn())),
              union,
            ])
          : union;
      };
    }

    fields.push(() =>
      describe(
        prop("body", body.required, single ? single.build() : unknownType()),
        body.description
      )
    );
  }

  return () =>
    fields.length
      ? object(...fields.map((fn) => fn()))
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

function responseType(
  compiler: SchemaCompiler,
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
    build: payload(compiler, m, "output", `${hint}Response${status}`),
  }));

  return () => {
    const variants: ts.TypeNode[] = media.map((m) =>
      f.createTypeReferenceNode("Decoded", [literal(m.type), m.build()])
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
  lookup: ValidatorLookup,
  op: Operation,
  method: string,
  {
    multipartDescriptors,
    multipartHeaders,
    nestedForms,
    urlFormReplies,
  }: SchemaCompiler
) {
  const validation = (site: ValidationSite, direction: Direction) => {
    const validator = lookup(site, direction);

    return validator ? { validator } : {};
  };

  const mediaValidation = (media: Media, direction: Direction) => {
    const descriptor = multipartDescriptors.get(media);
    const ordered = descriptor !== undefined && "prefix" in descriptor;

    const formValidators = nestedForms
      .get(media)
      ?.map((form) => validation(form, direction));

    const itemValidator =
      media.itemSchema && lookup(media.itemSchema, direction);

    return {
      ...validation(media, direction),
      ...(itemValidator && { itemValidator }),
      ...(formValidators && { formValidators }),
      ...(media.sequence && { sequence: media.sequence }),
      ...((ordered || media.sequence !== undefined) &&
        media.schema && { complete: true }),
    };
  };

  return {
    method: op.wireMethod,
    path: op.path,
    operationId: op.operationId ?? method,
    ...(op.server !== undefined && { server: op.server }),
    parameters: op.parameters.map(
      ({ schema, description: _, ...parameter }) => {
        const validator = validation(schema, "input");

        if (parameter.encoding === "json" && parameter.in !== "querystring") {
          const { name, required, encoding, cookieStyle } = parameter;

          return {
            in: parameter.in,
            name,
            required,
            encoding,
            ...(cookieStyle && { cookieStyle }),
            ...validator,
          };
        }

        return { ...parameter, ...validator };
      }
    ),
    security: op.security,
    ...(op.securitySchemes && { securitySchemes: op.securitySchemes }),
    ...(op.body && {
      body: {
        required: op.body.required,
        media: op.body.content.map((media) => {
          const form = multipartDescriptors.get(media);

          return {
            type: media.type,
            ...mediaValidation(media, "input"),
            ...(form && ("prefix" in form ? { ordered: form } : { form })),
            ...(media.urlEncoded && { urlEncoded: media.urlEncoded }),
          };
        }),
      },
    }),
    responses: op.responses.map(({ status, content }) => ({
      status,
      media: content.map((media) => {
        const { type, binary, events } = media;
        const form = multipartDescriptors.get(media);
        const urlEncoded = urlFormReplies.get(media);
        const schemas = multipartHeaders.get(media);

        const headerValidators = schemas?.map((schema) =>
          validation(schema, "output")
        );

        const parsed = form && {
          ...form,
          parse: new RuntimeRef("parseMultipartStream"),
          ...(headerValidators && { headerValidators }),
        };

        return {
          type,
          ...(binary === true && { binary }),
          ...(events && { events }),
          ...(urlEncoded && { urlEncoded }),
          ...mediaValidation(media, "output"),
          ...(parsed &&
            ("prefix" in parsed ? { ordered: parsed } : { form: parsed })),
        };
      }),
    })),
  } satisfies OperationDescriptor<RuntimeRef, RuntimeRef>;
}

const typeParameter = (name: string, constraint?: ts.TypeNode) =>
  f.createTypeParameterDeclaration(
    undefined,
    f.createIdentifier(name),
    constraint,
    undefined,
    constraint ?? unknownType()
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
      ...inferred.map((id) => typeParameter(id)),
    ],
    type
  );

export function compileOperation(
  compiler: SchemaCompiler,
  op: Operation,
  method: string,
  hint: string
) {
  const choices = op.body?.content ?? [];

  const ranged =
    compiler.client &&
    choices.length > 1 &&
    choices.some(({ type }) => mediaSpecificity(type) < 2);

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
    method,
    ranged,
    inferred,
    comment: `/** ${commentText(docs)} */\n`,
    descriptor: (lookup: ValidatorLookup) =>
      operationDescriptor(lookup, op, method, compiler),
    required:
      op.parameters.some((p) => p.required) || op.body?.required === true,
    declarations(inputName: string, resultName: string) {
      const cases = responses.map((make) => make());

      if (!op.responses.some((r) => r.status === "default")) {
        cases.push(
          f.createTypeReferenceNode("HttpCase", [
            f.createLiteralTypeNode(f.createNull()),
            f.createKeywordTypeNode(ts.SyntaxKind.NumberKeyword),
            empty(),
          ])
        );
      }

      return [
        describe(alias(inputName, input(), ranged, inferred), docs),
        alias(resultName, f.createUnionTypeNode(cases)),
      ];
    },
  };
}
