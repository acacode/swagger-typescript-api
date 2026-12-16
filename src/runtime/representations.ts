import { isJsonMediaType, mediaType, multipart } from "./media.ts";
import type { ParameterDescriptor } from "./types.ts";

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

export function styleEncoding(style: string | undefined) {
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

  if (parameter.encoding === "json") {
    return "json";
  }

  return parameter.textContent === true
    ? "text"
    : styleEncoding(parameter.style);
}

type TextScalar = string | number | boolean | bigint;

// A branded string may also extend object. Select primitives positively.
// An unconstrained schema permits any value the codec can actually carry.
/** @public */
export type TextValue<T, Extra = never> = unknown extends T
  ? TextScalar | Extra
  : Extract<T, TextScalar | Extra>;

/** @public */
export type FormQuery<T> = unknown extends T
  ? Record<string, T>
  : T extends TextScalar | readonly unknown[]
    ? never
    : Extract<T, object>;

type ParameterStyleKind = ReturnType<typeof styleEncoding>;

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

type NonEmptyFields<T> = string extends keyof T
  ? T
  : Partial<T> extends T
    ? { [K in keyof T]-?: T & Required<Pick<T, K>> }[keyof T]
    : T;

type RequiredParameter<T> = T extends TextScalar
  ? T
  : T extends readonly unknown[]
    ? NonEmptyItems<T>
    : T extends object
      ? NonEmptyFields<T>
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
        ? ParameterMembers<T, Style>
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

/** @public */
export type StyledParameter<
  T,
  Mandatory extends boolean,
  Style extends ParameterStyleKind,
> = unknown extends T
  ? Mandatory extends true
    ? RequiredParameter<OpenParameter<Style>>
    : OpenParameter<Style> | null
  : Mandatory extends true
    ? RequiredParameter<StyleValue<T, Style>>
    : StyleValue<T, Style>;

// For literal content types, match the first declaration in specificity
// order. The default string parameter keeps an ordinary discriminated union
// for callers storing inputs before the concrete content type is known.
type MediaChoice = [type: string, body: unknown];

type TrimMedia<S extends string> = S extends `${" " | "\t"}${infer T}`
  ? TrimMedia<T>
  : S extends `${infer T}${" " | "\t"}`
    ? TrimMedia<T>
    : S;

type MediaEssence<S extends string> = Lowercase<
  TrimMedia<S extends `${infer Base};${string}` ? Base : S>
>;

type MediaRange<S extends string> = S extends "*/*"
  ? `${string}/${string}`
  : S extends `${infer Group}/*`
    ? `${Group}/${string}`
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

type ContentChoice<Entry extends MediaChoice> = Entry extends [
  infer Name extends string,
  infer Body,
]
  ? { contentType: MediaRange<Name>; body: Body }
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
      ? { contentType: Name; body: First[1] }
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
  : MediaEssence<Name> extends `${string}*${string}`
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

/** @public */
export type RequestContent<
  Name extends string,
  Choices extends MediaChoice[],
  Implicit extends number[] = [],
> = string extends Name
  ? ContentChoice<Choices[number]>
  : Name extends `${string}/${string}`
    ? ConcreteContent<Name, Choices, Implicit>
    : never;
