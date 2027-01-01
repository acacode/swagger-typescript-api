import * as ts from "typescript/ast";

import type { GeneratedFile, OperationContract } from "../api/contracts.ts";
import { proposeName, selectValidation } from "../api/plugins.ts";
import type { StringOverlap } from "../compiler/emit.ts";
import { emitImports, scalarLiteral } from "../compiler/emit.ts";
import { bindSchemas, collectSchemas, emitSchemas } from "../compiler/index.ts";
import { RuntimeRef } from "../compiler/validators.ts";
import { isBoolean, isNumber, isString } from "../input/values.ts";
import type { ApiModel, Operation, Options, Report } from "../ir.ts";
import * as compilerApi from "../typescript.ts";
import { groupOperations } from "./names.ts";
import { compileOperation, withReachableResponseMedia } from "./operations.ts";
import type { JsonField, MemberField, RequestGuard } from "./operations.ts";
import { modelViews, operationContract } from "./plugin-views.ts";
import { contractTypes, loadRuntime } from "./resource.ts";

const { print } = compilerApi;

type Metadata =
  | RuntimeRef
  | string
  | number
  | boolean
  | readonly Metadata[]
  | { readonly [name: string]: Metadata | undefined };

const literal = (value: Metadata): ts.Expression => {
  const f = compilerApi.factory;

  if (value instanceof RuntimeRef) {
    return f.createPropertyAccessExpression(
      f.createIdentifier("runtime"),
      undefined,
      f.createIdentifier(value.name),
      ts.NodeFlags.None
    );
  }

  if (isBoolean(value)) {
    return value ? f.createTrue() : f.createFalse();
  }

  if (isString(value) || isNumber(value)) {
    return scalarLiteral(value);
  }

  if (Array.isArray(value)) {
    return f.createArrayLiteralExpression(value.map(literal));
  }

  const fields = Object.entries(value).flatMap(([name, item]) => {
    if (item === undefined) {
      return [];
    }

    const key = f.createStringLiteral(name);

    return [
      f.createPropertyAssignment(
        name === "__proto__" ? f.createComputedPropertyName(key) : key,
        literal(item)
      ),
    ];
  });

  return f.createObjectLiteralExpression(fields);
};

interface Method {
  method: string;
  input: string;
  result: string;
  required: boolean;
  ranged: boolean;
  jsonArray: boolean;
  integerItems: string | undefined;
  guard: RequestGuard | undefined;
  overlap: StringOverlap | undefined;
  members: MemberField[];
  jsonFields: JsonField[];
  inferred: string[];
  comment: string;
  descriptor: Metadata;
}

interface Group {
  name: string;
  path: string;
  factory: string;
  methods: Method[];
}

function optionalChoice({ guard, required }: Method) {
  return (
    !required &&
    guard !== undefined &&
    (guard.name !== "CheckedRequest" || guard.inferKeys)
  );
}

function optionalInput(method: Method) {
  if (method.required) {
    return false;
  }

  const fields = method.members.length + method.jsonFields.length;

  return (
    method.ranged || fields > 0 || method.jsonArray || optionalChoice(method)
  );
}

function argumentKeys(guard: RequestGuard | undefined) {
  if (guard?.name === "CheckedJsonRequest") {
    return ", Original";
  }

  return guard?.name === "CheckedRequest" ||
    guard?.name === "CheckedChoiceRequest"
    ? ", Keys"
    : "";
}

function arraySource({ jsonArray, guard }: Method) {
  if (!jsonArray) {
    return null;
  }

  if (guard?.inferKeys === true || guard?.name === "CheckedJsonRequest") {
    return "Original";
  }

  return guard && guard.name !== "CheckedRequest" ? "Submitted" : "ArrayInput";
}

function arrayCheck({ integerItems }: Method) {
  return integerItems === undefined
    ? "CheckedArrayArguments"
    : "CheckedIntegerArrayArguments";
}

function captureArrayUnion(method: Method) {
  return (
    !method.required &&
    method.integerItems !== undefined &&
    arraySource(method) === "ArrayInput"
  );
}

