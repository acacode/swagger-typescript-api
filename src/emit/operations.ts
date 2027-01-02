import * as ts from "typescript/ast";

import type { ClosedBound } from "../compiler/composition.ts";
import { patternKey } from "../compiler/composition.ts";
import type {
  InputDictionary,
  InputIntegers,
  StringOverlap,
} from "../compiler/emit.ts";
import {
  inputDictionary,
  inputIntegerItems,
  inputIntegers,
  integerValues,
  isScalarChoice,
  openRow,
  resolveReference,
} from "../compiler/emit.ts";
import type { SchemaCollector, EmittedSchemas } from "../compiler/index.ts";
import { typeProjection } from "../compiler/names.ts";
import { untypedObject } from "../compiler/property-choices.ts";
import { typeProductLimit } from "../compiler/type-products.ts";
import { objectProjection } from "../compiler/types.ts";
import type { RemainingKeys, TypeExpr, TypeUse } from "../compiler/types.ts";
import { RuntimeRef } from "../compiler/validators.ts";
import type { ValidationSite } from "../compiler/validators.ts";
import { isBoolean, isNumber, isString } from "../input/values.ts";
import type {
  NodeRef,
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
  multipart as multipartType,
} from "../runtime/media.ts";
import type {
  DictionaryRule as RuntimeDictionaryRule,
  IntegerFields,
  IntegerItems,
  KeyPattern,
  PatternValue,
} from "../runtime/representations.ts";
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
import { isBigInt } from "../runtime/validation.ts";
import * as compilerApi from "../typescript.ts";

const f = compilerApi.factory;

type Inline = (use: TypeUse, media?: Media) => ts.TypeNode;

type Deferred<T = ts.TypeNode> = (inline: Inline) => T;

