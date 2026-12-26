import type {
  ModelView,
  OperationContract,
  OperationView,
} from "../api/contracts.ts";
import { operationMetadata, parameterView } from "../api/plugins.ts";
import type { TypeEnvironment } from "../compiler/names.ts";
import { frozenCopy, isString } from "../input/values.ts";
import type { Operation, Parameter } from "../ir.ts";
import { parameterEncoding } from "../runtime/representations.ts";

export function modelViews(env: TypeEnvironment): readonly ModelView[] {
  const copy = frozenCopy();

  return Object.freeze(
    env.models.map(({ identifier, direction, declaration, enumStyle }) => {
      const { id, node } = declaration;

      const shared =
        env.identifiers.input.get(id) === env.identifiers.output.get(id);

      return Object.freeze({
        name: identifier,
        ...(enumStyle && { enumStyle }),
        direction: shared ? "both" : direction,
        source: Object.freeze({ ...node.location }),
        ...(node.value !== undefined && { schema: copy(node.value) }),
      });
    })
  );
}

const inputFields = {
  path: "path",
  query: "query",
  querystring: "query",
  header: "headers",
  cookie: "cookies",
};

// Only traverse fresh plugin data. Shared extension and tag views are
// already frozen and may contain repeated references.
function freezeView<T>(value: T): T {
  if (value !== null && value !== undefined && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) {
      freezeView(child);
    }

    Object.freeze(value);
  }

  return value;
}

function serialization(
  parameter: Parameter
): OperationContract["parameters"][number]["serialization"] {
  const { style, explode, itemStyles, allowReserved, cookieStyle, content } =
    parameter;

  return {
    encoding: parameterEncoding(parameter),
    ...(style !== undefined && { style }),
    ...(explode !== undefined && { explode }),
    ...(itemStyles && { itemStyles: [...itemStyles] }),
    ...(allowReserved !== undefined && { allowReserved }),
    ...(cookieStyle && { cookieStyle }),
    ...(content !== undefined &&
      !isString(content) && {
        urlEncoded: structuredClone(content.urlEncoded),
      }),
  };
}

// Project through public aliases so private helpers, imported scalar aliases
// and inferred inline types never need to be reprinted in companion modules.
function parameterContract(parameter: Parameter, input: string) {
  const { name, description, in: location } = parameter;
  const field = `Required<${input}>["${inputFields[location]}"]`;

  return {
    ...parameterView(parameter),
    ...(description !== undefined && { description }),
    serialization: serialization(parameter),
    type:
      location === "querystring"
        ? field
        : `Required<${field}>[${JSON.stringify(name)}]`,
  };
}

function requestContent(
  body: NonNullable<Operation["body"]>,
  input: string,
  ranged: boolean
) {
  return body.content.map(({ type: contentType }) => {
    let selected = input;

    if (ranged) {
      selected = `Extract<${input}, { contentType: string }>`;
    } else if (body.content.length > 1) {
      selected = `Extract<${input}, { contentType: ${JSON.stringify(contentType)} }>`;
    }

    return { contentType, type: `Required<${selected}>["body"]` };
  });
}

function responseContract(
  response: Operation["responses"][number],
  result: string
) {
  const { status, summary, description, content } = response;
  const reply = `Extract<Contracts.${result}, { match: ${JSON.stringify(status)} }>["body"]`;

  return {
    status,
    ...(summary !== undefined && { summary }),
    ...(description !== undefined && { description }),
    content: content.map(({ type: contentType }) => ({
      contentType,
      type: `Extract<${reply}, { kind: "decoded"; contentType: ${JSON.stringify(contentType)} }>["data"]`,
    })),
  };
}

interface Binding {
  method: string;
  input: string;
  result: string;
  ranged: boolean;
}

export function operationContract(
  op: Operation,
  tags: OperationView["tagDefinitions"],
  groupName: string,
  binding: Binding
): OperationContract {
  const { server, summary, description, body } = op;
  const { method, input, result, ranged } = binding;
  const request = `Contracts.${input}${ranged ? "<SelectedContentType>" : ""}`;

  return freezeView({
    ...operationMetadata(op, tags),
    groupName,
    methodName: method,
    inputTypeName: input,
    resultTypeName: result,
    ranged,
    ...(summary !== undefined && { summary }),
    ...(description !== undefined && { description }),
    ...(server !== undefined && { server }),
    security: structuredClone(op.security),
    parameters: op.parameters.map((parameter) =>
      parameterContract(parameter, request)
    ),
    ...(body && {
      requestBody: {
        required: body.required,
        ...(body.description !== undefined && {
          description: body.description,
        }),
        content: requestContent(body, request, ranged),
      },
    }),
    responses: op.responses.map((response) =>
      responseContract(response, result)
    ),
  });
}