function methodArguments(method: Method, request: string, model: string) {
  const source = arraySource(method);

  const submitted = captureArrayUnion(method)
    ? "runtime.ArraySubmission<ArrayInput, Whole>"
    : source;

  const items = method.integerItems === undefined ? [] : [method.integerItems];

  const check = (...args: string[]) =>
    `runtime.${arrayCheck(method)}<${[submitted, model, ...items, ...args].join(", ")}>`;

  if (optionalChoice(method)) {
    const args = `RequestArguments<${request}${argumentKeys(method.guard)}>`;

    return `(...[input, call]: ${source ? check(args) : args})`;
  }

  const optional = optionalInput(method);
  const fallback = optional || method.required ? "" : " = {}";
  const call = source ? `...[call]: ${check()}` : "call?: runtime.CallOptions";

  return `(input${optional ? "?" : ""}: ${request}${fallback}, ${call})`;
}

function inputModifier({ guard, integerItems }: Method) {
  return guard?.preserveLiterals === true || integerItems !== undefined
    ? "const "
    : "";
}

function stringCheck({ name, duplicate }: StringOverlap) {
  const key = JSON.stringify(name);

  const excluded = isString(duplicate)
    ? `\`\${${JSON.stringify(duplicate)}}\${string}\``
    : duplicate.map((value) => JSON.stringify(value)).join(" | ");

  return `{body: {${key}: Value} & {${key}: SingleMatch<Value, ${excluded}>}}`;
}

const typeList = (types: string[]) =>
  types.length ? `<${types.join(", ")}>` : "";

function methodSignature(method: Method) {
  const { ranged, input, inferred, guard } = method;

  const parameters = ranged
    ? ["const M extends string", ...inferred.map((name) => `${name} = unknown`)]
    : [...inferred];

  const supplied = inferred.map((name, index) => {
    const field = guard?.fields?.get(index);

    return field
      ? `runtime.SubmittedField<Submitted, ${JSON.stringify(field.matches ?? field.type)}, ${JSON.stringify(field.name)}, ${name}>`
      : name;
  });

  const types = ranged ? ["NoInfer<M>", ...supplied] : supplied;

  const modifier = inputModifier(method);
  const model = `Contracts.${input}${typeList(types)}`;
  let request = model;

  if (guard) {
    parameters.push(`${modifier}Submitted = unknown`);
    const values = [...guard.args];

    if (guard.inferKeys) {
      parameters.push(
        "Keys extends PropertyKey = never",
        `${modifier}Original = unknown`
      );
      values.push("Keys", "Original");
    } else if (guard.name === "CheckedJsonRequest") {
      parameters.push(`${modifier}Original = unknown`);
      values.unshift("Original");
    }

    if (guard.inferInteger === true) {
      values.push("Numeric");
    }

    request = `runtime.${guard.name}<${[request, "Submitted", ...values].join(", ")}>`;
  }

  if (method.members.length) {
    parameters.push("Members = unknown");

    const fields = method.members
      .map((field) => JSON.stringify(field))
      .join(" | ");

    request = `runtime.CheckedMembers<${request}, Members, ${fields}${guard ? ", Submitted" : ""}>`;
  }

  if (method.jsonFields.length) {
    parameters.push("const Values = unknown");

    const fields = method.jsonFields
      .map((key) => JSON.stringify(key))
      .join(" | ");

    const values = `runtime.CheckedJsonValues<${model}, Values, ${fields}>`;
    request = request === model ? values : `${request} & ${values}`;
  }

  if (arraySource(method) === "ArrayInput") {
    parameters.push(`${modifier}ArrayInput = unknown`);
    request = `runtime.ArrayRequest<${request}, ArrayInput>`;
  }

  if (guard?.inferInteger === true) {
    parameters.push("const Numeric = unknown");
  }

  if (ranged) {
    request = `{contentType?: M} & ${request}`;
  }

  if (captureArrayUnion(method)) {
    parameters.push(
      `const Whole extends ${request} & runtime.ArrayRequestUnion<Whole> = never`
    );
    request = `Whole | ${request}`;
  }

  if (method.overlap) {
    parameters.push("const Value = unknown");
    request += ` & ${stringCheck(method.overlap)}`;
  }

  return typeList(parameters) + methodArguments(method, request, model);
}

function methodContracts(method: Method) {
  const { guard, members } = method;
  const source = arraySource(method);

  return [
    ...(optionalInput(method) ? ["optionalInput"] : []),
    ...(source ? [arrayCheck(method)] : []),
    ...(source === "ArrayInput" ? ["ArrayRequest"] : []),
    ...(captureArrayUnion(method)
      ? ["ArrayRequestUnion", "ArraySubmission"]
      : []),
    ...(members.length ? ["CheckedMembers"] : []),
    ...(method.jsonFields.length ? ["CheckedJsonValues"] : []),
    ...(guard ? [guard.name] : []),
    ...(guard?.fields && guard.fields.size > 0 ? ["SubmittedField"] : []),
  ];
}