function defer(use: TypeUse, media?: Media): Deferred {
  return (inline) => inline(use, media);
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

function suppliedType(inferred: string[]) {
  const name = `Supplied${inferred.length}`;
  inferred.push(name);

  return f.createTypeReferenceNode(name);
}

function formStyle(
  encoding: ParameterStyle | Part,
  supplied: () => ts.TypeNode,
  byItem = false
) {
  const { style = "form", itemStyles, explode = style === "form" } = encoding;
  const kind = styleEncoding(style, itemStyles);

  // Styled multipart objects have no JSON fallback for nested members.
  const styled = kind === "style" && (itemStyles?.length ?? 0) === 0;
  const flat = styled && "kind" in encoding && encoding.kind === "json";

  return object(
    prop("style", true, literal(flat ? "flat" : kind)),
    prop("supplied", true, supplied()),
    ...(byItem
      ? [prop("item", true, literal(explode ? "expanded" : "compact"))]
      : [])
  );
}

function urlFieldEncoding(
  encoding: FormEncodings[string],
  supplied: () => ts.TypeNode
) {
  if (isString(encoding)) {
    return encoding;
  }

  if ("item" in encoding) {
    if (isString(encoding.item)) {
      return encoding.item === "json" ? "jsonItems" : "text";
    }

    return formStyle(encoding.item, supplied, true);
  }

  return formStyle(encoding, supplied);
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

function partEncoding(part: Part, supplied: () => ts.TypeNode) {
  if (part.deferred === true || part.unrestricted === true) {
    return null;
  }

  if (part.style !== undefined) {
    return formStyle(part, supplied);
  }

  if (part.itemStyle) {
    return formStyle(part.itemStyle, supplied, true);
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
  supplied: (name: string) => ts.TypeNode,
  encodings?: FormEncodings,
  multipart?: MultipartDescriptor
): Deferred {
  const fields = multipart
    ? Object.entries(multipart.fields).flatMap(([name, part]) =>
        formField(
          name,
          partEncoding(part, () => supplied(name))
        )
      )
    : Object.entries(encodings ?? {}).flatMap(([name, encoding]) =>
        formField(
          name,
          urlFieldEncoding(encoding, () => supplied(name))
        )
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
  supplied: (name: string) => ts.TypeNode,
  multipart?: MultipartDescriptor
): Deferred {
  const form = multipart !== undefined || bodyEncoding(media.type) === "form";

  if (compiler.client && direction === "input" && build && form) {
    return formInput(build, supplied, media.urlEncoded, multipart);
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
  hint: string,
  supplied: (name: string) => ts.TypeNode = unknownType
): Deferred {
  const body =
    media.schema && compiler.type(media.schema, direction, hint, media);

  if (media.kind === "binary" && body?.expr === "Blob") {
    return defer(body);
  }

  const build = body && defer(body, media);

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

  const value = encodedPayload(
    compiler,
    media,
    direction,
    build,
    supplied,
    multipart
  );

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
      () => suppliedType(inferred),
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
    supplied.push(suppliedType(inferred));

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
function orderedMedia<T extends { type: string }>(variants: readonly T[]) {
  const choices = variants
    .map((media) => ({ ...mediaPreference(media.type, false), media }))
    .toSorted(compareMedia);

  const implicit = choices.some(
    ({ required }) => required.get("charset") === "utf-8"
  )
    ? choices
        .map(({ media }, index) => ({
          ...mediaPreference(media.type, true),
          index,
        }))
        .toSorted(compareMedia)
        .map(({ index }) => index)
    : [];

  return { choices: choices.map(({ media }) => media), implicit };
}

function requestChoices(
  inline: Inline,
  variants: { type: string; build: Deferred; binary?: Deferred }[],
  media: readonly RequestMedia<RuntimeRef>[] | undefined,
  description?: string
) {
  const { choices, implicit } = orderedMedia(variants);

  const checkedForms = new Set(
    media
      ?.filter(
        ({ type, validator, rawRange }) =>
          validator !== undefined &&
          !rawRange &&
          acceptsMedia(type, multipartType)
      )
      .map((item) => item.type)
  );

  const args: ts.TypeNode[] = [
    f.createTypeReferenceNode("SelectedContentType"),
    f.createTupleTypeNode(
      choices.map(({ type, build, binary }) =>
        f.createTupleTypeNode([
          literal(type),
          build(inline),
          ...(binary ? [binary(inline)] : []),
          ...(binary && checkedForms.has(type) ? [literal(multipartType)] : []),
        ])
      )
    ),
  ];

  // Emit indices so even large inline body types appear just once.
  if (implicit.length) {
    args.push(
      f.createTupleTypeNode(
        implicit.map((index) =>
          f.createLiteralTypeNode(f.createNumericLiteral(index))
        )
      )
    );
  }

  const name = media ? "FetchContent" : "RequestContent";

  return describe(f.createTypeReferenceNode(name, args), description);
}

function implicitBlob(type: ts.TypeNode, checked: boolean) {
  const blob = f.createTypeReferenceNode("Blob");

  if (type.kind === ts.SyntaxKind.UnknownKeyword) {
    return blob;
  }

  const parts = ts.isIntersectionTypeNode(type) ? type.types : [type];

  const hasBlob = parts.some(
    (part) =>
      ts.isTypeReferenceNode(part) &&
      ts.isIdentifier(part.typeName) &&
      part.typeName.text === "Blob"
  );

  if (hasBlob) {
    return type;
  }

  if (!checked) {
    return f.createIntersectionTypeNode([type, blob]);
  }

  const encodable = f.createTypeReferenceNode("TextValue", [type, blob]);

  return f.createTypeReferenceNode("Extract", [encodable, blob]);
}

type FormArguments = Map<
  number,
  { name: string; type: string; matches?: [string, boolean][] }
>;

export type MemberField =
  | [string, string]
  | [string, string, string | [string, boolean][]];

function formMatches(
  choices: readonly { type: string }[],
  selected: string
): [string, boolean][] {
  return choices.flatMap(({ type }) =>
    mediaType(type) === mediaType(selected) ? [[type, type === selected]] : []
  );
}

function expandsMembers(encoding: FormEncodings[string] | undefined) {
  if (encoding === undefined || isString(encoding)) {
    return encoding === undefined;
  }

  return "item" in encoding
    ? encoding.item === "json"
    : styleEncoding(encoding.style, encoding.itemStyles) === "style";
}

export type JsonField = [group: string] | [group: string, key: string];

function jsonFields(
  op: Operation,
  schemas: EmittedSchemas,
  inputs: Map<NodeRef, TypeExpr>
): JsonField[] {
  const { checkedJsonValues } = schemas;
  const fields: JsonField[] = [];

  function checked(node?: NodeRef) {
    const expr = node && inputs.get(node);

    return expr !== undefined && checkedJsonValues.has(expr);
  }

  function formKeys(node: NodeRef | undefined) {
    const root = node && inputs.get(node);
    const keys = new Set<string>();
    const pending = new Set<TypeExpr>([root ?? "never"]);

    for (const expr of pending) {
      const type = typeProjection(expr);

      if (isString(type)) {
        continue;
      }

      if (type.kind === "object") {
        for (const field of type.fields.filter((item) =>
          checkedJsonValues.has(item.type)
        )) {
          keys.add(field.name);
        }
      } else if (type.kind === "ref") {
        pending.add(schemas.inputType(type.id) ?? "never");
      } else if ("members" in type) {
        for (const member of type.members) {
          pending.add(member);
        }
      } else if (type.kind === "untyped") {
        pending.add(type.object);
      }
    }

    return keys;
  }

  function encodedFields(
    group: string,
    node: NodeRef | undefined,
    encodings: FormEncodings
  ) {
    const keys = formKeys(node);

    for (const [key, codec] of Object.entries(encodings)) {
      const encoding = !isString(codec) && "item" in codec ? codec.item : codec;

      if (encoding === "json" && keys.has(key)) {
        fields.push([group, key]);
      }
    }
  }

  for (const parameter of op.parameters) {
    if (!checked(parameter.schema)) {
      continue;
    }

    if (parameter.in === "querystring" && !isString(parameter.content)) {
      encodedFields("query", parameter.schema, parameter.content.urlEncoded);
    } else if (parameterEncoding(parameter) === "json") {
      fields.push(
        parameter.in === "querystring"
          ? ["query"]
          : [parameterGroups[parameter.in], parameter.name]
      );
    }
  }

  function bodyFields(entry: InputMedia) {
    const form = schemas.forms.multipartDescriptors.get(entry);

    if (form?.fields) {
      const keys = formKeys(entry.schema);

      for (const [key, part] of Object.entries(form.fields)) {
        if (
          keys.has(key) &&
          ["json", "choice", "multipart"].includes(part.kind)
        ) {
          fields.push(["body", key]);
        }
      }
    } else if (entry.urlEncoded) {
      encodedFields("body", entry.schema, entry.urlEncoded);
    } else if (form || entry.kind === "yaml" || entry.kind === "sequence") {
      fields.push(["body"]);
    }
  }

  for (const entry of op.body?.content ?? []) {
    if (checked(entry.schema) || checked(entry.itemSchema)) {
      bodyFields(entry);
    }
  }

  return fields;
}

function memberFields(
  op: Operation,
  schemas: EmittedSchemas,
  inputs: Map<NodeRef, TypeExpr>,
  ranged: boolean
): MemberField[] {
  const media = op.body?.content ?? [];
  const fields: MemberField[] = [];
  const choices = ranged ? orderedMedia(media).choices : media;

  function resolve(expr: TypeExpr = "never") {
    const type = typeProjection(expr);

    return !isString(type) && type.kind === "ref"
      ? (schemas.inputType(type.id) ?? type)
      : type;
  }

  function untyped(expr?: TypeExpr) {
    const type = resolve(expr);

    if (isString(type)) {
      return type === "unknown";
    }

    return type.kind === "array"
      ? resolve(type.item) === "unknown"
      : type.kind === "object" && type.index === "unknown";
  }

  function form(
    group: string,
    node: NodeRef,
    encodings?: FormEncodings,
    type?: string
  ) {
    const body = resolve(inputs.get(node));

    if (isString(body) || body.kind !== "object") {
      return;
    }

    for (const field of body.fields) {
      if (!untyped(field.type) || !expandsMembers(encodings?.[field.name])) {
        continue;
      }

      if (type !== undefined && media.length > 1) {
        const rule = ranged ? formMatches(choices, type) : type;

        fields.push([group, field.name, rule]);
      } else {
        fields.push([group, field.name]);
      }
    }
  }

  for (const p of op.parameters) {
    if (p.in === "querystring") {
      if (!isString(p.content)) {
        form("query", p.schema, p.content.urlEncoded);
      }
    } else if (
      parameterEncoding(p) === "style" &&
      untyped(inputs.get(p.schema))
    ) {
      fields.push([parameterGroups[p.in], p.name]);
    }
  }

  for (const entry of media) {
    if (entry.schema && bodyEncoding(entry.type) === "form") {
      form("body", entry.schema, entry.urlEncoded, entry.type);
    }
  }

  return fields;
}

const parameterGroups = {
  path: "path",
  query: "query",
  header: "headers",
  cookie: "cookies",
};

function requestType(
  compiler: SchemaCollector,
  op: Operation,
  hint: string,
  ranged: boolean,
  inferred: string[],
  formFields: FormArguments
): (
  inline: Inline,
  media: readonly RequestMedia<RuntimeRef>[] | undefined
) => ts.TypeNode {
  const fields: Deferred<ts.PropertySignatureDeclaration>[] = [];

  for (const [location, key] of Object.entries(parameterGroups)) {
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
    const variants = body.content.map((media) => {
      const { type, binaryVariant } = media;

      const build = payload(compiler, media, "input", `${hint}Body`, (name) => {
        formFields.set(inferred.length, { name, type });

        return suppliedType(inferred);
      });

      if (
        !compiler.client ||
        (media.kind !== "value" && media.kind !== "binary") ||
        mediaSpecificity(type) === 2
      ) {
        return { type, build };
      }

      const binary = binaryVariant
        ? payload(compiler, binaryVariant, "input", `${hint}Binary`)
        : build;

      return { type, build, binary };
    });

    const [single] = variants;

    const infer = variants.length === 1 && single !== undefined && ranged;

    if (variants.length > 1 || infer) {
      return (inline, media) => {
        const branches: ts.TypeNode[] = ranged
          ? [requestChoices(inline, variants, media, body.description)]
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
                implicitBlob(
                  (single.binary ?? single.build)(inline),
                  media?.[0]?.validator !== undefined
                )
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
    textMatchers,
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
      case "value": {
        const binaryValidator =
          media.binaryVariant && lookup(media.binaryVariant, "input");

        return binaryValidator && binaryValidator !== base.validator
          ? { ...base, binaryValidator }
          : base;
      }

      case "binary": {
        return mediaSpecificity(media.type) < 2
          ? { ...base, rawRange: true }
          : base;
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
  ): ResponseContent<RuntimeRef, RuntimeRef, RuntimeRef> {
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

        const binaryValidator =
          media.binaryVariant && lookup(media.binaryVariant, "output");

        const textMatcher = textMatchers.get(media);

        return {
          ...base,
          ...textScalars.get(media),
          ...(textMatcher && { textMatcher }),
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
  } satisfies OperationDescriptor<RuntimeRef, RuntimeRef, RuntimeRef>;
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

export interface RequestGuard {
  name: string;
  args: string[];
  inferKeys: boolean;
  preserveLiterals: boolean;
  inferInteger?: boolean;
  fields?: FormArguments;
}

function requestRule(media: RequestMedia<RuntimeRef>) {
  if (media.rawRange === true) {
    return "range";
  }

  if (media.validator || media.form || media.urlEncoded) {
    return "checked";
  }

  return mediaSpecificity(media.type) < 2 ? "range" : "open";
}

class EnumReference {
  readonly literal: string;

  constructor(identifier: string) {
    this.literal = identifier;
  }
}

const finiteFields = Symbol("finiteFields");

interface FiniteFields {
  [finiteFields]: Record<string, boolean>;
}

type PatternRule = Extract<RuntimeDictionaryRule, { declared: unknown }>;

type DictionaryRule =
  | RuntimeDictionaryRule
  | { implicit: true }
  | (Omit<PatternRule, "declared"> & {
      declared: FiniteFields | Record<string, boolean>;
    });

function propertyNames(name: string) {
  const number = Number(name);

  return Number.isFinite(number) && String(number) === name
    ? [JSON.stringify(name), name]
    : [JSON.stringify(name)];
}

type GuardValue =
  | FiniteFields
  | string
  | boolean
  | number
  | Exclude<DictionaryRule, string>
  | IntegerFields<GuardValue>
  | KeyPattern
  | null
  | bigint
  | EnumReference
  | GuardValue[]
  | { [key: string]: GuardValue | undefined };

function guardType(value: GuardValue): string {
  if (value instanceof EnumReference) {
    return `{ literal: Contracts.${value.literal} }`;
  }

  if (Array.isArray(value)) {
    return `[${value.map(guardType).join(",")}]`;
  }

  if (isBigInt(value)) {
    return `${value}n`;
  }

  if (
    value === null ||
    isString(value) ||
    isNumber(value) ||
    isBoolean(value)
  ) {
    return JSON.stringify(value);
  }

  if (finiteFields in value) {
    const names = Object.keys(value[finiteFields])
      .flatMap(propertyNames)
      .join(" | ");

    const extras = `Exclude<Keys & keyof Submitted, ${names} | symbol>`;

    return `{} extends Pick<Submitted, ${extras}> ? ${guardType(value[finiteFields])} : {}`;
  }

  const entries = Object.entries<GuardValue | undefined>({ ...value });

  const fields = entries.flatMap(([key, item]) =>
    item === undefined ? [] : [`${JSON.stringify(key)}:${guardType(item)}`]
  );

  return `{${fields.join(",")}}`;
}

function patternValue(
  expr: TypeExpr,
  schemas: EmittedSchemas,
  checkOnly = false
): PatternValue | undefined {
  const scalars = schemas.inputPattern(expr);

  if (!scalars) {
    return undefined;
  }

  const values: PatternValue = [];

  for (const value of scalars.values) {
    if (isString(value)) {
      if (value === "int64") {
        return undefined;
      }

      values.push(value);
    } else if ("literal" in value && value.literal === null) {
      values.push("null");
    } else if (scalars.exclusive) {
      return undefined;
    } else if ("identifier" in value) {
      // Siblings may share a native enum member absent from this pattern.
      if (checkOnly && value.native) {
        return undefined;
      }

      values.push(new EnumReference(value.identifier));
    } else if (value.int64 === undefined) {
      values.push({ literal: value.literal });
    } else {
      return undefined;
    }
  }

  // Only disjoint scalar alternatives make oneOf equivalent to a union.
  if (scalars.exclusive) {
    const kinds = new Set(values.map((v) => (v === "integer" ? "number" : v)));

    if (kinds.size !== values.length || kinds.has("unknown")) {
      return undefined;
    }
  }

  return values;
}

function exclusivePresence(choice: TypeExpr) {
  if (isString(choice) || choice.kind !== "oneOf" || !choice.domains) {
    return false;
  }

  return choice.members.every((member) => {
    const arm = untypedObject(member) ?? member;

    return (
      !isString(arm) &&
      arm.kind === "object" &&
      arm.fields.length > 0 &&
      arm.fields.every(
        ({ name, required, type }) =>
          required && type === "unknown" && !(name in Object.prototype)
      )
    );
  });
}

function digitIntersection(root: TypeExpr, presence: boolean) {
  if (isString(root) || root.kind !== "intersection") {
    return false;
  }

  const pattern = root.members.find(
    (part): part is InputDictionary =>
      !isString(part) && part.kind === "object" && part.patterns !== undefined
  );

  // An unconditional object excludes arrays even when a sibling accepts them.
  if (!pattern || !presence) {
    return pattern !== undefined;
  }

  return (
    pattern.fields.every(
      ({ required, name }) => !required && !(name in Object.prototype)
    ) &&
    root.members.every((part) => part === pattern || exclusivePresence(part))
  );
}

function digitPrefixes(
  entry: InputDictionary,
  schemas: EmittedSchemas,
  media: Media,
  requiredBody: TypeExpr | undefined
): InputDictionary {
  const [pattern, other] = entry.patterns ?? [];

  if (
    !pattern ||
    other ||
    entry.additional !== "never" ||
    entry.sharedNumbers
  ) {
    return entry;
  }

  const { source, type } = pattern;

  if (!isString(type) || !isString(source) || !source.endsWith("[0-9]")) {
    return entry;
  }

  const presence = schemas.requiredJson.has(media);

  if (
    (presence || schemas.jsonArrays.has(media)) &&
    (requiredBody === undefined ||
      !digitIntersection(
        resolveReference(requiredBody, schemas.inputType),
        presence
      ))
  ) {
    return entry;
  }

  const prefix = source.slice(0, -5);
  const key = patternKey(prefix);

  if (!key || !key.prefix || key.suffix) {
    return entry;
  }

  return {
    ...entry,
    checkOnly: true,
    patterns: Array.from("0123456789", (digit) => ({
      type,
      source: prefix + digit,
    })),
  };
}

function requestPattern(source: string) {
  if (!source.endsWith(".+$") && !source.endsWith(".*$")) {
    return patternKey(source);
  }

  const key = patternKey(source.slice(0, -3));

  return key?.prefix === true && !key.suffix
    ? { ...key, tail: source.endsWith(".+$") ? "+" : "*" }
    : undefined;
}

function dictionaryScalar(type: TypeExpr): PatternValue | undefined {
  if (!isString(type)) {
    return undefined;
  }

  return type === "Blob" || type === "unknown" || type === "never"
    ? undefined
    : [type];
}

function isolatedPattern(entry: InputDictionary) {
  const pattern = entry.patterns?.[0];

  if (!pattern || entry.patterns?.length !== 1 || entry.sharedNumbers) {
    return false;
  }

  if (!entry.fields.length && !entry.projection) {
    return true;
  }

  const projected = objectProjection(entry);

  if (
    projected.fields.length !== 1 ||
    projected.sharedNumbers ||
    projected.additional !== entry.additional
  ) {
    return false;
  }

  const [field] = projected.fields;

  if (!field || field.required || field.type !== pattern.type) {
    return false;
  }

  const key = isString(pattern.source) ? patternKey(pattern.source) : undefined;

  return key?.prefix === false && !key.suffix && key.name === field.name;
}

const literalGroup = /^(?<start>\^)?\(\?:(?<arms>[^()\\^$]+)\)(?<end>\$)?$/u;

function literalAlternatives(
  entry: InputDictionary,
  source: string,
  type: TypeExpr
): Omit<KeyPattern, "value">[] | undefined {
  // Open indexes may accept omitted fields or a callable toJSON.
  if (
    !isolatedPattern(entry) ||
    !dictionaryScalar(type) ||
    !dictionaryScalar(entry.additional ?? "unknown")
  ) {
    return undefined;
  }

  const group = literalGroup.exec(source)?.groups;
  const arms = group?.["arms"];

  if (arms?.includes("|") !== true) {
    return undefined;
  }

  const names = new Set(arms.split("|"));

  if (names.size ** 2 > typeProductLimit) {
    return undefined;
  }

  const keys = [...names].map((name) =>
    patternKey((group?.["start"] ?? "") + name + (group?.["end"] ?? ""))
  );

  return keys.every((key) => key !== undefined) ? keys : undefined;
}

function patternRule(
  entry: InputDictionary,
  schemas: EmittedSchemas,
  evaluated?: string[],
  project = patternValue
): PatternRule | undefined {
  const additional = project(entry.additional ?? "unknown", schemas);

  if (!entry.patterns || !additional) {
    return undefined;
  }

  const patterns = [];
  let { checkOnly } = entry;

  for (const { source, type } of entry.patterns) {
    const value = project(type, schemas, entry.checkOnly);

    if (!isString(source) || !value) {
      return undefined;
    }

    const key = requestPattern(source);

    if (key) {
      patterns.push({ ...key, value });

      continue;
    }

    const alternatives = literalAlternatives(entry, source, type);

    if (!alternatives) {
      return undefined;
    }

    checkOnly = true;

    for (const alternative of alternatives) {
      patterns.push({ ...alternative, value });
    }
  }

  const declared = new Map(
    entry.fields.map(({ name, type }) => [
      name,
      integerValues(typeProjection(resolveReference(type, schemas.inputType))),
    ])
  );

  return {
    patterns,
    ...(checkOnly && { checkOnly: true }),
    ...(entry.finite && { finite: true }),
    ...(entry.integerPrefix !== undefined && {
      integerPrefix: entry.integerPrefix,
    }),
    integerItems: entry.integerItems ?? false,
    declared: Object.fromEntries(
      evaluated
        ? evaluated.map((name) => [name, declared.get(name) ?? false])
        : declared
    ),
    additional: evaluated ? ["never"] : additional,
  };
}

type FieldPattern = Extract<
  RuntimeDictionaryRule,
  { fieldPatterns: unknown }
>["fieldPatterns"][string];

function childPattern(
  child: InputDictionary,
  schemas: EmittedSchemas
): FieldPattern | undefined {
  if (child.patterns) {
    if (!isolatedPattern(child)) {
      return undefined;
    }

    const rule = patternRule(child, schemas, undefined, dictionaryScalar);

    if (rule) {
      return rule;
    }
  } else if (child.projection) {
    return undefined;
  }

  const projected = objectProjection(child);

  if (
    !projected.fields.length ||
    projected.sharedNumbers ||
    projected.sharedFields
  ) {
    return undefined;
  }

  const scalar = (type: TypeExpr) =>
    dictionaryScalar(resolveReference(type, schemas.inputType))?.[0];

  const fallback = scalar(projected.additional ?? "unknown");

  if (fallback === undefined) {
    return undefined;
  }

  const integer = fallback === "integer";
  const except = [];

  for (const { name, type } of projected.fields) {
    if (type === "never") {
      continue;
    }

    const value = scalar(type);

    if (value === undefined) {
      return undefined;
    }

    if ((value === "integer") !== integer) {
      except.push(name);
    }
  }

  if (integer) {
    return { integerValuesExcept: except };
  }

  return except.length ? { integerValuesAt: except } : undefined;
}

function fieldPatterns(
  expr: TypeExpr,
  schemas: EmittedSchemas
): Record<string, FieldPattern> | undefined {
  const entry = resolveReference(expr, schemas.inputType);

  if (isString(entry) || entry.kind !== "object" || entry.projection) {
    return undefined;
  }

  const fields = new Map<string, FieldPattern>();

  for (const { name, type } of entry.fields) {
    const child = resolveReference(type, schemas.inputType);

    if (isString(child) || child.kind !== "object") {
      continue;
    }

    const rule = childPattern(child, schemas);

    if (rule) {
      fields.set(name, rule);
    }
  }

  return fields.size ? Object.fromEntries(fields) : undefined;
}

function dictionaryRule(
  entry: InputDictionary,
  schemas: EmittedSchemas,
  expr: TypeExpr,
  direct: Operation["body"],
  evaluated?: string[]
): DictionaryRule | undefined {
  if (entry.choice) {
    return entry.choice;
  }

  if (entry.patterns) {
    return patternRule(
      entry,
      schemas,
      evaluated,
      entry.patterns.length ? patternValue : dictionaryScalar
    );
  }

  const fields =
    direct && !evaluated ? fieldPatterns(expr, schemas) : undefined;

  if (!integerValues(entry.additional ?? entry.index ?? "unknown")) {
    const { integerItems = false } = entry;

    if (integerItems !== false) {
      return { integerItems };
    }

    return fields ? { fieldPatterns: fields } : "dictionary";
  }

  return {
    ...(fields && { fieldPatterns: fields }),
    ...(entry.integerItems !== undefined && {
      integerItems: entry.integerItems,
    }),
    integerValuesExcept: entry.fields.flatMap(({ name, type }) =>
      integerValues(type) ? [] : [name]
    ),
  };
}

function annotationRule(
  { possible, patterns, declared }: RemainingKeys,
  additional: PatternValue,
  closed = false
) {
  return {
    patterns: patterns.map((key) => ({ ...key, value: ["unknown"] })),
    declared:
      closed && declared
        ? { [finiteFields]: declared }
        : (declared ??
          Object.fromEntries(possible.map((name) => [name, false]))),
    additional,
    integerItems: false,
  } satisfies DictionaryRule;
}

function remainingConstraint(root: TypeExpr) {
  if (isString(root) || root.kind !== "checked") {
    return null;
  }

  const { constraint, type } = root;

  if (
    constraint.kind === "unevaluatedItems" &&
    !isString(type) &&
    type.kind === "checked"
  ) {
    const nested = type.constraint;

    if (nested.kind === "unevaluatedProperties" && nested.schema !== "never") {
      return nested;
    }
  }

  return constraint;
}

function remainingRule(
  expr: TypeExpr,
  schemas: EmittedSchemas,
  direct: boolean,
  dictionary?: InputDictionary,
  evaluated?: string[]
): DictionaryRule | undefined {
  if (evaluated || (dictionary && (dictionary.choice || dictionary.patterns))) {
    return undefined;
  }

  const root = resolveReference(expr, (id) =>
    schemas.inputType(id, "constraints")
  );

  const constraint = remainingConstraint(root);

  if (constraint?.kind !== "unevaluatedProperties" || !constraint.keys) {
    return undefined;
  }

  // Named models can already accept interfaces without a string index.
  // Infer the submitted keys separately to retain generic forwarding.
  const { keys } = constraint;

  const structural = keys.objectOnly && keys.additional === undefined;

  const checkOnly =
    direct && structural && keys.possible.length > 0 && !keys.patterns.length;

  const value = patternValue(
    keys.additional ?? constraint.schema,
    schemas,
    checkOnly
  );

  if (!value || value.includes("unknown")) {
    return undefined;
  }

  return {
    ...annotationRule(keys, value, direct && constraint.schema === "never"),
    ...(checkOnly && { checkOnly }),
    integerItems: dictionary?.integerItems ?? false,
  };
}

function supportsShallowImplicitJson(expr: TypeExpr, schemas: EmittedSchemas) {
  const input = (id: string) => schemas.inputType(id, "constraints");
  const root = resolveReference(expr, input);

  if (!openRow(root)) {
    return false;
  }

  return root.fields.every(({ type }) => {
    const child = resolveReference(type, input);

    return (
      isString(child) ||
      (openRow(child) &&
        child.fields.every(
          ({ type: value }) =>
            isString(value) && value !== "integer" && value !== "int64"
        ))
    );
  });
}

function dictionaryInput(
  schemas: EmittedSchemas,
  inferred: string[],
  dictionaries: Map<string, DictionaryRule>,
  use: TypeUse,
  media: Media,
  direct: Operation["body"],
  evaluated?: string[]
) {
  const model = schemas.inline(use);

  const dictionary = inputDictionary(
    use.expr,
    schemas.inputType,
    evaluated !== undefined && mediaSpecificity(media.type) === 2
  );

  const remaining = remainingRule(
    use.expr,
    schemas,
    direct !== undefined,
    dictionary,
    evaluated
  );

  if (remaining !== undefined) {
    dictionaries.set(media.type, remaining);

    return model;
  }

  if (!dictionary || dictionary.index === "never") {
    return model;
  }

  if (!dictionary.choice && dictionary.index === undefined) {
    if (
      schemas.nestedJson.has(media) &&
      supportsShallowImplicitJson(use.expr, schemas)
    ) {
      dictionaries.set(media.type, { implicit: true });
    }

    return model;
  }

  const entry =
    direct && !evaluated
      ? digitPrefixes(
          dictionary,
          schemas,
          media,
          direct.required ? use.expr : undefined
        )
      : dictionary;

  const rule = dictionaryRule(entry, schemas, use.expr, direct, evaluated);

  if (rule === undefined || (entry.checkOnly && !direct)) {
    return model;
  }

  dictionaries.set(media.type, rule);

  if (
    entry.patterns ||
    !entry.fields.length ||
    entry.additional === undefined ||
    entry.additional === entry.index
  ) {
    return model;
  }

  const { dictionaryKeys } = schemas;

  if (!inferred.includes(dictionaryKeys)) {
    inferred.push(dictionaryKeys);
  }

  const names = f.createUnionTypeNode(
    entry.fields.map((field) => literal(field.name))
  );

  const extra = f.createTypeReferenceNode("DictionaryFields", [
    f.createTypeReferenceNode(dictionaryKeys),
    names,
    schemas.inline({ ...use, expr: entry.additional }),
  ]);

  return f.createIntersectionTypeNode([model, extra]);
}

function arrayRules(
  media: readonly InputMedia[],
  checks: Map<string, IntegerItems>,
  ranged: boolean
): string | undefined {
  if (!checks.size) {
    return undefined;
  }

  if (!ranged && media.length === 1) {
    return JSON.stringify(checks.values().next().value);
  }

  const { choices, implicit } = orderedMedia(media);

  return JSON.stringify([
    choices.map(({ type }) => [type, checks.get(type) ?? false]),
    implicit,
  ]);
}

interface NestedJson {
  type: string;
  integerChildren: [string, string][];
}

function childIntegers(
  expr: TypeExpr | undefined,
  { inputType }: EmittedSchemas
) {
  const root = resolveReference(expr ?? "unknown", inputType);

  if (!openRow(root)) {
    return [];
  }

  return root.fields.flatMap(({ name, type }) => {
    const child = resolveReference(type, inputType);

    return openRow(child)
      ? Array.from(
          inputIntegers(child, inputType).names,
          (field): [string, string] => [name, field]
        )
      : [];
  });
}

function requestModes(
  closed: Map<string, ClosedBound>,
  nested: NestedJson[],
  dictionaries: Map<string, DictionaryRule>,
  integers: Map<string, InputIntegers>,
  ranged: boolean,
  checkPresence: boolean,
  validated: boolean
) {
  const exact = dictionaries
    .values()
    .some((rule) => rule !== "dictionary" && !("implicit" in rule));

  const inferKeys = closed.size > 0 || exact;

  const literals = exact || integers.size > 0;

  const preserveLiterals =
    literals || nested.length > 0 || (ranged && checkPresence);

  type Mode =
    | ClosedBound
    | DictionaryRule
    | { nested: ClosedBound | "json" }
    | IntegerFields<Mode | "json">;

  const modes = new Map<string, Mode>([...closed, ...dictionaries]);

  for (const { type, integerChildren } of nested) {
    const dictionary = dictionaries.get(type);

    modes.set(type, {
      nested: closed.get(type) ?? "json",
      ...(integerChildren.length && { integerChildren }),
      ...(integerChildren.length && validated && { validated }),
      ...(dictionary === "dictionary" ? { dictionary: true } : dictionary),
    });
  }

  for (const [type, { names, patterns }] of integers) {
    const mode = modes.get(type) ?? "json";

    if (!isString(mode) && "integerValuesExcept" in mode && !patterns.length) {
      modes.set(type, {
        ...mode,
        integerValuesExcept: mode.integerValuesExcept.filter(
          (name) => !names.has(name)
        ),
      });
    } else {
      modes.set(type, {
        mode,
        integerFields: [...names],
        ...(patterns.length && { integerPatterns: patterns }),
      });
    }
  }

  const captureRequest = (checkPresence || modes.size > 0) && !inferKeys;

  return { modes, inferKeys, preserveLiterals, captureRequest };
}

function requestGuard(
  media: readonly RequestMedia<RuntimeRef>[],
  ranged: boolean,
  fields: FormArguments,
  closed: Map<string, ClosedBound>,
  nested: NestedJson[],
  checkPresence: boolean,
  dictionaries: Map<string, DictionaryRule>,
  integers: Map<string, InputIntegers>
): RequestGuard {
  const [single] = media;

  const { modes, inferKeys, preserveLiterals, captureRequest } = requestModes(
    closed,
    nested,
    dictionaries,
    integers,
    ranged,
    checkPresence,
    single?.validator !== undefined
  );

  if (!ranged && media.length === 1 && single) {
    const args: string[] = [];
    const keys = modes.get(single.type);

    if (bodyEncoding(single.type) === "form") {
      args.push(
        JSON.stringify(requestRule(single) === "open" ? "form" : "fields")
      );
    } else if (keys !== undefined) {
      args.push(guardType(keys));
    }

    const name = captureRequest ? "CheckedJsonRequest" : "CheckedRequest";

    return { name, args, inferKeys, preserveLiterals };
  }

  if (!ranged) {
    const forms = media.flatMap((choice) =>
      bodyEncoding(choice.type) === "form" && requestRule(choice) === "open"
        ? JSON.stringify(choice.type)
        : []
    );

    const args = forms.length ? [forms.join(" | ")] : [];

    if (modes.size) {
      args[0] ??= "never";
      args.push(guardType(Object.fromEntries(modes)));
    }

    return {
      name: "CheckedMediaRequest",
      args,
      fields,
      inferKeys,
      preserveLiterals,
    };
  }

  const { choices, implicit } = orderedMedia(media);

  const rules = choices.map((choice) => {
    const rule = requestRule(choice);
    const keys = modes.get(choice.type);

    return [choice.type, keys === undefined ? rule : [rule, keys]];
  });

  const args = [guardType(rules)];

  if (implicit.length || inferKeys) {
    args.push(JSON.stringify(implicit));
  }

  for (const field of fields.values()) {
    field.matches = formMatches(choices, field.type);
  }

  return {
    name: "CheckedRangeRequest",
    inferInteger: inferKeys && integers.size > 0,
    args,
    fields,
    inferKeys,
    preserveLiterals,
  };
}

export function compileOperation(
  compiler: SchemaCollector,
  op: Operation,
  method: string,
  hint: string
) {
  const choices = op.body?.content ?? [];

  const ranged = choices.some(({ type }) => mediaSpecificity(type) < 2);

  const closed = new Map<string, ClosedBound>();
  const patternFields = new Map<string, string[]>();
  const patternBounds = new Map<string, DictionaryRule>();
  let checked = false;

  if (compiler.client) {
    for (const choice of choices) {
      const mode = compiler.inferBody(choice);
      checked ||= mode !== null;

      if (mode === null || mode === "open") {
        continue;
      }

      if (!isString(mode) && "possible" in mode) {
        if (mode.patterns.length || !mode.possible.length) {
          // A branch pattern restricts names without requiring its value
          // schema on every outcome. An empty rule admits empty interfaces.
          patternBounds.set(choice.type, annotationRule(mode, ["never"]));
        } else {
          closed.set(choice.type, mode.possible);
        }
      } else if (!isString(mode) && "patternFields" in mode) {
        patternFields.set(choice.type, mode.patternFields);
      } else {
        closed.set(choice.type, mode);
      }
    }
  }

  const inferred: string[] = [];
  const fields: FormArguments = new Map();
  const input = requestType(compiler, op, hint, ranged, inferred, fields);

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

      const descriptor = operationDescriptor(op, method, schemas);
      const inputs = new Map<NodeRef, TypeExpr>();

      const dictionaries = new Map(patternBounds);
      const integers = new Map<string, InputIntegers>();
      const arrayItems = new Map<string, IntegerItems>();

      let choiceGuard: RequestGuard | undefined;
      let overlap: StringOverlap | undefined;

      const model = input(
        (use, media) => {
          inputs.set(use.node, use.expr);

          if (!compiler.client || !media) {
            return inline(use);
          }

          if (
            mediaSpecificity(media.type) === 2 &&
            bodyEncoding(media.type) !== "json"
          ) {
            return inline(use);
          }

          if (schemas.jsonArrays.has(media)) {
            const rule = inputIntegerItems(use.expr, schemas.inputType);

            if (rule !== undefined && rule !== false) {
              arrayItems.set(media.type, rule);
            }
          }

          const numeric = inputIntegers(use.expr, schemas.inputType);

          if (numeric.names.size || numeric.patterns.length) {
            integers.set(media.type, numeric);
          }

          const direct =
            !ranged && choices.length === 1 && !schemas.nestedJson.has(media);

          const bound = closed.get(media.type);

          if (bound === undefined) {
            return dictionaryInput(
              schemas,
              inferred,
              dictionaries,
              use,
              media,
              direct ? op.body : undefined,
              patternFields.get(media.type)
            );
          }

          if (direct && op.body?.required === true) {
            overlap = schemas.inputStringOverlap(use.expr, bound);
          }

          if (direct && isScalarChoice(use.expr, schemas.inputType)) {
            choiceGuard = {
              name: "CheckedChoiceRequest",
              args: [JSON.stringify([...numeric.names])],
              inferKeys: true,
              preserveLiterals: true,
            };
          }

          return inline(use);
        },
        compiler.client ? descriptor.body?.media : undefined
      );

      const nested = choices
        .filter((choice) => schemas.nestedJson.has(choice))
        .map(({ type, schema }) => ({
          type,
          integerChildren:
            !ranged && choices.length === 1 && schema
              ? childIntegers(inputs.get(schema), schemas)
              : [],
        }));

      const checkPresence =
        nested.length > 0 ||
        choices.some((choice) => schemas.requiredJson.has(choice));

      const guardedBody =
        checked || checkPresence ? descriptor.body : undefined;

      return {
        method,
        ranged,
        overlap,
        jsonArray: choices.some((choice) => schemas.jsonArrays.has(choice)),
        integerItems: arrayRules(choices, arrayItems, ranged),
        members: compiler.client
          ? memberFields(op, schemas, inputs, ranged)
          : [],
        jsonFields: compiler.client ? jsonFields(op, schemas, inputs) : [],
        guard:
          choiceGuard ??
          (guardedBody
            ? requestGuard(
                guardedBody.media,
                ranged,
                fields,
                closed,
                nested,
                checkPresence,
                dictionaries,
                integers
              )
            : undefined),
        inferred,
        input: inputName,
        result: resultName,
        comment: `/** ${commentText(docs)} */\n`,
        required:
          op.parameters.some((p) => p.required) || op.body?.required === true,
        declarations: [
          describe(alias(inputName, model, ranged, inferred), docs),
          alias(resultName, f.createUnionTypeNode(cases)),
        ],
        descriptor,
      };
    },
  };
}
