import { isJsonMediaType, mediaType, multipart } from "./media.ts";
import type { ParameterDescriptor } from "./types.ts";

export function forbidsRequestBody(method: string) {
  return method === "GET" || method === "HEAD";
}

// Sequences, ordered multipart and binary responses select their codecs
// separately. These are the ordinary body encodings after media matching.
export function bodyEncoding(type: string) {
  const mime = mediaType(type);

  if (mime === multipart) {
    return "multipart";
  }

  if (mime === "application/x-www-form-urlencoded") {
    return "form";
  }

  return isJsonMediaType(mime) ? "json" : "text";
}

export function styleEncoding(
  style: string | undefined,
  itemStyles?: readonly string[]
) {
  // Swagger collections declare a separator for each nested Items Object.
  // OpenAPI's spaceDelimited and pipeDelimited styles require flat members.
  if (itemStyles?.[0] !== undefined) {
    return "style";
  }

  if (style === "deepObject") {
    return "deepObject";
  }

  return style === "spaceDelimited" || style === "pipeDelimited"
    ? "flat"
    : "style";
}

export function parameterEncoding(parameter: ParameterDescriptor) {
  if (parameter.in === "querystring") {
    return parameter.content === "json" || parameter.content === "text"
      ? parameter.content
      : "form";
  }

  return (
    parameter.encoding ?? styleEncoding(parameter.style, parameter.itemStyles)
  );
}

type TextScalar = string | number | boolean | bigint;

// A branded string may also extend object. Select primitives positively.
// An unconstrained schema permits any value the codec can actually carry.
/** @public */
export type TextValue<T, Extra = never> = unknown extends T
  ? TextScalar | Extra
  : Extract<T, TextScalar | Extra>;

type ParameterStyleKind = ReturnType<typeof styleEncoding>;

// A symbol key cannot overlap a JSON field. Test for disjoint keys before
// a mapped type drops the object intersection on open, all-optional models.
type DisjointFields = Record<typeof Symbol.toStringTag, string>;

// Closed objects with a length or an index field also exclude iterables.
// Only open models accept a variable with no declared fields in common.
type OpenFields<T> = typeof Symbol.iterator extends keyof T
  ? DisjointFields extends T
    ? true
    : false
  : false;

type ObjectBase<T> = OpenFields<T> extends true ? object : unknown;

type ParameterMembers<T, Style extends ParameterStyleKind> = {
  [Key in keyof T]: Style extends "style"
    ? Exclude<T[Key], null>
    : TextValue<T[Key]>;
};

// A plain array needs a head. Keep positional types and existing bounds
// on tuples, including tuples whose first slot was previously optional.
type NonEmptyItems<T extends readonly unknown[]> = T extends readonly []
  ? never
  : T extends readonly [unknown, ...unknown[]]
    ? T
    : "0" extends keyof T
      ? T & { 0: Exclude<T[0], undefined> }
      : [T[number], ...T[number][]];

// Match Object.entries and the omission of undefined fields during expansion.
type DefinedFields<T> = {
  [
    K in keyof T as T[K] extends undefined ? never : K & (string | number)
  ]: Pick<T, K>;
};

// A generic caller can supply a known key even when its value type is still
// generic. Union members can have disjoint keys, so check those separately.
type SuppliedFields<T> =
  | DefinedFields<T>[keyof DefinedFields<T>]
  | Exclude<T, Record<string, undefined>>;

// Distribute over supplied alternatives before taking keyof. Each must
// provide a definite extra field if no named field is present.
type ExtraField<T, Supplied> = Supplied extends unknown
  ? {
      [K in keyof Supplied]-?: K extends keyof T | symbol
        ? never
        : undefined extends Supplied[K]
          ? never
          : Pick<Supplied, K>;
    }[keyof Supplied]
  : never;

type NamedField<T> = {
  [K in keyof T]-?: K extends symbol ? never : Required<Pick<T, K>>;
}[keyof T];

// Object.entries converts numeric keys to strings and omits symbols.
type FieldNames<T> = `${keyof T & (string | number)}`;

// Collect keys from each supplied alternative before checking each schema
// branch. A key allowed in one branch may be forbidden in another.
type ExtraKeys<T, Supplied> = Supplied extends TextScalar | readonly unknown[]
  ? never
  : Supplied extends object
    ? Exclude<FieldNames<Supplied>, FieldNames<T>>
    : never;