async function groupFactory(group: Group) {
  const members = await Promise.all(
    group.methods.map(async (entry) => {
      const { method, result, descriptor, comment } = entry;
      const signature = methodSignature(entry);

      const value = optionalInput(entry)
        ? "runtime.optionalInput(input)"
        : "input";

      const response = `Contracts.${result}`;
      const argument = await print(literal(descriptor));

      return `${comment}${method}: ${signature}: Promise<${response}> => runtime.request<${response}>(config, ${argument}, ${value}, call)`;
    })
  );

  // Infer the whole union from the required tuple. Project just the body
  // to preserve literals without reintroducing an absent contentType.
  // The optional tuple keeps single-media diagnostics on the invalid field.
  const args = group.methods.some(optionalChoice)
    ? [
        `export type RequestArguments<Input, Keys = PropertyKey> =
          | (PropertyKey extends Keys ? [input: Input & Pick<Input, keyof Input & "body">, call?: runtime.CallOptions | undefined] : never)
          | [input?: Input | undefined, call?: runtime.CallOptions | undefined];`,
      ]
    : [];

  if (group.methods.some((method) => method.overlap)) {
    // A string index alone resolves "constructor" and "toString" to methods.
    args.push(`export type SingleMatch<Value, Duplicate extends string> = (
      Record<string, unknown> &
      Record<Duplicate, never> &
      { [K in keyof Object]: K extends Duplicate ? never : unknown }
    )[Value & string];`);
  }

  return [
    'import type * as Contracts from "./contracts.ts";',
    'import * as runtime from "./runtime.ts";',
    ...args,
    `export const ${group.factory} = (config: runtime.ClientOptions) => ({\n${members.join(",\n")}\n});`,
  ].join("\n");
}

function client(groups: Group[], publicTypes: string[]) {
  const props = groups.map(
    ({ name, factory }) => `${name}: ${factory}(config)`
  );

  const types = groups.map(
    ({ name, factory }) => `${name}: ReturnType<typeof ${factory}>;`
  );

  return [
    'import type { ClientOptions } from "./runtime.ts";',
    `export type { ${publicTypes.join(", ")} } from "./runtime.ts";`,
    ...groups.map(
      ({ factory, path }) => `import { ${factory} } from "./${path}.ts";`
    ),
    `export const createClient = (${groups.length ? "" : "_"}config: ClientOptions = {}): Client => ({\n${props.join(",\n")}\n});`,
    `export type Client = {\n${types.join("\n")}\n};`,
  ].join("\n");
}

function reachableTypes(declarations: ts.Statement[], names: string[]) {
  const referenced = new Set(names);

  const types = Map.groupBy(declarations, (node) =>
    ts.isTypeAliasDeclaration(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isModuleDeclaration(node)
      ? node.name.text
      : undefined
  );

  // Preserve exported values and enums. A type can bind both an interface
  // and a namespace, so follow all its declarations together.
  const retained = new Set(types.get(undefined));

  for (const name of referenced) {
    for (const declaration of types.get(name) ?? []) {
      retained.add(declaration);

      for (const node of compilerApi.walk(declaration)) {
        if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
          referenced.add(node.typeName.text);
        }
      }
    }
  }

  return {
    referenced,
    statements: declarations.filter((d) => retained.has(d)),
  };
}

