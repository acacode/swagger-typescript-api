import type { JSONType } from "zod";

import type {
  Diagnostic,
  SourceLocation,
  GenerateOptions,
  OperationView,
} from "./api/contracts.ts";
import type { Dialect } from "./dialects/positions.ts";
import type {
  ExclusiveFields,
  FormEncodings,
  ParameterDescriptor,
  SecurityRequirement,
  SecurityScheme,
  SequenceFormat,
} from "./runtime/types.ts";

export type JsonValue = JSONType;

export type Raw = Record<string, JsonValue>;

export type Direction = "input" | "output";

export type Options = Required<Omit<GenerateOptions, "validation">> &
  Pick<GenerateOptions, "validation">;

export interface NodeRef {
  readonly id: string;
  readonly location: SourceLocation;
  readonly value: JsonValue | undefined;
}

export interface Graph {
  readonly root: NodeRef;
  readonly dialect: Dialect;
  child(node: NodeRef, ...path: (string | number)[]): NodeRef;
  resolve(node: NodeRef, ref: string, section?: string): NodeRef;
}

export type Report = (diagnostic: Diagnostic) => void;

// A plugin or an accessor can throw a value whose message or string
// conversion also throws. Keep that secondary error out of the public API.
export function errorMessage(cause: unknown, fallback = "Unknown error") {
  try {
    const message: unknown =
      cause instanceof Error ? cause.message : (cause ?? fallback);

    return String(message);
  } catch {
    return fallback;
  }
}

export class GenerationError extends Error {
  readonly code: string;
  readonly source: SourceLocation | undefined;

  constructor(code: string, message: string, source?: SourceLocation) {
    super(message);
    this.name = "GenerationError";
    this.code = code;
    this.source = source;
  }
}

export type Parameter = ParameterDescriptor & {
  schema: NodeRef;
  description?: string;
};

type BinaryMedia = Readonly<{ kind: "binary"; schema: NodeRef }>;

export type Media = Readonly<
  { type: string } & ExclusiveFields<
    | {
        kind: "value";
        schema?: NodeRef;
        binaryVariant?: BinaryMedia & { type: string };
      }
    | { kind: "yaml"; schema: NodeRef }
    | BinaryMedia
    | { kind: "events"; events: "text"; schema?: NodeRef }
    | { kind: "events"; events: "json"; schema: NodeRef }
    | {
        kind: "sequence";
        sequence: SequenceFormat;
        schema?: NodeRef;
        itemSchema?: NodeRef;
      }
    | { kind: "multipart"; schema: NodeRef; encoding?: NodeRef }
    | {
        kind: "multipart";
        entry: NodeRef;
        encoding: NodeRef;
        schema?: NodeRef;
        itemSchema?: NodeRef;
      }
    | { kind: "urlEncodedRequest"; schema?: NodeRef; urlEncoded: FormEncodings }
    | { kind: "urlEncodedResponse"; schema: NodeRef; encoding: NodeRef }
  >
>;

export type MultipartMedia = Extract<Media, { kind: "multipart" }>;

export type InputMedia = Exclude<
  Media,
  { kind: "events" | "urlEncodedResponse" }
>;

export type OutputMedia = Exclude<Media, { kind: "urlEncodedRequest" }>;

export interface ResponseInfo {
  status: string;
  summary?: string;
  description?: string;
  content: OutputMedia[];
  links?: string[];
}

export interface Operation {
  source: SourceLocation;
  method: string;
  wireMethod: string;
  path: string;
  operationId?: string;
  tags: string[];
  summary?: string;
  description?: string;
  deprecated: boolean;
  extensions: OperationView["extensions"];
  server?: string;
  serverName?: string;
  parameters: Parameter[];
  body?: { required: boolean; content: InputMedia[]; description?: string };
  responses: ResponseInfo[];
  security: SecurityRequirement[];
  securitySchemes?: Readonly<Record<string, SecurityScheme>>;
}

export interface ApiModel {
  graph: Graph;
  tagDefinitions: OperationView["tagDefinitions"];
  schemas: Map<string, NodeRef>;
  operations: Operation[];
}

export type { OperationDescriptor } from "./runtime/types.ts";