type ClosedFields<T, Supplied> = T &
  Partial<Record<ExtraKeys<T, Supplied>, never>> &
  (Partial<T> extends T ? NamedField<T> : unknown);

type NonEmptyFields<
  T,
  Supplied,
  Style extends ParameterStyleKind,
> = string extends keyof T
  ? T & Supplied & SuppliedFields<Supplied>
  : Partial<T> extends T
    ? OpenFields<T> extends true
      ? T &
          ParameterMembers<Supplied, Style> &
          (NamedField<T> | ExtraField<T, Supplied>)
      : ClosedFields<T, Supplied>
    : T;

type RequiredParameter<
  T,
  Supplied,
  Style extends ParameterStyleKind,
  ClosedKeys extends string | false = false,
> = T extends TextScalar
  ? T
  : T extends readonly unknown[]
    ? NonEmptyItems<T>
    : T extends object
      ? false extends ClosedKeys
        ? NonEmptyFields<T, Supplied, Style>
        : ClosedFields<Pick<T, keyof T & (ClosedKeys | symbol)>, Supplied>
      : never;

type StyleValue<T, Style extends ParameterStyleKind> = T extends null
  ? null
  : T extends TextScalar
    ? Style extends "style"
      ? T
      : never
    : T extends readonly unknown[]
      ? Style extends "deepObject"
        ? never
        : ParameterMembers<T, Style>
      : T extends object
        ? ObjectBase<T> & ParameterMembers<T, Style>
        : never;

// Ordinary styles can send a nested member as JSON. A null at the
// expansion boundary has no scalar representation.
type ParameterMember =
  | TextScalar
  | (ParameterMember | null)[]
  | { [name: string]: ParameterMember | null | undefined };

type OpenParameter<Style extends ParameterStyleKind> =
  Style extends "deepObject"
    ? Record<string, TextScalar>
    : Style extends "flat"
      ? Record<string, TextScalar> | TextScalar[]
      : TextScalar | ParameterMember[] | Record<string, ParameterMember>;

// Infer the whole argument before checking it against each alternative.
/** @public */
export type StyledParameter<
  T,
  Mandatory extends boolean,
  Style extends ParameterStyleKind,
  Supplied = unknown,
  ClosedKeys extends string | false = false,
> = unknown extends T
  ? Mandatory extends true
    ? RequiredParameter<OpenParameter<Style>, Supplied, Style>
    : OpenParameter<Style> | null
  : Mandatory extends true
    ? Supplied &
        NoInfer<
          RequiredParameter<StyleValue<T, Style>, Supplied, Style, ClosedKeys>
        >
    : StyleValue<T, Style>;

type ExpandedField<T> = T extends readonly unknown[] ? NonEmptyItems<T> : T;

type NestedParts<
  T extends readonly unknown[],
  Rules extends readonly unknown[],
> = number extends T["length"]
  ? "0" extends keyof Rules
    ? T & {
        [K in keyof Rules]?: MultipartItems<
          K extends keyof T ? T[K] : T[number],
          Rules[K]
        >;
      }
    : { [K in keyof T]: MultipartItems<T[K], Rules[number]> }
  : {
      [K in keyof T]: MultipartItems<
        T[K],
        K extends `${infer Index extends number}` ? Rules[Index] : unknown
      >;
    };

type NestedField<T, Rules> = T extends readonly unknown[]
  ? MultipartItems<T, Extract<Rules, readonly unknown[] | "ordered">>
  : [Exclude<Rules, readonly unknown[]>] extends [never]
    ? Exclude<T, null | undefined>
    : MultipartItems<T, Exclude<Rules, readonly unknown[]>>;

// RFC 2046 §5.1.1 requires a first body part, even for a nested message.
/** @public */
export type MultipartItems<T, Rules = "ordered"> = Rules extends "ordered"
  ? ExpandedField<T>
  : Rules extends readonly unknown[]
    ? T extends readonly unknown[]
      ? NonEmptyItems<NestedParts<T, Rules>>
      : never
    : Rules extends object
      ? {
          [K in keyof T]: K extends keyof Rules
            ? NestedField<T[K], Rules[K]>
            : T[K];
        }
      : T;

type FieldItems<T> = T extends readonly unknown[]
  ? ParameterMembers<T, "style">
  : T;

