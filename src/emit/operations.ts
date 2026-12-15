import * as ts from "typescript/ast";

import type { SchemaCompiler } from "../compiler/index.ts";
import { RuntimeRef } from "../compiler/validators.ts";
import type {
  ValidationSite,
  ValidatorLookup,
} from "../compiler/validators.ts";
import type {
  Operation,
  OperationDescriptor,
  ResponseInfo,
  Media,
  Direction,
} from "../ir.ts";
import { mediaType, validMedia } from "../runtime/fetch.ts";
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

function eventRecord() {
  const text = () => f.createKeywordTypeNode(ts.SyntaxKind.StringKeyword);

  return object(
    prop("data", true, text()),
    prop("event", false, text()),
    prop("id", false, text()),
    prop("retry", false, f.createKeywordTypeNode(ts.SyntaxKind.NumberKeyword))
  );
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
      const types = item ? [item()] : [];

      if (ordered && !build && !item) {
        types.push(f.createTypeReferenceNode("Blob"));
      }

      if (media.sequence === "sse") {
        types.push(eventRecord());
      }

      const element = types.length
        ? f.createIntersectionTypeNode(types)
        : unknownType();

      if (direction === "output" && !build) {
        return f.createTypeReferenceNode("AsyncIterable", [element]);
      }

      return build
        ? f.createTypeReferenceNode("SequenceItems", [build(), element])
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

  if (build) {
    return build;
  }

  if (mediaType(media.type) === "multipart/form-data") {
    return () => f.createTypeReferenceNode("FormData");
  }

  return unknownType;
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

function requestType(
  compiler: SchemaCompiler,
  op: Operation,
  hint: string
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
      const type = compiler.type(p.schema, "input", hint + key + p.name);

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
    const type = compiler.type(whole.schema, "input", `${hint}Query`);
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
        const branches = variants.map((v) =>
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

const alias = (name: string, type: ts.TypeNode) =>
  f.createTypeAliasDeclaration(
    [f.createModifier(ts.SyntaxKind.ExportKeyword)],
    f.createIdentifier(name),
    undefined,
    type
  );

export function compileOperation(
  compiler: SchemaCompiler,
  op: Operation,
  method: string,
  hint: string
) {
  const input = requestType(compiler, op, hint);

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
        describe(alias(inputName, input()), docs),
        alias(resultName, f.createUnionTypeNode(cases)),
      ];
    },
  };
}
