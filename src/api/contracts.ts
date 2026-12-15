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

export interface GenerateOptions {
  readonly source: Source;
  readonly client?: boolean;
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

export interface TagView {
  readonly name: string;
  readonly parent?: string;
  readonly kind?: string;
  readonly summary?: string;
  readonly description?: string;
}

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

export interface SymbolView {
  readonly suggested: string;
  readonly role: "model" | "group" | "method" | "input" | "result" | "enum-key";
  readonly source: SourceLocation;
}

export interface ScalarView {
  readonly type: string;
  readonly format?: string;
  readonly direction: "input" | "output";
  readonly source: SourceLocation;
}

/** @public */
export type ScalarMapping =
  | "string"
  | "number"
  | "bigint"
  | "boolean"
  | "unknown"
  | Readonly<{ from: string; name: string }>;

/** @public */
export interface ProgramView {
  readonly tagDefinitions: OperationView["tagDefinitions"];
  readonly operations: readonly OperationView[];
  readonly names: readonly string[];
  readonly files: readonly GeneratedFile[];
}

export interface Plugin {
  readonly name: string;
  transformOperation?(operation: OperationView): OperationPatch | null;
  mapScalar?(scalar: ScalarView): ScalarMapping | undefined;
  proposeName?(symbol: SymbolView): string | undefined;
  emitExtra?(program: ProgramView): readonly GeneratedFile[];
}