// A supplied repeated part must produce at least one part. JSON can
// represent a null item, but the field itself still has to be an array.
type NamedPartValue<T, Encoding> = Encoding extends "part"
  ? Exclude<T, null>
  : Encoding extends "parts" | "jsonParts"
    ? ExpandedField<
        Exclude<Encoding extends "jsonParts" ? T : FieldItems<T>, null>
      >
    : T;

// A JSON field can carry [] and null. Per-item JSON still expands [].
type UrlFieldValue<
  T,
  Encoding,
  Mandatory extends boolean,
> = Encoding extends "json"
  ? T
  : Mandatory extends true
    ? ExpandedField<
        Encoding extends "jsonItems" ? T : Exclude<FieldItems<T>, null>
      >
    : Encoding extends "jsonItems"
      ? T
      : FieldItems<T>;

// Encoding by name repeats the outer field. Each item must itself produce
// one named value, so even optional fields cannot contain an empty row.
type StyledItems<
  T extends readonly unknown[],
  Style extends ParameterStyleKind,
> = Style extends "deepObject"
  ? never
  : {
      [K in keyof T]:
        | StyledParameter<T[K], true, "flat">
        | (Style extends "style" ? TextValue<T[K]> : never);
    };

type StyledField<
  T,
  Style extends ParameterStyleKind,
  Mandatory extends boolean,
  Kind,
> = T extends readonly unknown[]
  ? Kind extends "multipart"
    ? NonEmptyItems<StyledItems<T, Style>>
    : Mandatory extends true
      ? NonEmptyItems<StyledItems<T, Style>>
      : StyledItems<T, Style>
  : StyledParameter<
      Kind extends "multipart" ? Exclude<T, null> : T,
      Mandatory,
      Style
    >;

type FormValue<
  T,
  Encoding,
  Mandatory extends boolean,
  Kind,
> = Encoding extends { item: infer Style extends ParameterStyleKind }
  ? StyledField<
      unknown extends T
        ? Exclude<OpenParameter<Style>, readonly unknown[]> | unknown[] | null
        : T,
      Style,
      Mandatory,
      Kind
    >
  : Encoding extends ParameterStyleKind
    ? StyledParameter<
        Kind extends "multipart" ? Exclude<T, null> : T,
        Mandatory,
        Encoding
      >
    : Kind extends "multipart"
      ? NamedPartValue<T, Encoding>
      : UrlFieldValue<T, Encoding, Mandatory>;

/** @public */
export type FormFields<T, Encodings = unknown, Kind = "url"> = ObjectBase<T> & {
  [K in keyof T]: FormValue<
    T[K],
    K extends keyof Encodings ? Encodings[K] : unknown,
    Partial<Pick<T, K>> extends Pick<T, K> ? false : true,
    Kind
  >;
};

/** @public */
export type FormQuery<T> = unknown extends T
  ? Record<string, T>
  : T extends TextScalar | readonly unknown[]
    ? never
    : Extract<T, object>;

// For literal content types, match the first declaration in specificity
// order. The default string parameter keeps an ordinary discriminated union
// for callers storing inputs before the concrete content type is known.
type MediaChoice = [type: string, body: unknown];

type TrimMediaEnd<S extends string> = S extends `${infer T}${" " | "\t"}`
  ? TrimMediaEnd<T>
  : S;

type TrimMedia<S extends string> = S extends `${" " | "\t"}${infer T}`
  ? TrimMedia<T>
  : TrimMediaEnd<S>;

type MediaBase<S extends string> = S extends `${infer Base};${string}`
  ? TrimMediaEnd<Base>
  : S;

type MediaEssence<S extends string> = Lowercase<MediaBase<S>>;

type LiteralCharacter<C extends string> =
  Partial<Record<C, undefined>> extends Record<C, undefined> ? never : C;

type TokenCharacters<
  S extends string,
  Seen = never,
> = S extends `${infer First}${infer Rest}`
  ? TokenCharacters<Rest, Seen | LiteralCharacter<First>>
  : Seen;

type MediaCharacter =
  TokenCharacters<"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!#$%&'+-.^_`|~">;

// RFC 9110 §5.6.2 and §8.3.1. Check the original spelling before case folding.
type MediaToken<S extends string> = S extends ""
  ? false
  : TokenCharacters<S> extends MediaCharacter
    ? true
    : false;

type ConcreteMedia<S extends string> =
  MediaBase<S> extends `${infer Group}/${infer Subtype}`
    ? MediaToken<Group> extends true
      ? MediaToken<Subtype>
      : false
    : false;

