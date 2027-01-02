import type * as z from "zod/mini";

export type RuntimeValidator = z.ZodMiniType;

export type SecurityRequirement = Readonly<Record<string, readonly string[]>>;

export type OAuthFlow = Readonly<{
  scopes: Readonly<Record<string, string>>;
  refreshUrl?: string;
}>;

type TokenFlow = OAuthFlow & Readonly<{ tokenUrl: string }>;

type OAuthFlows = Readonly<{
  implicit?: OAuthFlow & Readonly<{ authorizationUrl: string }>;
  password?: TokenFlow;
  clientCredentials?: TokenFlow;
  authorizationCode?: TokenFlow & Readonly<{ authorizationUrl: string }>;
  deviceAuthorization?: TokenFlow &
    Readonly<{ deviceAuthorizationUrl: string }>;
}>;

/** @public */
export type SecurityScheme = Readonly<
  { deprecated: boolean; description?: string } & (
    | { type: "apiKey"; name: string; in: "header" | "query" | "cookie" }
    | { type: "http"; scheme: string; bearerFormat?: string }
    | { type: "mutualTLS" }
    | { type: "oauth2"; flows: OAuthFlows; oauth2MetadataUrl?: string }
    | { type: "openIdConnect"; openIdConnectUrl: string }
  )
>;

export type ParameterStyle = Readonly<{
  style?: string;
  explode?: boolean;
  itemStyles?: readonly string[];
  allowReserved?: boolean;
}>;

// Reject fields from other variants even when a descriptor is assembled
// with spreads, where excess property checks alone would miss them.
type VariantKeys<T> = T extends unknown ? keyof T : never;

// Without strictNullChecks an optional never can prevent contextual typing
// of the other variants' nested part descriptors.
type Absent = undefined extends null ? undefined : never;

export type ExclusiveFields<
  T,
  Keys extends PropertyKey = VariantKeys<T>,
> = T extends unknown
  ? Readonly<T> & { readonly [K in Exclude<Keys, keyof T>]?: Absent }
  : never;

type NamedLocation =
  | { in: "path"; required: true }
  | { in: "header" | "query"; required: boolean }
  | { in: "cookie"; required: boolean; cookieStyle?: "form" | "cookie" };

export type ParameterDescriptor = { name: string } & ExclusiveFields<
  | (NamedLocation & (ParameterStyle | { encoding: "json" | "text" }))
  | {
      in: "querystring";
      required: boolean;
      content: "json" | "text" | { urlEncoded: FormEncodings };
    }
>;

export type FormCodec = ParameterStyle | "json" | "text";

export type FormEncodings = Readonly<
  Record<string, FormCodec | { item: FormCodec }>
>;

type PartContent =
  | {
      kind:
        | "string"
        | "number"
        | "boolean"
        | "json"
        | "binary"
        | "binaryOrText"
        | "choice";
      nested?: never;
    }
  | { kind: "multipart"; nested: MultipartDescriptor | MultipartSequence };

export type Part = Readonly<
  PartContent & {
    headers?: readonly (
      | { name: string; value: string }
      | { name: string; required: boolean; index: number }
    )[];
    name?: string;
    deferred?: boolean;
    unsupported?: boolean;
    unrestricted?: boolean;
    repeated?: boolean | "optional";
    itemStyle?: ParameterStyle;
    prefixKinds?: readonly ("json" | "string")[];
    contentTypes?: readonly string[];
    style?: string;
    explode?: boolean;
    itemStyles?: readonly string[];
  }
>;

export type PartSelector = ExclusiveFields<
  | { property: string }
  | { pattern: string }
  | { except: readonly string[]; names?: readonly string[] }
>;

export type PatternSource =
  | string
  | { formats?: readonly PartSelector[]; integers: readonly PartSelector[] };

export type MultipartFields = Readonly<{
  prefix?: never;
  tail?: never;
  fields: Readonly<Record<string, Part>>;
  overrides?: Readonly<Record<string, readonly Part[]>>;
  additional?: Part;
  rules?: readonly (PartSelector & Part)[];
}>;

export type MultipartDescriptor = MultipartFields &
  Readonly<{
    branches?: readonly (MultipartFields & { id: string })[];
    byItem?: boolean;
    scope?: number;
    repeatUnknown?: boolean;
    tagged?: {
      name: string;
      alternatives: readonly {
        values: readonly string[];
        form: MultipartFields;
      }[];
    };
  }>;

export type MultipartSequence = Readonly<{
  fields?: never;
  prefix: readonly Part[];
  tail?: Part;
}>;

export interface ParsedPart {
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly arrayBuffer: ArrayBuffer;
}

export type MultipartParser = (
  stream: ReadableStream<Uint8Array>,
  options: {
    boundary: string;
    maxParts?: number;
    maxFileSize?: number;
    maxTotalSize?: number;
  }
) => AsyncIterable<ParsedPart>;

export type MultipartReader<
  Parser = MultipartParser,
  Validator = RuntimeValidator,
> = Readonly<{
  parse: Parser;
  headerValidators?: readonly { validator?: Validator }[];
}>;

export type SequenceFormat = "sse" | "jsonl" | "ndjson" | "json-seq";

