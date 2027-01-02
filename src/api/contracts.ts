export type Source =
  | { kind: "file"; path: string }
  | { kind: "url"; url: string }
  | { kind: "document"; value: unknown; baseUri?: string };

export interface SourceAccess {
  readonly signal?: AbortSignal;
  readonly headers?: HeadersInit;
  readonly origins?: readonly string[];
  readonly roots?: readonly string[];
}

export type EnumStyle = "const" | "enum" | "const-enum" | "union";

export interface GenerateOptions {
  readonly source: Source;
  readonly client?: boolean;
  /** Override the validation plugin. Defaults to no schema validation. */
  readonly validation?: "none" | "zod";
  readonly enumStyle?: EnumStyle;
  readonly references?: "document" | "same-source" | "allow-list";
  readonly plugins?: readonly Plugin[];
}

export type SourceLocation = Readonly<{ uri: string; pointer: string }>;

export type Diagnostic = Readonly<{
  code: string;
  severity: "error" | "warning";
  message: string;
  source?: SourceLocation;
}>;

export type GeneratedFile = Readonly<{ path: string; content: string }>;

export interface Success {
  readonly ok: true;
  readonly files: readonly GeneratedFile[];
  readonly diagnostics: readonly Diagnostic[];
}

export type Generation =
  | Success
  | { readonly ok: false; readonly diagnostics: readonly Diagnostic[] };

export type WriteOptions = Readonly<{ directory: string; clean?: boolean }>;

/** Options for `sta generate`. The CLI can supply the source and output directory. */
export interface CliConfig extends Partial<GenerateOptions> {
  readonly access?: SourceAccess;
  readonly output?: Partial<WriteOptions>;
}

export type WriteReport = Readonly<{
  written: readonly string[];
  removed: readonly string[];
}>;

export type ExtensionValue =
  | string
  | number
  | boolean
  | null
  | readonly ExtensionValue[]
  | { readonly [key: string]: ExtensionValue };

export type TagView = Readonly<{
  name: string;
  parent?: string;
  kind?: string;
  summary?: string;
  description?: string;
}>;

export interface OperationView {
  readonly serverName?: string;
  readonly tagDefinitions: Readonly<Record<string, TagView>>;
  readonly source: SourceLocation;
  /** Fixed field name or the original, case-sensitive additional method. */
  readonly method: string;
  /** Exact HTTP spelling for this operation. Change method to transform it. */
  readonly wireMethod: string;
  readonly path: string;
  readonly operationId?: string;
  readonly deprecated: boolean;
  readonly extensions: Readonly<Record<string, ExtensionValue>>;
  readonly tags: readonly string[];
  readonly parameters: readonly {
    readonly name: string;
    readonly in: "path" | "query" | "querystring" | "header" | "cookie";
    readonly required: boolean;
    readonly encoding?: "json";
  }[];
}

type EditableField = "method" | "path" | "tags" | "parameters";

export type OperationPatch = Partial<Pick<OperationView, EditableField>> & {
  readonly operationId?: string | null;
} & {
  readonly [
    Key in Exclude<keyof OperationView, EditableField | "operationId">
  ]?: never;
};

export type SymbolView = Readonly<{
  suggested: string;
  role: "model" | "group" | "method" | "input" | "result" | "enum-key";
  source: SourceLocation;
}>;

export type EnumView = Readonly<{
  name: string;
  source: SourceLocation;
  direction: "input" | "output" | "both";
  /** True for an enum extracted from a property, parameter or other inline schema. */
  inline: boolean;
  suggested: EnumStyle;
}>;

export type SchemaView = Readonly<{
  schema: Readonly<Record<string, ExtensionValue>>;
  direction: "input" | "output";
  source: SourceLocation;
}>;

/** Selective adjustments to standalone contracts. The original document stays intact. */
export type SchemaProjection = Readonly<
  | {
      /** Require literal tags on discriminator alternatives of oneOf and anyOf. */
      discriminator: "tagged";
      omitUndeclaredRequired?: readonly string[];
    }
  | {
      discriminator?: "tagged";
      /** Omit only named required keys that have no field declaration or constraint. */
      omitUndeclaredRequired: readonly string[];
    }
>;

export type ScalarView = SchemaView &
  Readonly<{
    /** TypeScript type selected before applying plugins. */
    defaultType: ScalarType;
    /** Whether the generator also emits a Fetch client. */
    client: boolean;
    type: string;
    format?: string;
  }>;

type ScalarType =
  | "string"
  | "number"
  | "bigint"
  | "boolean"
  | "unknown"
  | "Blob";

export type ScalarMapping =
  | ScalarType
  | Readonly<{ from: string; name: string }>;

type StyleView = Readonly<{
  style?: string;
  explode?: boolean;
  itemStyles?: readonly string[];
  allowReserved?: boolean;
}>;

type FieldView = StyleView | "json" | "text";

type ParameterContract = OperationView["parameters"][number] &
  Readonly<{
    description?: string;
    type: string;
    serialization: StyleView &
      Readonly<{
        encoding: "json" | "text" | "style" | "flat" | "deepObject" | "form";
        cookieStyle?: "form" | "cookie";
        urlEncoded?: Readonly<
          Record<string, FieldView | Readonly<{ item: FieldView }>>
        >;
      }>;
  }>;

type ContentView = readonly Readonly<{
  contentType: string;
  /** TypeScript expression using the Contracts namespace. */
  type: string;
}>[];

export interface OperationContract extends OperationView {
  readonly groupName: string;
  readonly methodName: string;
  readonly inputTypeName: string;
  readonly resultTypeName: string;
  /** The input alias requires a concrete media type argument. */
  readonly ranged: boolean;
  readonly summary?: string;
  readonly description?: string;
  readonly server?: string;
  readonly security: readonly Readonly<Record<string, readonly string[]>>[];
  readonly parameters: readonly ParameterContract[];
  readonly requestBody?: Readonly<{
    required: boolean;
    description?: string;
    content: ContentView;
  }>;
  readonly responses: readonly Readonly<{
    status: string;
    summary?: string;
    description?: string;
    content: ContentView;
  }>[];
}

export type ModelView = Readonly<{
  /** Actual style after applying plugin choices and TypeScript limitations. */
  enumStyle?: EnumStyle;
  name: string;
  direction: "input" | "output" | "both";
  source: SourceLocation;
  /** Original schema at this location. References are preserved. */
  schema?: ExtensionValue;
}>;

export type ProgramView = Readonly<{
  tagDefinitions: OperationView["tagDefinitions"];
  operations: readonly OperationContract[];
  models: readonly ModelView[];
  names: readonly string[];
  files: readonly GeneratedFile[];
}>;

export interface Plugin {
  readonly name: string;
  /** Select the schema validator to emit with the Fetch client. */
  selectValidation?(): "zod" | "none" | undefined;
  transformOperation?(operation: OperationView): OperationPatch | null;
  /** Replace a standalone type including nullability, or adjust its projection. */
  mapSchema?(
    view: SchemaView
  ): ScalarMapping | "object" | SchemaProjection | undefined;
  mapScalar?(scalar: ScalarView): ScalarMapping | undefined;
  selectEnumStyle?(view: EnumView): EnumStyle | undefined;
  proposeName?(symbol: SymbolView): string | undefined;
  emitExtra?(program: ProgramView): readonly GeneratedFile[];
}
