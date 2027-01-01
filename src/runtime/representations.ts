import { isJsonMediaType, mediaType, multipart } from "./media.ts";
import type { BinaryMime } from "./media.ts";
import type { CallOptions, ParameterDescriptor } from "./types.ts";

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

// Models that forbid Symbol.unscopables also need their object intersection
// or inherited methods on primitives can satisfy the mapped fields.
type ObjectBase<T> = typeof Symbol.unscopables extends keyof T
  ? object
  : OpenFields<T> extends true
    ? object
    : unknown;

type ParameterMembers<T, Style extends ParameterStyleKind, Omitted = never> = {
  [Key in keyof T]: Style extends "style"
    ? unknown extends T[Key]
      ? ParameterMember | (T extends readonly unknown[] ? never : undefined)
      : Exclude<T[Key], null>
    : TextValue<T[Key], Omitted>;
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
type DefinedFields<T, Omitted = undefined> = {
  [K in keyof T as T[K] extends Omitted ? never : K & (string | number)]: Pick<
    T,
    K
  >;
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
          ParameterMembers<Supplied, Style, undefined> &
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

// Optional tuple positions allow a shorter list, but a hole in a supplied
// position has no wire value. Keep the tuple's original bounds and order.
type DenseItems<T extends readonly unknown[]> = undefined extends T[number]
  ? T & readonly Exclude<T[number], undefined>[]
  : T;

type StyleValue<T, Style extends ParameterStyleKind> = T extends null
  ? null
  : T extends TextScalar
    ? Style extends "style"
      ? T
      : never
    : T extends readonly unknown[]
      ? Style extends "deepObject"
        ? never
        : DenseItems<ParameterMembers<T, Style>>
      : T extends object
        ? ObjectBase<T> & ParameterMembers<T, Style>
        : never;

// Ordinary styles can send a nested member as JSON. A null at the
// expansion boundary has no scalar representation.
type ParameterMember =
  | TextScalar
  | (ParameterMember | null)[]
  | ParameterObject;

type ParameterProperty = ParameterMember | null | undefined;

// Infer declared properties even when the member or one of its properties
// is generic. A toJSON method supplies the value to inspect instead.
type MemberProjection<T> =
  | { [K in keyof T]: Partial<T[K]> }
  | { toJSON(key: string): T };

type MemberView<T> = {
  [Group in keyof T]: {
    [Key in keyof T[Group]]: {
      [K in keyof T[Group][Key]]: MemberProjection<T[Group][Key][K]>;
    };
  };
};

type JsonProperties<T> = T extends object
  ? { [K in keyof T]: K extends symbol ? T[K] : Exclude<T[K], Blob> }
  : T;

type MemberValues<T> = {
  [K in keyof T]: K extends symbol
    ? T[K]
    : T[K] extends { toJSON(key: string): infer Value }
      ? { toJSON(key: string): JsonProperties<Value> }
      : JsonProperties<T[K]>;
};

// Re-inferring a known field can defer the check on a generic tuple. Keep
// the mapped lookup for alternatives with different keys and numeric names.
type FieldAt<T, Key extends string> = Key extends keyof T
  ? T[Key]
  : T extends { [K in Key]?: infer Value }
    ? Value
    : never;

type InvalidMembers<T, Field> = Field extends [
  infer Group extends string,
  infer Key extends string,
]
  ? InvalidValues<FieldAt<FieldAt<T, Group>, Key>>
  : never;

type InvalidValues<T> = T extends object
  ? T extends MemberValues<T>
    ? never
    : T
  : never;

// After checking the JSON representation, a literal can also carry a Blob
// that its toJSON method omits. Keep this allowance out of the input alias.
type ParameterLiterals<T> = {
  [K in keyof T]: ParameterMember extends T[K]
    ? T[K] | Record<string, Blob>
    : T[K];
};

// A dictionary can mix projected members with ordinary literals. Check
// those literals without the structural interface fallback, which would
// also admit an extra function or Blob on a neighboring member.
type LiteralProperty =
  | TextScalar
  | null
  | undefined
  | LiteralProperty[]
  | { [name: string]: LiteralProperty };

type DeclaredMembers<T> = {
  [K in keyof T as string extends K ? never : K]: T[K];
};

// T already allows an empty optional array. Infer projected literals as
// tuples so one member's toJSON cannot hide a Blob in another position.
type ProjectedParameter<T> =
  | T
  | (T extends readonly unknown[]
      ? NonEmptyItems<ParameterLiterals<T>>
      : DeclaredMembers<T> extends Record<
            string,
            LiteralProperty | { toJSON(key: string): ParameterMember | null }
          >
        ? ParameterLiterals<T>
        : never);

type ParameterFields<T, Group, Fields> = {
  [Key in keyof T]: [Group, Key] extends Fields
    ? ProjectedParameter<T[Key]>
    : T[Key];
};

// Reading contentType across optional body choices includes undefined.
// A supplied content type must still be one of the declared strings.
type CheckedParameters<T, Fields> =
  Exclude<Fields, ["body", ...unknown[]]> extends never
    ? T
    : {
        [Group in keyof T]: Group extends "body"
          ? T[Group]
          : Group extends "contentType"
            ? T[Group] & string
            : ParameterFields<T[Group], Group, Fields>;
      };

// A generic member can have more keys than its constraint. Distribute before
// taking keyof so the caller only needs to satisfy its declared properties.
type MemberKeys<T> = T extends object ? keyof T & (string | number) : never;

type FormValues<T> = {
  [K in keyof T]:
    | TextScalar
    | Partial<Record<MemberKeys<T[K]>, ParameterProperty>>
    | MemberValues<T>[K];
};

type FormKeys<Field, Name extends string> = Field extends [
  "body",
  infer Key extends string,
  infer Rule,
]
  ? true extends MatchesForm<Name, Rule>
    ? Key
    : never
  : never;

// The projected view can lose a field present only on the form arm. Keep each
// original body paired with its content type when the request mixes media.
type FormMembers<
  T,
  Fields,
  Submitted,
  Names = FieldAt<Submitted, "contentType">,
> = Submitted extends {
  contentType: infer Name extends string;
  body: infer Body;
}
  ? [Names] extends [Name]
    ? [InvalidMembers<T, ["body", FormKeys<Fields, Name>]>] extends [never]
      ? unknown
      : never
    : { contentType: Name } & ([FormKeys<Fields, Name>] extends [never]
        ? unknown
        : {
            body: {
              [K in FormKeys<Fields, Name>]?: FormValues<FieldAt<Body, K>>;
            };
          })
  : Submitted extends undefined
    ? undefined
    : unknown;

/** @public */
export type CheckedMembers<
  Input,
  Supplied,
  Fields,
  Submitted = unknown,
> = unknown extends Supplied
  ? MemberView<Supplied> & Input
  : [InvalidMembers<Supplied, Fields>] extends [never]
    ? CheckedParameters<Input, Fields> &
        FormMembers<Supplied, Fields, Submitted>
    : never;

// Interfaces need not have a string index signature. Keep the dictionary for
// literal keys, and exclude iterables, functions and Blob methods from the
// structural alternative. A toJSON method can supply the actual JSON value.
type ParameterObject =
  | { [name: string]: ParameterProperty }
  | (object & {
      [Symbol.iterator]?: never;
      [Symbol.hasInstance]?: never;
      arrayBuffer?: ParameterProperty;
      toJSON?: ParameterProperty | ((key: string) => ParameterMember | null);
    });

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

type TextField<T> = unknown extends T
  ? TextScalar | TextScalar[] | null
  : T extends readonly unknown[]
    ? ParameterMembers<T, "flat">
    : TextValue<T, null>;

// A JSON field can carry [] and null. Per-item JSON still expands [].
type UrlFieldValue<
  T,
  Encoding,
  Mandatory extends boolean,
  Value = Encoding extends "text"
    ? TextField<T>
    : unknown extends T
      ? TextScalar | ParameterMember[] | ParameterObject | null
      : FieldItems<T>,
> = Encoding extends "json"
  ? T
  : Mandatory extends true
    ? ExpandedField<
        Encoding extends "jsonItems"
          ? unknown extends T
            ? ParameterMember | null
            : T
          : Exclude<Value, null>
      >
    : Encoding extends "jsonItems"
      ? T
      : Value;

type ExplodedKeys<T> = OpenFields<T> extends true ? PropertyKey : keyof T;

// Exploding a row emits one pair per member and uses object keys as names.
// Only a singleton with the original field name can survive namedItem.
type ExplodedItem<T, Name extends PropertyKey, Supplied> = T extends TextScalar
  ? T
  : T extends readonly unknown[]
    ? T & [TextValue<T[0]>]
    : T extends object
      ? Name extends ExplodedKeys<T>
        ? T &
            ClosedFields<Record<Name, TextScalar>, Supplied> &
            (string extends keyof T
              ? unknown
              : Partial<Record<Exclude<keyof T, Name>, never>>)
        : never
      : never;

// A compact row emits all its visible entries, including undeclared ones.
// Each row can supply a different subset of the keys in the array.
type RowValues<Supplied, Value> = Partial<
  Record<ExtraKeys<unknown, Supplied>, Value>
>;

// Keep named constraints, but check the index value against supplied keys
// so an interface does not need to declare a string index signature.
type CompactItem<T, Supplied> = T extends readonly unknown[]
  ? NonEmptyItems<ParameterMembers<T, "flat">>
  : T extends object
    ? string extends keyof T
      ? object & { [Symbol.iterator]?: never } & {
          [K in keyof T as string extends K ? never : K]: TextValue<T[K]>;
        } & RowValues<Supplied, TextValue<T[string], undefined>> &
          SuppliedFields<{ [K in keyof Supplied]: Supplied[K] }>
      : NonEmptyFields<StyleValue<T, "flat">, Supplied, "flat"> &
          RowValues<Supplied, TextScalar | undefined>
    : never;

type StyledItems<
  T extends readonly unknown[],
  Style extends ParameterStyleKind,
  Name extends PropertyKey,
  Supplied,
> = Style extends "deepObject"
  ? never
  : {
      [K in keyof T]: [Name] extends [never]
        ? | (K extends keyof Supplied
              ? CompactItem<
                  unknown extends T[K] ? T[K][] | Record<string, T[K]> : T[K],
                  Supplied[K]
                >
              : StyledParameter<T[K], true, "flat">)
          | (Style extends "style" ? TextValue<T[K]> : never)
        : ExplodedItem<
            unknown extends T[K] ? OpenParameter<"style"> : T[K],
            Name,
            K extends keyof Supplied ? Supplied[K] : unknown
          >;
    };

type FormParameter<
  T,
  Mandatory extends boolean,
  Style extends ParameterStyleKind,
  Kind,
  Supplied,
> = StyledParameter<
  Kind extends "multipart" ? Exclude<T, null> : T,
  Mandatory,
  Style,
  Supplied
> &
  (T extends TextScalar | readonly unknown[]
    ? unknown
    : T extends object
      ? ParameterMembers<Supplied, Style, undefined>
      : unknown);

// Infer each row before an array literal widens to a common type.
type CompactRows<T extends readonly unknown[]> = T &
  [T[number]?, ...T[number][]];

type StyledField<
  T,
  Style extends ParameterStyleKind,
  Mandatory extends boolean,
  Kind,
  Name extends PropertyKey,
  Supplied,
> = T extends readonly unknown[]
  ? Supplied &
      (Kind extends "multipart"
        ? NonEmptyItems<StyledItems<T, Style, Name, Supplied>>
        : Mandatory extends true
          ? NonEmptyItems<StyledItems<T, Style, Name, Supplied>>
          : [Name] extends [never]
            ? CompactRows<StyledItems<T, Style, Name, Supplied>>
            : StyledItems<T, Style, Name, Supplied>)
  : FormParameter<T, Mandatory, Style, Kind, Supplied>;

type FormValue<
  T,
  Encoding,
  Mandatory extends boolean,
  Kind,
  Key extends PropertyKey,
> = Encoding extends {
  style: infer Style extends ParameterStyleKind;
  supplied: infer Supplied;
}
  ? Encoding extends { item: infer Mode }
    ? StyledField<
        unknown extends T
          ? Exclude<OpenParameter<Style>, readonly unknown[]> | unknown[] | null
          : T,
        Style,
        Mandatory,
        Kind,
        Mode extends "expanded" ? Key : never,
        Supplied
      >
    : FormParameter<T, Mandatory, Style, Kind, Supplied>
  : Kind extends "multipart"
    ? NamedPartValue<T, Encoding>
    : UrlFieldValue<T, Encoding, Mandatory>;

type FormEntries<T, Encodings, Kind> = ObjectBase<T> & {
  [K in keyof T]: FormValue<
    T[K],
    K extends keyof Encodings ? Encodings[K] : unknown,
    Partial<Pick<T, K>> extends Pick<T, K> ? false : true,
    Kind,
    K
  >;
};

/** @public */
export type FormFields<T, Encodings = unknown, Kind = "url"> = FormEntries<
  Kind extends "url" ? Exclude<T, null | readonly unknown[]> : T,
  Encodings,
  Kind
>;

/** @public */
export type FormQuery<T> = unknown extends T
  ? Record<string, T>
  : T extends TextScalar | readonly unknown[]
    ? never
    : Extract<T, object>;

// Declarations are sorted by specificity before emission.
type MediaChoice = [
  type: string,
  body: unknown,
  binary?: unknown,
  excluded?: string,
];

type TrimMediaEnd<S extends string> = S extends `${infer T}${" " | "\t"}`
  ? TrimMediaEnd<T>
  : S;

type TrimMediaStart<S extends string> = S extends `${" " | "\t"}${infer T}`
  ? TrimMediaStart<T>
  : S;

type MediaBase<S extends string> = S extends `${infer Base};${string}`
  ? TrimMediaEnd<Base>
  : S;

type MediaEssence<S extends string> = globalThis.Lowercase<MediaBase<S>>;

type TokenCharacters<S extends string, Seen = never> = S extends ""
  ? Seen
  : S extends `${infer First}${infer Rest}`
    ? TokenCharacters<Rest, Seen | First>
    : string;

type MediaCharacter =
  TokenCharacters<"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!#$%&'+-.^_`|~">;

// RFC 9110 §5.6.2 and §8.3.1. Check the original spelling before case folding.
type MediaToken<S extends string, Allowed = MediaCharacter> = S extends ""
  ? false
  : TokenCharacters<S> extends Allowed
    ? true
    : false;

type ConcreteMedia<S extends string> =
  MediaBase<S> extends `${infer Group}/${infer Subtype}`
    ? MediaToken<Group> extends true
      ? MediaToken<Subtype>
      : false
    : false;

type MatchingRanges<Essence extends string> =
  Essence extends `${infer Group}/${string}`
    ? Essence | `${Group}/*` | "*/*"
    : never;

// RFC 9110 §5.6.4 permits horizontal tabs, printable ASCII and obs-text
// (0x80 to 0xFF) in the decoded value of a quoted parameter.
type QuotedCharacter =
  | MediaCharacter
  | TokenCharacters<'\t "()*,/:;<=>?@[\\]{}'>
  | TokenCharacters<"\u0080\u0081\u0082\u0083\u0084\u0085\u0086\u0087\u0088\u0089\u008A\u008B\u008C\u008D\u008E\u008F">
  | TokenCharacters<"\u0090\u0091\u0092\u0093\u0094\u0095\u0096\u0097\u0098\u0099\u009A\u009B\u009C\u009D\u009E\u009F">
  | TokenCharacters<"\u00A0\u00A1\u00A2\u00A3\u00A4\u00A5\u00A6\u00A7\u00A8\u00A9\u00AA\u00AB\u00AC\u00AD\u00AE\u00AF">
  | TokenCharacters<"\u00B0\u00B1\u00B2\u00B3\u00B4\u00B5\u00B6\u00B7\u00B8\u00B9\u00BA\u00BB\u00BC\u00BD\u00BE\u00BF">
  | TokenCharacters<"\u00C0\u00C1\u00C2\u00C3\u00C4\u00C5\u00C6\u00C7\u00C8\u00C9\u00CA\u00CB\u00CC\u00CD\u00CE\u00CF">
  | TokenCharacters<"\u00D0\u00D1\u00D2\u00D3\u00D4\u00D5\u00D6\u00D7\u00D8\u00D9\u00DA\u00DB\u00DC\u00DD\u00DE\u00DF">
  | TokenCharacters<"\u00E0\u00E1\u00E2\u00E3\u00E4\u00E5\u00E6\u00E7\u00E8\u00E9\u00EA\u00EB\u00EC\u00ED\u00EE\u00EF">
  | TokenCharacters<"\u00F0\u00F1\u00F2\u00F3\u00F4\u00F5\u00F6\u00F7\u00F8\u00F9\u00FA\u00FB\u00FC\u00FD\u00FE\u00FF">;

type QuotedParameter<
  S extends string,
  Value extends string = "",
> = S extends `"${infer Rest}`
  ? TokenCharacters<Value> extends QuotedCharacter
    ? Rest extends ""
      ? [Value, Rest]
      : TrimMediaStart<Rest> extends `;${string}`
        ? [Value, Rest]
        : never
    : never
  : S extends `\\${infer Char}${infer Rest}`
    ? QuotedParameter<Rest, `${Value}${Char}`>
    : S extends `${infer Char}${infer Rest}`
      ? QuotedParameter<Rest, `${Value}${Char}`>
      : never;

type ParameterToken<S extends string> = MediaToken<S, MediaCharacter | "*">;

type BareParameter<Value extends string, Tail extends string> =
  ParameterToken<Value> extends true ? [Value, Tail] : never;

type ParameterParts<S extends string> = S extends `"${infer Value}`
  ? QuotedParameter<Value>
  : S extends `${infer Value};${infer Rest}`
    ? BareParameter<TrimMediaEnd<Value>, `;${Rest}`>
    : BareParameter<S, "">;

type AddParameter<Seen, Name extends string, Parts> = Name extends keyof Seen
  ? never
  : Parts extends [infer Value extends string, infer Tail extends string]
    ? MediaAttributes<
        Tail,
        Seen &
          Record<
            Name,
            Name extends "charset" ? globalThis.Lowercase<Value> : Value
          >
      >
    : never;

type MediaAttributes<
  S extends string,
  Seen = unknown,
> = S extends `${string};${infer Params}`
  ? TrimMediaStart<Params> extends `${infer Key}=${infer Input}`
    ? ParameterToken<Key> extends true
      ? AddParameter<Seen, globalThis.Lowercase<Key>, ParameterParts<Input>>
      : never
    : never
  : Seen;

type JsonMedia = `${string}/json` | `${string}+json`;

type Callable = (...args: never[]) => void;

type InvalidBody<Input> =
  | FormData
  | symbol
  | Callable
  | (Input extends { body: unknown } ? undefined : never);

type Transport = Blob | File | FormData | URLSearchParams;

type JsonField<T> = T extends { toJSON(key: string): infer Value } ? Value : T;

type OmittedJsonField = undefined | symbol | Callable;

type JsonFields<T> = DefinedFields<
  { [K in keyof T]: JsonField<T[K]> },
  OmittedJsonField
>;

// Structural assignment can read Object.prototype even when a required
// JSON field is missing. Only count keys declared by the submitted type.
type Prototype = typeof Object.prototype;

type RequiredMethods<
  T,
  K extends keyof Prototype & keyof T = keyof Prototype & keyof T,
> = {
  [P in K]-?: Partial<Pick<T, P>> extends Pick<T, P>
    ? never
    : Prototype[P] extends T[P]
      ? P
      : never;
}[K];

type JsonNames = string[] | "closed";

type JsonBound = JsonNames | { exclusive: JsonNames };

type ClosedJson = JsonBound | { nested: JsonBound };

type JsonMode = "json" | DictionaryRule | { nested: "json" } | ClosedJson;

type NonObject = TextScalar | readonly unknown[];

// An allOf dictionary contributes an index signature, even when another
// schema closes the object. Only its named fields prove a key is present.
type PotentialExtraFields<T, Model> = {
  [
    K in keyof T as Required<T>[K] extends never
      ? never
      : K extends keyof Model
        ? string extends K
          ? never
          : Partial<Pick<T, K>> extends Pick<T, K>
            ? never
            : `${K & (string | number)}`
        : `${K & (string | number)}`
  ]: T[K];
};

type OtherKeys<S, Model, Names> = S extends readonly unknown[]
  ? Exclude<"length", Names>
  : S extends TextScalar
    ? never
    : S extends object
      ? Exclude<keyof PotentialExtraFields<S, Model>, Names>
      : never;

type AllowedNames<
  T,
  Mode,
  Base = Mode extends { nested: infer B } ? B : Mode,
  Bound = Base extends { exclusive: infer K } ? K : Base,
> = Bound extends string[]
  ? Bound[number] & FieldNames<T>
  : FieldNames<DeclaredMembers<T>>;

type NonCallableObject = object & { [Symbol.hasInstance]?: never };

// A trigger must survive JSON encoding. Its own members may be omitted.
type TriggerMember =
  | TextScalar
  | null
  | OmittedJsonField
  | TriggerMember[]
  | { [name: string]: TriggerMember };

type TriggerObject = object | Record<string, TriggerMember>;

type TriggerResult = TextScalar | null | (NonCallableObject & TriggerObject);

/** @public */
export type JsonTriggerValue =
  | TextScalar
  | null
  | (TriggerObject &
      (
        | { toJSON(key: string): TriggerResult }
        | (NonCallableObject & { toJSON?: TriggerResult | symbol | undefined })
      ));

// A wide property union can exceed TypeScript's discriminant limit.
// Keep a direct alternative for declared JSON values in a model.
type DeclaredValue =
  | NonCallableObject
  | (object & { bind?: never })
  | TextScalar
  | null;

// TypeScript checks a discriminated union against the source's declared
// keys. Keep the unknown branch so callers can read and write any value.
// A known omitted value must also match the impossible iterator branch.
type DeclaredField<
  K extends keyof Prototype,
  Present,
  Omitted = never,
  Value = unknown,
> = globalThis.NoInfer<
  | Record<K, null>
  | (Omitted & { [Symbol.iterator]: never })
  | (Record<K, Value> &
      globalThis.NoInfer<Record<K, Present> | { [Symbol.iterator]: never }>)
>;

type DeclaredFields<Keys> = Keys extends [
  infer K extends keyof Prototype,
  ...infer Rest,
]
  ? DeclaredField<K, DeclaredValue> & DeclaredFields<Rest>
  : unknown;

// Keep a single alternative for the entire object. One per field would
// multiply the branches checked for requests with several such names.
/** @public */
export type DeclaredKeys<Keys extends (keyof Prototype)[]> = object &
  (Keys[number] extends keyof (readonly unknown[])
    ? globalThis.NoInfer<NonArrayObject>
    : unknown) &
  (DeclaredFields<Keys> | { [Symbol.iterator]: never });

// An own method can match an inherited signature but still emit a JSON
// field. Its serialized value must match the declaration or be omitted.
type JsonMethod<K extends keyof Prototype, Value = never> = Prototype[K] & {
  toJSON?:
    | ((key: string) => Value | OmittedJsonField)
    | NonCallableObject
    | TextScalar
    | symbol
    | null
    | undefined;
};

type JsonMethods<T> = {
  [K in keyof T & keyof Prototype]?:
    | Exclude<T[K], Prototype[K]>
    | JsonMethod<K, T[K]>;
};

type ForbiddenFields<Names extends PropertyKey> = {
  [K in Names]?: K extends keyof Prototype ? JsonMethod<K> : never;
};

// Inference can drop a callable from a union and keep the other body's
// own Symbol.hasInstance. Don't let that key admit the inherited method.
type JsonKeys<Keys, Original> = typeof Symbol.hasInstance extends Keys
  ? [Extract<Original, Callable>] extends [never]
    ? Keys
    : never
  : Keys;

// A required unknown property accepts values JSON.stringify silently drops.
type RequiredUnknownKeys<T> = {
  [K in keyof T]-?: unknown extends T[K]
    ? Partial<Pick<T, K>> extends Pick<T, K>
      ? never
      : Exclude<K, keyof Prototype>
    : never;
}[keyof T];

type RequiredUnknown<T> = T extends NonObject
  ? never
  : T extends object
    ? unknown extends T[keyof T]
      ? RequiredUnknownKeys<DeclaredMembers<T>>
      : never
    : never;

// A generic field may already guarantee a serialisable value, even if
// TypeScript cannot resolve its omitted keys until the caller supplies it.
type PresentJsonValue =
  | TextScalar
  | null
  | (NonCallableObject & { toJSON?: never })
  | { toJSON(key: string): TextScalar | null | NonCallableObject };

// Preserve the index signature of open models. Intersecting a subset of
// fields can make TypeScript check extra names against Object.prototype.
type PresentJsonFields<
  T,
  S,
  Keys extends keyof T,
  Omitted = OmittedJsonKeys<DeclaredMembers<S>>,
> = {
  readonly [K in keyof T]: K extends Keys
    ? `${K & (string | number)}` extends Omitted
      ? PresentJsonValue
      : T[K]
    : NestedJson<T[K], JsonChild<S, K>>;
};

// A dictionary can have finite submitted keys. A tuple slot can instead
// be inferred as part of an array's number index.
type JsonChild<S, K> = S extends object
  ? K extends keyof S
    ? S[K]
    : string extends K
      ? S[keyof S]
      : K extends `${infer N extends number}`
        ? N extends keyof S
          ? S[N]
          : never
        : never
  : never;

type NarrowJsonMembers<T, S> = S extends unknown
  ? [T] extends [S]
    ? S extends JsonAlternative<T, S>
      ? never
      : S
    : S
  : never;

// A widened discriminant can leave no exact match during inference.
type MatchingJson<T, S, Match = Extract<S, T>> = [Match] extends [never]
  ? S
  : Match;

type RequiredJsonKeys<T> = RequiredUnknown<T> | RequiredJsonMethods<T>;

// Compare the projected model only at the root so recursive children stay lazy.
type NestedJsonFields<T, S> = [S] extends [never]
  ? T
  : PresentJsonFields<T, S, RequiredJsonKeys<T> & keyof T>;

// Check one submitted member at a time. Comparing the whole union lets
// an inherited method on one member hide an own key on another.
type JsonAlternative<T, S> = [S] extends [never]
  ? T
  : S extends unknown
    ? T extends object
      ? IsRecursiveContainer<T> extends true
        ? T
        : RequiredJsonKeys<T> extends keyof JsonFields<S>
          ? { readonly [K in keyof T]: JsonAlternative<T[K], JsonChild<S, K>> }
          : never
      : T
    : never;

type OtherJsonAlternatives<T, All, S> = All extends object
  ? [PresentJsonModel<T>] extends [PresentJsonModel<All>]
    ? never
    : JsonAlternative<All, S>
  : never;

type RemainingJson<T, All, S> = S extends unknown
  ? S extends OtherJsonAlternatives<T, All, S>
    ? never
    : S
  : never;

type NestedJsonObject<T, S> =
  RequiredJsonMethods<T> extends keyof DeclaredMembers<MatchingJson<T, S>>
    ? [T] extends [S]
      ? NestedJsonFields<
          T,
          NarrowJsonMembers<DeclaredMembers<T>, MatchingJson<T, S>>
        >
      : NestedJsonFields<T, MatchingJson<T, S>>
    : never;

type IsRecursiveContainer<T> = T extends readonly (infer Item)[]
  ? [Item] extends [T]
    ? true
    : false
  : string extends keyof T
    ? [T[string], TriggerMember] extends [TriggerMember, T[string]]
      ? true
      : false
    : false;

// Arrays and tuples have all three members. An object can still declare
// a length or an iterator without serializing as an array.
type NonArrayObject =
  | { [Symbol.unscopables]?: never }
  | { [Symbol.iterator]?: never }
  | { length?: never };

type NestedJson<T, S, All = T> = [S] extends [never]
  ? T
  : T extends object
    ? IsRecursiveContainer<T> extends true
      ? T
      : T extends readonly unknown[]
        ? NestedJsonFields<T, S>
        : NestedJsonObject<T, RemainingJson<T, All, S>> &
            ObjectBase<T> &
            ([Extract<S, readonly unknown[]>] extends [never]
              ? unknown
              : NonArrayObject)
    : T;

type SerialisedValue<T, S> = T & (NestedJson<T, S> | PresentJsonModel<T>);

type SerialisedFields<T, S, Keys> = [Keys] extends [never]
  ? T
  : {
      [K in keyof T]: K extends Keys
        ? SerialisedValue<T[K], JsonChild<S, K>>
        : T[K];
    };

/** @public */
export type CheckedJsonValues<Input, Source, Fields> = unknown extends Source
  ? Source & Input
  : {
      [K in keyof Input]: [K] extends Fields
        ? SerialisedValue<Input[K], JsonChild<Source, K>>
        : SerialisedFields<
            Input[K],
            JsonChild<Source, K>,
            Fields extends [K, infer Key] ? Key : never
          >;
    };

type OmittedJsonKey<K, Value> = Value extends OmittedJsonField
  ? `${K & (string | number)}`
  : never;

// Resolve omitted keys before the mapped type can contextually type toJSON.
type OmittedJsonKeys<T> = T extends object
  ? {
      [K in keyof T]-?: OmittedJsonKey<K, JsonField<T[K]>>;
    }[keyof T]
  : never;

// An unresolved generic body may already guarantee all required values.
type PresentJsonModel<T> = T extends object
  ? IsRecursiveContainer<T> extends true
    ? T
    : {
        [K in keyof T]: K extends RequiredJsonKeys<T>
          ? PresentJsonValue
          : PresentJsonModel<T[K]>;
      } & (T extends readonly unknown[] ? unknown : NonArrayObject)
  : T;

type NestedRequestFields<T> = T extends object
  ? IsRecursiveContainer<T> extends true
    ? T
    : (T extends readonly unknown[] ? unknown : ObjectBase<T>) &
        RequestFields<{
          [K in keyof T]: NestedRequestFields<RequestFields<T[K]>>;
        }>
  : T;

type CheckedNestedJson<
  T,
  S,
  K,
  Model = PresentJsonFields<T, S, K & keyof T>,
> = [S] extends [Model]
  ? T
  : (Extract<S, T | JsonAlternative<T, S>> & Model) | PresentJsonModel<T>;

// A callable with attached metadata can also match a non-callable object.
// Check its projection before combining object or property alternatives.
type OmittedMethods<T, K> = T extends NonObject
  ? never
  : K extends keyof T
    ? OmittedJsonKey<K, JsonField<Extract<T[K], Callable>>>
    : never;

type CheckedJsonFields<
  T,
  Values,
  Mode,
  All = T,
  Arrays = Extract<All, readonly unknown[]>,
  S = [All] extends [T] ? Values : MatchingJson<T, Values>,
  // An array's methods say nothing about the object's own JSON fields.
  Source = T extends readonly unknown[]
    ? Extract<S, readonly unknown[]>
    : [Arrays] extends [never]
      ? S
      : Exclude<S, readonly unknown[]>,
  K =
    | RequiredUnknown<T>
    // A matching array can hide a missing method on the object alternative.
    | ([Arrays] extends [never]
        ? RequiredJsonMethods<T> & MemberKeys<JsonFields<Values>>
        : RequiredJsonMethods<T>),
> = Mode extends {
  nested: unknown;
}
  ? CheckedNestedJson<NestedRequestFields<T>, Source, K>
  : [K] extends [never]
    ? T
    : [OmittedMethods<Source, K & keyof Prototype>] extends [never]
      ? PresentJsonFields<
          T,
          never,
          K & keyof T,
          OmittedJsonKeys<DeclaredMembers<Source>>
        >
      : never;

type ClosedJsonFields<
  T,
  Supplied,
  Mode,
  Keys,
  Values = Supplied,
  All = T,
> = CheckedJsonFields<T, Values, Mode, All> &
  object &
  JsonMethods<T> &
  ForbiddenFields<
    | OtherKeys<Supplied, T, AllowedNames<T, Mode>>
    | Exclude<typeof Symbol.hasInstance, Keys>
  >;

type JsonAlternatives<
  T,
  Supplied,
  Mode,
  Keys,
  Values,
  All = T,
> = T extends readonly unknown[]
  ? CheckedJsonFields<T, Values, Mode>
  : T extends object
    ? Mode extends ClosedJson
      ? ClosedJsonFields<T, Supplied, Mode, Keys, Values, All>
      : CheckedJsonFields<T, Values, Mode, All> & ObjectBase<T>
    : T;

type RequiredJsonMethods<T> = T extends NonObject
  ? never
  : T extends object
    ? RequiredMethods<DeclaredMembers<T>>
    : never;

type EligibleAlternatives<T, Supplied> = T extends unknown
  ? RequiredJsonMethods<T> extends keyof JsonFields<Supplied>
    ? T
    : never
  : never;

type UnmatchedObjects<Supplied, Model> = Supplied extends NonObject
  ? never
  : Supplied extends object
    ? Supplied extends EligibleAlternatives<Model, Supplied>
      ? never
      : Supplied
    : never;

// Inference can supply only the remainder of an intersection. Reject the
// alternatives that would admit a missing method and keep the others.
type MatchedBodies<Model, Unmatched> = Model extends unknown
  ? [Extract<Unmatched, Model>] extends [never]
    ? Model
    : never
  : never;

type DeclaredJsonFields<T> = T extends object
  ? string extends keyof T
    ? unknown
    : { [K in keyof T]-?: DeclaredJsonFields<T[K]> }
  : unknown;

// A bounded helper can supply the model itself. A narrower body can lose
// optional keys present on another member of the original request union.
type JsonValues<
  Model,
  Supplied,
  Original,
  Unresolved = Exclude<Supplied, PresentJsonModel<Model>>,
  Bound = Extract<Model, Unresolved>,
> = [
  Extract<DeclaredJsonFields<Unresolved>, DeclaredJsonFields<Bound>>,
] extends [never]
  ? Supplied | JsonChild<Original, "body">
  : Supplied;

// A transport or array has at least one member from each group.
// A generic object can share a name like append and still be valid JSON.
type JsonObjectBody = NonCallableObject &
  (
    | { append?: never; arrayBuffer?: never; [Symbol.iterator]?: never }
    | { getAll?: never; slice?: never }
    | { get?: never; stream?: never; reduce?: never }
    | { length?: never; has?: never; text?: never }
  );

// Adding required fields to a transport, function or array doesn't make
// it a JSON object. Check the original union before inference can narrow it.
type JsonObjectCheck<Required, S, Checked> = [Required] extends [never]
  ? unknown
  : | JsonObjectBody
    | Extract<Checked, NonObject | null | undefined>
    | ([
        | Extract<S, Transport | Callable>
        | Exclude<
            Extract<S, readonly unknown[]>,
            Readonly<Extract<Checked, readonly unknown[]>>
          >,
      ] extends [never]
        ? unknown
        : never);

// A generic bound can already guarantee every required value while the
// submitted keys are still unresolved.
type BoundedJson<T, Mode> = [RequiredJsonKeys<T>] extends [never]
  ? never
  : Mode extends "json" | DictionaryRule
    ? T extends NonObject | null | undefined
      ? T
      : T extends Transport
        ? never
        : T &
            JsonObjectBody &
            PresentJsonFields<T, never, RequiredJsonKeys<T> & keyof T, string>
    : Mode extends JsonBound
      ? Extract<T, NonObject | null | undefined>
      : never;

// The original request can be generic even when its body bound is known.
// Check the inferred fields directly, including both sides of an intersection.
type BoundedMethods<T, S, Mode, Keys> = Mode extends JsonBound
  ? [RequiredJsonMethods<T>, Extract<S, NonJsonObject>] extends [keyof T, never]
    ? (T extends object ? ClosedJsonFields<T, S, Mode, Keys, S> : never) & {
        [K in RequiredJsonKeys<T>]: K extends keyof S
          ? S[K] &
              (
                | null
                | (TextScalar & {
                    [Symbol.hasInstance]?: never;
                    [Symbol.toPrimitive]?: never;
                    toJSON?: never;
                  })
              )
          : never;
      }
    : never
  : never;

type JsonBody<
  T,
  Supplied,
  Mode,
  Keys,
  Original = unknown,
  Values = Mode extends [keyof Prototype]
    ? Supplied | JsonChild<Original, "body">
    : JsonValues<T, Supplied, Original>,
  Model = JsonAlternatives<T, Supplied, Mode, Keys, Values>,
> = JsonObjectCheck<
  Mode extends { nested: unknown }
    ? Exclude<T, NonObject | null | undefined>
    : RequiredJsonKeys<T>,
  Supplied | JsonChild<Original, "body">,
  Mode extends { nested: unknown } ? Model : T
> &
  ([RequiredJsonMethods<T>] extends [never]
    ? Model
    : | MatchedBodies<Model, UnmatchedObjects<Values, Model>>
      | BoundedMethods<T, Supplied, Mode, Keys>);

type JsonChecks<Model, Mode> = Mode extends { nested: unknown }
  ? Mode
  : Mode extends "json" | DictionaryRule
    ? RequiredJsonMethods<Model> | RequiredUnknown<Model>
    : Extract<Mode, JsonMode>;

type RequestFields<T> = T extends object
  ? [RequiredJsonMethods<T>] extends [never]
    ? T
    : NoInfer<object & { [K in keyof T]: T[K] }>
  : T;

// A generic bound cannot resolve Extract against an invalid transport.
// Branded symbols also satisfy object but retain their conversion method.
type BoundedObject<T> = Extract<T, object> & { [Symbol.toPrimitive]?: never };

type NonJsonObject =
  | NonObject
  | Transport
  | symbol
  | Callable
  | (abstract new (...args: never[]) => void);

// Check a mapped copy of the interface against each index signature.
// The same alternative must allow the submitted keys and their values.
type ClosedJsonInterface<T, S, Mode, Keys> = Mode extends
  | JsonNames
  | { nested: JsonNames }
  ? string extends keyof T
    ? [S] extends [T]
      ? never
      : [Extract<S, NonJsonObject>] extends [never]
        ? T extends object
          ? { [K in keyof S]: S[K] } extends T
            ? JsonBody<DeclaredMembers<T>, S, Mode, Keys>
            : never
          : never
        : never
    : never
  : never;

// Infer finite keys separately. A dictionary bound may also include the
// value types of its named fields, which do not apply to additional keys.
/** @public */
export type DictionaryFields<Keys, Names, Value> = {
  [K in Keys & (string | number)]?: string extends Keys
    ? unknown
    : `${K}` extends Names
      ? unknown
      : Value;
};

type DictionaryArgument<T, S, Rule> = T extends object
  ? string extends keyof T
    ? [RequiredJsonMethods<T>] extends [never]
      ? [S] extends [object]
        ? [Extract<S, NonJsonObject>] extends [never]
          ? { [P in keyof S]: S[P] } extends CheckedJsonFields<T, S, Rule>
            ? S & JsonObjectBody
            : never
          : never
        : never
      : never
    : never
  : never;

interface PropertyTypes {
  string: string;
  boolean: boolean;
  number: number;
  integer: number;
  unknown: unknown;
}

export type PropertyArm = Record<string, keyof PropertyTypes>;

export interface PropertyChoice {
  alternatives: PropertyArm[];
  exclusive: boolean;
}

type IntegerNames<Arm> = {
  [K in keyof Arm]: Arm[K] extends "integer" ? K : never;
}[keyof Arm];

// A widened number may match. Only a literal can prove or exclude an integer.
type CheckArm<
  S,
  Arm extends PropertyArm,
  Match,
  Fraction,
  Uncertain = never,
  Integers extends PropertyKey = IntegerNames<Arm>,
> = S extends {
  [K in keyof Arm]: PropertyTypes[Arm[K]];
} & (infer Values extends Record<Integers, number>)
  ? [S[keyof S & keyof Arm]] extends [PresentJsonValue]
    ? [Integers] extends [never]
      ? Match
      : `${Values[Integers]}` extends IntegerText
        ? Match
        : [{ [K in Integers]: FractionalNumber<Values[K]> }[Integers]] extends [
              never,
            ]
          ? Uncertain
          : Fraction
    : Uncertain
  : never;

type OtherMatches<S, Arms extends PropertyArm[], Index> = {
  [I in keyof Arms]: I extends Index
    ? never
    : CheckArm<S, Arms[I], true, never>;
}[number];

type PossibleMatches<S, Arms extends PropertyArm[]> = {
  [I in keyof Arms]: keyof Arms[I] extends keyof DefinedFields<
    S,
    OmittedJsonField
  >
    ? CheckArm<S, Arms[I], true, never, true>
    : never;
}[number];

// Compare indices so duplicate alternatives still count twice.
type InvalidAlternatives<S, Arms extends PropertyArm[], Exclusive> = {
  [I in keyof Arms]: CheckArm<
    S,
    Arms[I],
    Exclusive extends true ? OtherMatches<S, Arms, I> : never,
    [PossibleMatches<S, Arms>] extends [never] ? true : never
  >;
}[number];

type InvalidChoices<S, Rule extends PropertyChoice> = S extends object
  ? InvalidAlternatives<
      { [K in keyof S]: JsonField<S[K]> },
      Rule["alternatives"],
      Rule["exclusive"]
    >
  : never;

interface IntegerDictionary {
  integerValuesExcept: string[];
  integerItems?: boolean;
}

export type DictionaryRule = "dictionary" | IntegerDictionary | PropertyChoice;

type IntegerText = `${bigint}` | `${number}e+${number}`;

type FractionalNumber<V> = V extends number
  ? `${V}` extends IntegerText
    ? never
    : `${V}` extends `${number}.${number}` | `${number}e-${number}`
      ? V
      : never
  : never;

type FractionalEntries<S, Names> = S extends object
  ? {
      [K in keyof S]-?: `${K & (string | number)}` extends Names
        ? never
        : FractionalNumber<S[K]>;
    }[keyof S]
  : never;

type FractionalValues<
  S,
  Rule extends IntegerDictionary,
  Names = Rule["integerValuesExcept"][number],
> = Rule extends { integerItems: boolean }
  ? S extends readonly unknown[]
    ? Rule["integerItems"] extends true
      ? FractionalNumber<S[number]>
      : never
    : FractionalEntries<S, Names>
  : FractionalEntries<S, Names>;

export interface IntegerFields {
  integerFields: string[];
  mode: unknown;
}

type KeyedRule = ClosedJson | IntegerDictionary | PropertyChoice;

type KeyedMode = KeyedRule | { mode: KeyedRule };

type BaseMode<M> = M extends IntegerFields ? M["mode"] : M;

// A submitted union can have different integer fields on each member.
type FractionalFields<S, Names extends string> = S extends NonObject
  ? never
  : S extends infer Values extends Partial<
        Record<Names, number | null | undefined>
      >
    ? { [K in Names]: FractionalNumber<Values[K]> }[Names]
    : never;

// Infer fresh literals but keep the whole model available to a generic relay.
type CheckIntegers<S, M, Supplied = unknown> = M extends IntegerFields
  ? [FractionalFields<S, M["integerFields"][number]>] extends [never]
    ? Supplied
    : never
  : unknown;

type DictionaryBody<T, S, Rule> = Rule extends PropertyChoice
  ? [InvalidChoices<S, Rule>] extends [never]
    ? DictionaryArgument<T, S, Rule>
    : never
  : Rule extends IntegerDictionary
    ? [FractionalValues<S, Rule>] extends [never]
      ? DictionaryArgument<T, S, Rule>
      : never
    : DictionaryArgument<T, S, Rule>;

type SubmittedDictionary<Original, Supplied, S = FieldAt<Original, "body">> = [
  S,
] extends [never]
  ? Supplied
  : S;

// A generic body can already declare the required method while its field
// checks remain unresolved. Only accept a single closed key here. An object
// with a projection method needs the ordinary value check.
type ForwardedBody<T, Mode, Keys, Input> = Mode extends [
  infer K extends keyof Prototype,
]
  ? "contentType" extends keyof Input
    ? never
    : K extends RequiredJsonMethods<T> & Keys
      ? | Extract<T, NonObject | null | undefined>
        | (BoundedObject<T> &
            JsonObjectBody &
            (K extends "valueOf" ? unknown : { valueOf?: () => object }) &
            DeclaredField<
              K,
              never,
              | Record<K, void>
              | Record<K, globalThis.Symbol | Callable | { toJSON?: unknown }>
            > &
            ForbiddenFields<Exclude<Keys, K | symbol> & PropertyKey>)
      : never
  : never;

type CheckedBody<
  Model,
  Supplied,
  Input,
  Mode,
  Keys,
  Original,
  Invalid =
    | InvalidBody<Input>
    | (Mode extends "range" ? never : Blob)
    | (Mode extends "form" | "range" ? never : URLSearchParams)
    | (Mode extends JsonMode ? never : null | readonly unknown[]),
  Native = Extract<Transport, Model>,
  Checks = JsonChecks<Model, Mode>,
> =
  | (Mode extends DictionaryRule
      ? unknown extends Supplied
        ? Supplied & Model
        : DictionaryBody<Model, SubmittedDictionary<Original, Supplied>, Mode>
      : never)
  | (([Native | Checks] extends [never]
      ? Model
      : | ([Checks] extends [never]
            ? BoundedObject<Model> & JsonObjectBody
            : never)
        | ForwardedBody<Model, Mode, Keys, Input>
        | ClosedJsonInterface<Model, FieldAt<Original, "body">, Mode, Keys>
        | (unknown extends Supplied
            ? Supplied & Model
            : | BoundedJson<Model, Mode>
              | ([Native] extends [never]
                  ? JsonBody<Model, Supplied, Mode, Keys, Original>
                  : [Extract<Supplied, Invalid & Model>] extends [never]
                    ? Mode extends JsonMode
                      ? JsonBody<Model, Supplied, Mode, Keys, Original>
                      : Model
                    : never))) &
      (Mode extends PropertyChoice
        ? [InvalidChoices<FieldAt<Original, "body">, Mode>] extends [never]
          ? unknown
          : never
        : Mode extends IntegerDictionary
          ? string extends Keys
            ? unknown
            : [FractionalValues<FieldAt<Original, "body">, Mode>] extends [
                  never,
                ]
              ? unknown
              : never
          : unknown));

// An index signature on a constituent of a closed model does not allow
// extra literal keys that disappeared from the inferred body.
type BodyFields<T, Keys = string, Mode = unknown> = T extends NonObject
  ? never
  : string extends Exclude<keyof T, Keys>
    ? AllowedNames<T, Mode>
    : FieldNames<T>;

// An array's number index absorbs numeric keys from other union members.
// Recover them from the original objects without requiring an index signature.
type BodyKeyNames<Keys, Original> = keyof (readonly unknown[]) extends Keys
  ? (Keys & string) | BodyFields<FieldAt<Original, "body">>
  : `${Keys & (string | number)}`;

// Inferring a common body from {body: A} | {body: A & B} can drop B.
// Infer the keys separately and check the ones the common body lost.
type CheckedBodyKeys<
  Model,
  Supplied,
  Keys extends PropertyKey,
  Mode = unknown,
  Original = unknown,
> = [Keys] extends [never]
  ? unknown
  : | Extract<Model, NonObject>
    // Match an empty tuple before inferring keys from the object branches.
    | Extract<[], Model>
    | null
    | undefined
    | (PropertyKey extends Keys
        ? object & {
            [K in Keys]?: K extends keyof Supplied ? Supplied[K] : unknown;
          }
        : Mode extends DictionaryRule
          ? unknown
          : ForbiddenFields<
              Exclude<
                BodyKeyNames<Keys, Original>,
                BodyFields<Model, Keys, Mode> | BodyFields<Supplied>
              >
            >);

type RequiredJsonNames<T> = T extends object
  ? keyof {
      [K in keyof T as Partial<Pick<T, K>> extends Pick<T, K> ? never : K]: K;
    }
  : never;

// Only relax a key that selects another alternative. A read-only key
// excluded from the entire request still has its original model type.
type OmissibleJsonKey<T, K extends keyof T, Names> = [K, undefined] extends [
  Names & (string | number),
  T[K],
]
  ? [Required<T>[K]] extends [never]
    ? K
    : string extends keyof T
      ? never
      : K
  : never;

type OmissibleJsonKeys<T, Names> = keyof {
  [K in keyof T as OmissibleJsonKey<T, K, Names>]: K;
};

// Preserve intersections on open models. A mapped copy can turn an open
// object with optional fields into a weak type with no shared keys.
type JsonRequestModel<
  T,
  Names = RequiredJsonNames<Exclude<T, NonJsonObject>>,
> = T extends object
  ? T extends NonJsonObject
    ? T
    : [OmissibleJsonKeys<T, Names>] extends [never]
      ? T
      : ObjectBase<T> & {
          [K in keyof T]: [OmissibleJsonKey<T, K, Names>] extends [never]
            ? T[K]
            : T[K] | undefined;
        }
  : T;

/** @public */
export type CheckedRequest<
  Input,
  Supplied,
  Rule = "json",
  Keys extends PropertyKey = never,
  Original = unknown,
  Mode = BaseMode<Rule>,
> = (PropertyKey extends Keys ? Original : unknown) & {
  [K in keyof Input]: K extends "body"
    ? CheckedBody<
        RequestFields<
          Mode extends JsonMode ? JsonRequestModel<Input[K]> : Input[K]
        >,
        Supplied,
        Input,
        Mode,
        JsonKeys<Keys, FieldAt<Original, "body">>,
        Original
      > &
        CheckedBodyKeys<Input[K], Supplied, Keys, Mode, Original> &
        CheckIntegers<
          FieldAt<Original, "body">,
          Rule,
          Supplied | NoInfer<Input[K]>
        >
    : Input[K];
};

// Check the submitted keys once. Mapping the entire model for each arm
// would visit every other alternative's excluded fields.
type WithoutUndefined<S> = {
  [
    K in keyof S as [K, S[K]] extends [string | number, undefined] ? never : K
  ]: S[K];
};

type ScalarChoiceBody<
  Model,
  Supplied,
  Keys extends PropertyKey,
  Original,
  Body = SubmittedDictionary<Original, Supplied>,
  Names = FieldNames<NonNullable<Model>>,
  Extra extends PropertyKey =
    | OtherKeys<Supplied, Model, Names>
    | Exclude<BodyKeyNames<Keys, Original>, Names>,
> = (unknown extends Supplied
  ? Supplied & Model
  : (Model | ([WithoutUndefined<Body>] extends [Model] ? Body : never)) &
      ([Extract<Supplied | Body, NonJsonObject>] extends [never]
        ? unknown
        : NonCallableObject) &
      ([Extra] extends [never] ? unknown : ForbiddenFields<Extra>)) &
  (PropertyKey extends Keys
    ? object & {
        [K in Keys]?: K extends keyof Supplied ? Supplied[K] : unknown;
      }
    : unknown);

/** @public */
export type CheckedChoiceRequest<
  Input,
  Supplied,
  Integers extends string[],
  Keys extends PropertyKey,
  Original,
> = (PropertyKey extends Keys ? Original : unknown) & {
  [K in keyof Input]: K extends "body"
    ? ScalarChoiceBody<Input[K], Supplied, Keys, Original> &
        CheckIntegers<
          FieldAt<Original, "body">,
          { mode: "json"; integerFields: Integers }
        >
    : Input[K];
};

// Inferring only the body of a stored request union can select the first
// alternative. Capture the request before looking at its JSON fields.
/** @public */
export type CheckedJsonRequest<
  Input,
  Submitted,
  Original,
  Mode = "json",
> = (unknown extends Original ? Original : unknown) &
  CheckedRequest<Input, Submitted, Mode, never, Original>;

// An array that collapsed to never can make the request look identical
// to Input. Keep the submitted request as an inference candidate too.
/** @public */
export type ArrayRequest<Input, Submitted> = unknown extends Submitted
  ? Submitted & (Input | NoInfer<Input>)
  : Input;

type ArrayModel<Submitted, Input> = [Input] extends [{ contentType: unknown }]
  ? Extract<Input, { contentType: FieldAt<Submitted, "contentType"> }>
  : Input;

type AllowedArrays<Input, Body = FieldAt<Input, "body">> = unknown extends Body
  ? unknown
  : Extract<Body, readonly unknown[]>;

type ArrayMethods =
  | keyof Prototype
  | Exclude<keyof unknown[], number | "length">;

// A conflicting method such as toString: undefined reduces an array
// intersection to never. TypeScript preserves its elements when the
// conflicting property is explicitly declared as never.
type ArrayMatch<Actual, Allowed> = Actual extends Allowed
  ? [Actual & Record<ArrayMethods, never>] extends [Allowed]
    ? unknown[]
    : object
  : unknown[];

type SubmittedArray<T, Input> = T extends { body: infer Body }
  ? ArrayMatch<Body, AllowedArrays<ArrayModel<T, Input>>>
  : unknown[];

// Check the argument tuple, since a body reduced to never is assignable to
// any field type. Only an array remainder admits numeric indices.
/** @public */
export type CheckedArrayArguments<
  Submitted,
  Input,
  Args extends unknown[] = [call?: CallOptions | undefined],
  Indices = keyof SubmittedArray<Submitted, Input>,
> = unknown extends Submitted
  ? Args
  : [Indices & number] extends [never]
    ? Args & { length: Indices }
    : Args;

// A dictionary on a different media type can widen the inferred keys
// to string. Recover the keys of just this media type from the original.
type MediaKeys<Inferred extends PropertyKey, Body, Original> =
  string extends Exclude<Inferred, BodyFields<Body>>
    ? MemberKeys<Exclude<Original, NonObject>>
    : keyof string extends Inferred
      ? Inferred & string
      : Inferred;

// A closed model can include the implicit Blob arm in its generic bound.
// Keep the detailed check for required values and for branded scalars,
// which also satisfy object but have a valueOf key.
type BoundedRangeJson<
  Body,
  Mode,
  Keys,
  Names = Mode extends string[] ? Mode[number] : MemberKeys<Body>,
> = [JsonChecks<Body, Mode>] extends [never]
  ? BoundedObject<Body> & NonCallableObject & { append?: never }
  : Mode extends { nested: unknown }
    ? Extract<Body, readonly unknown[]> & NonCallableObject & { append?: never }
    : [RequiredJsonKeys<Body> | Extract<"valueOf", Keys>] extends [never]
      ? [Keys, Names] extends [Names | keyof Blob | symbol, Keys]
        ? | (BoundedObject<Body> &
              NonCallableObject & { append?: never; [Symbol.iterator]?: never })
          | Extract<Body, null>
        : never
      : never;

type RangeJsonBody<
  Input,
  Supplied,
  Mode,
  Keys extends PropertyKey,
  Original,
  Body = JsonRequestModel<FieldAt<Input, "body">>,
  // A mapped request can infer only the implicit Blob arm of a range.
  // Retain the other submitted bodies when filtering invalid values.
  Values = Original | ([Supplied] extends [never] ? Body : Supplied),
> = (
  | Exclude<Values, InvalidBody<Input> | URLSearchParams>
  | BoundedRangeJson<Body, Mode, Keys>
  | (Mode extends { nested: "json" }
      ? Exclude<Body, NonObject | null | undefined>
      : never)
) &
  ([JsonChecks<Body, Mode>] extends [never]
    ? Body
    : | (Blob & Body)
      | (JsonBody<Body, Exclude<Supplied, Blob>, Mode, Keys> &
          CheckedBodyKeys<Body, Supplied, Keys, Mode>));

// Resolve a media alternative before using it to contextually type an
// inline toJSON method. Its return type can decide whether the body is valid.
// Keep bounded bodies on the same request so a union of media names
// can still select the object and array alternatives together.
type JsonSelection<Input, Checked, Additional, Guard> = Checked extends {
  body: infer Body;
}
  ? {
      [K in keyof Input]: K extends "body"
        ? Guard & (Body | Additional)
        : Input[K];
    }
  : Checked;

// A spread can keep a generic union on the request instead of on its body.
// Preserve its array bound only when the entire request selects one media type.
type BoundedArrayRequest<Input, Submitted, Body> = [Submitted] extends [
  { contentType: FieldAt<Input, "contentType"> },
]
  ? Body extends readonly unknown[]
    ? Input & {
        body: Body &
          NonCallableObject & {
            append?: never;
            length: keyof SubmittedArray<Submitted, Input>;
          };
      }
    : never
  : never;

type SelectedRequest<
  Input,
  Submitted,
  Name extends string,
  Selection,
  Inferred extends PropertyKey,
  Original,
  Rule = Selection extends [infer Kind, unknown] ? Kind : Selection,
  Bound = Selection extends [unknown, infer B] ? B : "json",
  Mode = BaseMode<Bound>,
  Supplied = SubmittedBody<Submitted, Name>,
  Json = Mode extends { nested: unknown }
    ? NestedBody<Submitted, Name> | Original
    : [RequiredJsonKeys<FieldAt<Input, "body">>] extends [never]
      ? Supplied
      : Supplied | Original,
  Keys extends PropertyKey = Mode extends ClosedJson | DictionaryRule
    ? JsonKeys<MediaKeys<Inferred, FieldAt<Input, "body">, Original>, Original>
    : never,
  Guard = CheckIntegers<
    [Original] extends [never] ? Supplied : Original,
    Bound
  >,
  Bounded = BoundedJson<FieldAt<Input, "body">, Mode>,
> =
  MediaEssence<Name> extends JsonMedia
    ? | BoundedArrayRequest<Input, Submitted, Bounded>
      | (Mode extends DictionaryRule
          ? JsonSelection<
              Input,
              CheckedRequest<Input, Json, Mode, Keys, { body: Original }>,
              Rule extends "range" ? Blob & FieldAt<Input, "body"> : Bounded,
              Guard
            >
          : Rule extends "range"
            ? JsonSelection<
                Input,
                { body: RangeJsonBody<Input, Json, Mode, Keys, Original> },
                | Bounded
                | ([Bounded] extends [never]
                    ? never
                    : Blob & FieldAt<Input, "body">),
                Guard
              >
            : JsonSelection<
                Input,
                CheckedRequest<Input, Json, Mode, Keys>,
                Bounded,
                Guard
              >)
    : MediaEssence<Name> extends "application/x-www-form-urlencoded"
      ? Rule extends "range"
        ? CheckedRequest<Input, Supplied, "range">
        : CheckedRequest<
            Input,
            Supplied,
            Rule extends "open" ? "form" : "fields"
          >
      : Input;

// Capture the whole request before selecting each media alternative.
// Inferring a shared body loses which branch supplied an encoded value.
type SubmittedBody<Submitted, Name> = Submitted extends {
  contentType: infer Type;
  body: infer Body;
}
  ? Name extends Type
    ? Body
    : never
  : never;

// Keep a generic request's constraint on its body while discarding requests
// for other media types. Inferring the body separately can lose that constraint.
type OtherRequests<S, Name> = S extends {
  contentType: infer Type;
  body: unknown;
}
  ? Name extends Type
    ? never
    : S
  : S;

type NestedBody<
  S,
  Name,
  Selected = Exclude<S, OtherRequests<S, Name>>,
> = Selected["body" & keyof Selected];

type MatchesForm<Type extends string, Rule> = Rule extends MediaChoice[]
  ? RequestContent<Type, Rule>["body"]
  : Type extends Rule
    ? true
    : false;

/** @public */
export type SubmittedField<
  Submitted,
  Rule extends string | MediaChoice[],
  Key extends string,
  Fallback,
> = unknown extends Submitted
  ? Fallback
  : Submitted extends {
        contentType: infer Type extends string;
        body: infer Body;
      }
    ? true extends MatchesForm<Type, Rule>
      ? Body extends { [K in Key]?: infer Value }
        ? Value
        : never
      : never
    : never;

// Infer dictionary values separately so their index signatures do not
// erase the finite keys of another body during generic forwarding.
type InferRequestFields<T, Closed, Keys extends PropertyKey, Bodies> = [
  Closed,
] extends [never]
  ? T
  : { [K in keyof T]: T[K] } & {
      body?:
        | CheckedBodyKeys<Bodies, Bodies, Keys>
        | Record<
            string,
            Bodies extends Record<string, infer Value> ? Value : unknown
          >;
    };

// The mapped view may miss every member of a stored union. Continue
// checking when the original request was inferred independently.
type RequestView<Supplied, Original> = unknown extends Supplied
  ? NoInfer<Original>
  : Supplied;

/** @public */
export type CheckedMediaRequest<
  Input,
  Supplied,
  OpenForms = never,
  Closed = unknown,
  Keys extends PropertyKey = never,
  Original = unknown,
> =
  unknown extends RequestView<Supplied, Original>
    ? InferRequestFields<
        Supplied,
        Extract<Closed[keyof Closed], KeyedMode>,
        Keys,
        FieldAt<Input, "body">
      > &
        Original &
        Input
    : Input extends { contentType: infer Name extends string }
      ? SelectedRequest<
          Input,
          Supplied,
          Name,
          Name extends OpenForms
            ? "open"
            : Name extends keyof Closed
              ? ["checked", Closed[Name]]
              : "checked",
          Keys,
          SubmittedBody<Original, Name>
        >
      : Input;

/** @public */
export type CheckedRangeRequest<
  Input,
  Supplied,
  Rules extends MediaChoice[],
  Implicit extends number[] = [],
  Keys extends PropertyKey = never,
  Original = unknown,
> =
  unknown extends RequestView<Supplied, Original>
    ? InferRequestFields<
        Supplied,
        Extract<Rules[number][1], [string, KeyedMode]>,
        Keys,
        FieldAt<Input, "body"> | string | unknown[]
      > &
        Original &
        Input
    : Input extends { contentType: infer Name extends string }
      ? SelectedRequest<
          Input,
          Supplied,
          Name,
          RequestContent<Name, Rules, Implicit>["body"],
          Keys,
          SubmittedBody<Original, Name>
        >
      : Input;

type RangeBody<Mime extends string, Body, Binary> = Mime extends JsonMedia
  ? Body
  : Mime extends "application/x-www-form-urlencoded"
    ? TextValue<Body, Blob | URLSearchParams> | FormFields<FormQuery<Body>>
    : Mime extends "multipart/form-data"
      ? unknown extends Body
        ? Blob
        : Extract<Body, Blob>
      : TextValue<BinaryMime<Mime> extends true ? Binary : Body, Blob>;

type MatchedContent<
  Name extends string,
  Choices extends MediaChoice[],
  Attributes,
> = Choices extends [
  infer First extends MediaChoice,
  ...infer Rest extends MediaChoice[],
]
  ? MediaEssence<First[0]> extends MatchingRanges<MediaEssence<Name>>
    ? Attributes extends MediaAttributes<First[0]>
      ? { contentType: Name } & { body: First[1] }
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
    : MediaEssence<Name> extends JsonMedia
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
> = Name extends `${string}/${string}`
  ? ConcreteContent<Name, Choices, Implicit>
  : never;

type FetchChoice<
  Name extends string,
  Choice extends MediaChoice,
  Body = Choice extends [
    type: string,
    body: unknown,
    binary: unknown,
    excluded: MediaEssence<Name>,
  ]
    ? never
    : Choice extends [
          type: string,
          body: infer Value,
          binary: infer Binary,
          ...rest: unknown[],
        ]
      ? RangeBody<MediaEssence<Name>, Value, Binary>
      : Choice[1],
> = [
  Choice[0],
  MediaAttributes<Name> extends { charset: infer Charset }
    ? Charset extends "utf-8"
      ? Body
      : unknown extends Body
        ? Choice extends [string, unknown, unknown, ...unknown[]]
          ? Blob
          : never
        : Extract<Body, Blob>
    : Body,
];

// Distribute over the concrete name first, so stored unions keep each
// body with its media type.
/** @public */
export type FetchContent<
  Name extends string,
  Choices extends MediaChoice[],
  Implicit extends number[] = [],
> = Name extends `${string}/${string}`
  ? ConcreteContent<
      Name,
      { [K in keyof Choices]: FetchChoice<Name, Choices[K]> },
      Implicit
    >
  : never;