type MediaParameters<S extends string> =
  `${S | TrimMedia<S> | ` ${TrimMedia<S>}`}${"" | `;${string}`}`;

type MediaSubtype = `${MediaCharacter}${string}`;

// Before the slash, TypeScript matches one character for the first of the
// adjacent placeholders. A standalone `${string}${string}` collapses to string.
type MediaRange<
  S extends string,
  Subtype extends string = MediaSubtype,
> = S extends `${infer Base};${infer Params}`
  ? `${MediaRange<TrimMedia<Base>, Subtype>};${MediaParameters<Params>}`
  : S extends "*/*"
    ? `${string}${string}/${Subtype}`
    : S extends `${infer Group}/*`
      ? `${Group | Lowercase<Group>}/${Subtype}`
      : S;

// A semicolon inside a quoted value is data. Stop at its closing quote,
// consuming a quoted pair as one character.
type QuotedParameter<
  S extends string,
  Value extends string = "",
> = S extends `"${infer Rest}`
  ? [Value, Rest]
  : S extends `\\${infer Char}${infer Rest}`
    ? QuotedParameter<Rest, `${Value}${Char}`>
    : S extends `${infer Char}${infer Rest}`
      ? QuotedParameter<Rest, `${Value}${Char}`>
      : never;

type ParameterParts<S extends string> = S extends `"${infer Value}`
  ? QuotedParameter<Value>
  : S extends `${infer Value};${infer Rest}`
    ? [TrimMedia<Value>, `;${Rest}`]
    : [TrimMedia<S>, ""];

type MediaAttributes<
  S extends string,
  Seen = unknown,
> = S extends `${string};${infer Key}=${infer Input}`
  ? Lowercase<TrimMedia<Key>> extends infer Name extends string
    ? Name extends keyof Seen
      ? never
      : ParameterParts<Input> extends [
            infer Value extends string,
            infer Tail extends string,
          ]
        ? MediaAttributes<
            Tail,
            Seen &
              Record<Name, Name extends "charset" ? Lowercase<Value> : Value>
          >
        : never
    : never
  : Seen;

type MediaInput<Name, Body> = Name extends string
  ? { contentType: Name; body: Body }
  : never;

type ContentChoice<
  Entry extends MediaChoice,
  Subtype extends string = MediaSubtype,
> = Entry extends [infer Name extends string, infer Body]
  ? MediaInput<MediaRange<Name, Subtype>, Body>
  : never;

type MatchedContent<
  Name extends string,
  Choices extends MediaChoice[],
  Attributes,
> = Choices extends [
  infer First extends MediaChoice,
  ...infer Rest extends MediaChoice[],
]
  ? MediaEssence<Name> extends MediaRange<MediaEssence<First[0]>>
    ? Attributes extends MediaAttributes<First[0]>
      ? MediaInput<Name, First[1]>
      : MatchedContent<Name, Rest, Attributes>
    : MatchedContent<Name, Rest, Attributes>
  : never;

type OrderedChoices<
  Choices extends MediaChoice[],
  Order extends number[],
> = Order extends [] ? Choices : { [K in keyof Order]: Choices[Order[K]] };

type ConcreteContent<
  Name extends string,
  Choices extends MediaChoice[],
  Implicit extends number[],
  Attributes = MediaAttributes<Name>,
> = [Attributes] extends [never]
  ? never
  : ConcreteMedia<Name> extends false
    ? never
    : MediaEssence<Name> extends `${string}/json` | `${string}+json`
      ? "charset" extends keyof Attributes
        ? MatchedContent<Name, Choices, Attributes>
        : MatchedContent<
            Name,
            OrderedChoices<Choices, Implicit>,
            Attributes & { charset: "utf-8" }
          >
      : MatchedContent<Name, Choices, Attributes>;

type StoredRange<Name extends string> =
  MediaBase<Name> extends `${infer Group}/${infer First}${infer Rest}`
    ? [MediaCharacter, string] extends [First, Rest]
      ? MediaToken<Group>
      : false
    : false;

/** @public */
export type RequestContent<
  Name extends string,
  Choices extends MediaChoice[],
  Implicit extends number[] = [],
> = string extends Name
  ? ContentChoice<Choices[number]>
  : StoredRange<Name> extends true
    ? ContentChoice<Choices[number], string>
    : Name extends `${string}/${string}`
      ? ConcreteContent<Name, Choices, Implicit>
      : never;