type MultipartValidation<Validator> = Readonly<{
  formValidators?: readonly { validator?: Validator }[];
}>;

export type RequestMedia<Validator> = {
  type: string;
  validator?: Validator;
  complete?: never;
  events?: never;
  binary?: never;
} & ExclusiveFields<
  | { urlEncoded?: FormEncodings }
  | { rawRange: true }
  | { binaryValidator: Validator }
  | { yaml: true }
  | { sequence: SequenceFormat; itemValidator?: Validator }
  | (MultipartValidation<Validator> & {
      form: MultipartDescriptor & { parse?: never };
    })
  | (MultipartValidation<Validator> & {
      ordered: MultipartSequence & { parse?: never };
      itemValidator?: Validator;
    })
>;

export type TextDecoding = Readonly<{
  textScalars: readonly ("number" | "boolean")[];
  textLiterals?: readonly string[];
}>;

export type ResponseContent<Validator, Parser, Test> = Partial<TextDecoding> & {
  type: string;
  textMatcher?: Test;
  formValidators?: never;
  rawRange?: never;
} & ExclusiveFields<
    | ({ validator?: Validator } & (
        | { binary?: true; binaryValidator?: Validator }
        | { yaml: true }
        | { events: "text" | "json" }
        | { urlEncoded: MultipartDescriptor }
        | { form: MultipartDescriptor & MultipartReader<Parser, Validator> }
      ))
    | ({ itemValidator?: Validator } & (
        | { complete: true; validator?: Validator }
        | { complete?: never }
      ) &
        (
          | { sequence: SequenceFormat }
          | { ordered: MultipartSequence & MultipartReader<Parser, Validator> }
        ))
  >;

export interface OperationDescriptor<
  Validator = RuntimeValidator,
  Parser = MultipartParser,
  TextMatcher = (text: string) => boolean,
> {
  method: string;
  path: string;
  operationId: string;
  server?: string;
  parameters: readonly (ParameterDescriptor & { validator?: Validator })[];
  security: readonly SecurityRequirement[];
  securitySchemes?: Readonly<Record<string, SecurityScheme>>;
  body?: {
    required: boolean;
    media: readonly RequestMedia<Validator>[];
  };
  responses: readonly {
    status: string;
    media: readonly ResponseContent<Validator, Parser, TextMatcher>[];
  }[];
}

/** @public */
export interface SecurityContext {
  operationId: string;
  method: string;
  url: URL;
  security: readonly SecurityRequirement[];
  securitySchemes?: Readonly<Record<string, SecurityScheme>>;
}

/** @public */
export type Credentials = Readonly<
  Record<
    string,
    {
      headers?: Readonly<Record<string, string>>;
      query?: Readonly<Record<string, string>>;
      cookies?: Readonly<Record<string, string>>;
    }
  >
>;

/** @public */
export interface ClientOptions {
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  authorize?: (context: SecurityContext) => Credentials | Promise<Credentials>;
  applyCookies?: (
    url: URL,
    cookies: Readonly<Record<string, string | readonly string[]>>,
    headers: Headers,
    cookieHeader?: string
  ) => void | Promise<void>;
}

/** @public */
export interface CallOptions {
  signal?: AbortSignal;
}

/** A parsed OpenAPI 3.2 event. Only a schema can project retry to bigint. */
export type ParsedEvent<Fields = unknown> = Fields & {
  data: string;
  event?: string;
  id?: string;
  retry?:
    | number
    | (Fields extends { retry?: infer Delay } ? Extract<Delay, bigint> : never);
};

/** @public */
export type SequenceItems<
  Whole,
  Item,
  Kind extends "sse" | "data" = "data",
> = Whole extends readonly unknown[]
  ? {
      [Index in keyof Whole]: Kind extends "sse"
        ? ParsedEvent<Whole[Index] & Item>
        : Whole[Index] & Item;
    }
  : Whole & (Kind extends "sse" ? ParsedEvent<Item> : Item)[];

/** @public */
export interface ServerEvent<T> {
  event: string;
  id: string;
  data: T;
}

/** @public */
export interface Decoded<M extends string, T> {
  kind: "decoded";
  contentType: M;
  data: T;
}

/** @public */
export interface HttpCase<K extends string | null, S extends number, B> {
  match: K;
  status: S;
  ok: boolean;
  headers: Headers;
  body:
    | B
    | { kind: "untyped"; data: unknown }
    | { kind: "invalid"; cause: unknown };
}

export interface RequestInput {
  path?: object;
  query?: unknown;
  headers?: object;
  cookies?: object;
  body?: unknown;
  contentType?: string;
}

export type WireField = [name: string, value: unknown];

export type ResponseMedia =
  OperationDescriptor["responses"][number]["media"][number];

export type WholeQuery = Extract<
  OperationDescriptor["parameters"][number],
  { in: "querystring" }
>;

export interface Payload {
  type: string | null;
  body: BodyInit;
  parameters?: string;
}

export type DecodedBody = Decoded<string, unknown>;

export type WireResult = HttpCase<
  string | null,
  number,
  DecodedBody | { kind: "empty" }
>;