export async function emit(model: ApiModel, options: Options, report: Report) {
  const validation = options.client
    ? (options.validation ?? selectValidation(options.plugins))
    : "none";

  const runtime = await loadRuntime(validation);
  const operations = model.operations.map(withReachableResponseMedia);

  const { operations: compiledGroups, schemas: collected } = collectSchemas(
    { ...model, operations },
    { ...options, validation },
    report,
    (collector) =>
      groupOperations(operations, options.plugins).map((group) => ({
        ...group,
        methods: group.methods.map(({ op, method, hint }) => ({
          op,
          hint,
          compiled: compileOperation(collector, op, method, hint),
        })),
      }))
  );

  const reserved = [
    ...runtime.bindings,
    ...compiledGroups.flatMap(({ methods }) =>
      methods.flatMap(({ compiled }) => compiled.inferred)
    ),
    "Client",
    "createClient",
    "ReturnType",
    "SelectedContentType",
    "Object",
    "Record",
    "AsyncIterable",
    "Promise",
    "Blob",
    "File",
    "FormData",
    "parseMultipartStream",
    "Headers",
    "Contracts",
    ...(options.client ? ["z"] : ["Extract"]),
  ];

  const bound = bindSchemas(collected, reserved);

  const { unique } = bound;
  const names = [...bound.names];

  const namedGroups = compiledGroups.map(({ name, path, methods }, index) => ({
    name,
    path,
    factory: unique(`createGroup${index}`),
    methods: methods.map(({ op, hint, compiled }) => {
      const input = unique(
        proposeName(options.plugins, {
          suggested: `${hint}Input`,
          role: "input",
          source: op.source,
        })
      );

      const result = unique(
        proposeName(options.plugins, {
          suggested: `${hint}Result`,
          role: "result",
          source: op.source,
        })
      );

      names.push(input, result);

      return { op, input, result, compiled };
    }),
  }));

  const schema = emitSchemas(bound);
  const declarations = [...schema.statements];

  const extra = options.plugins.some(
    (plugin) => plugin.emitExtra !== undefined
  );

  const views = new Map<Operation, OperationContract>();

  const groups = namedGroups.map(({ methods, ...group }) => ({
    ...group,
    methods: methods.map(({ op, input, result, compiled }) => {
      const { declarations: aliases, ...method } = compiled.emit(
        schema,
        input,
        result
      );

      if (extra) {
        views.set(
          op,
          operationContract(op, model.tagDefinitions, group.name, method)
        );
      }

      declarations.push(...aliases);

      return method;
    }),
  }));

  const files: GeneratedFile[] = [];

  const program = {
    files,
    names,
    tagDefinitions: model.tagDefinitions,
    models: extra ? modelViews(bound.env) : [],
    operations: Object.freeze(operations.flatMap((op) => views.get(op) ?? [])),
  };

  const add = (stem: string, parts: string[]) => {
    files.push({
      path: `${stem}.ts`,
      content: `${parts.filter(Boolean).join("\n\n")}\n`,
    });
  };

  const { statements, referenced } = reachableTypes(
    schema.simplify(declarations),
    names
  );

  const imports = emitImports(bound.env, referenced);
  const contracts = await Promise.all(imports.map(print));
  const types = await Promise.all(statements.map(print));
  const used = contractTypes.filter((name) => referenced.has(name));

  if (!options.client) {
    if (groups.length || used.length) {
      contracts.push(runtime.standalone(used, groups.length > 0));
    }

    contracts.push(...types);
    add("index", contracts.length ? contracts : ["export {};"]);

    return program;
  }

  if (used.length) {
    contracts.push(`import type { ${used.join(", ")} } from "./runtime.ts";`);
  }

  contracts.push(...types);
  add("contracts", contracts.length ? contracts : ["export {};"]);

  const schemas = Array.from(
    schema.validators.named,
    ([identifier, validator]) => ({
      name: unique(`${identifier}Schema`),
      validator,
    })
  );

  names.push(...schemas.map(({ name }) => name));

  const schemaExports = schemas.length
    ? `export { ${schemas.map(({ name }) => name).join(", ")} } from "./runtime.ts";`
    : "";

  const validators = [
    schema.validators.source,
    ...schemas.map(
      ({ name, validator }) => `export const ${name} = ${validator};`
    ),
  ].join("\n");

  add("runtime", [
    ...schema.validators.imports,
    ...(schema.usesMultipartParser
      ? ['export { parseMultipartStream } from "@remix-run/multipart-parser";']
      : []),
    ...(schemas.length
      ? ['import type * as Contracts from "./contracts.ts";']
      : []),
    await runtime.select(
      groups.flatMap((group) =>
        group.methods.map(({ descriptor }) => descriptor)
      ),
      validators,
      [
        ...used,
        ...groups.flatMap((group) => group.methods.flatMap(methodContracts)),
      ]
    ),
    validators,
  ]);

  for (const group of groups) {
    add(group.path, [await groupFactory(group)]);
  }

  add("index", [
    'export * from "./contracts.ts";',
    schemaExports,
    client(groups, runtime.publicTypes),
  ]);

  return program;
}
