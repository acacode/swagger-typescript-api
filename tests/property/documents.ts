import * as gs from "@hegeldev/hegel/generators";
import * as z from "zod";

import type { Raw } from "../../src/ir.ts";
import { profiles } from "../conformance/equivalence.ts";

const version = z.enum([
  profiles.Swagger,
  profiles.OpenAPI30,
  profiles.OpenAPI31,
  profiles.OpenAPI321,
]);

const method = z.enum(["post", "put", "patch", "get", "delete"]);
const field = z.enum(["value", "user.id", "item-key"]);
const kind = z.enum(["integer", "string", "enum"]);
const layer = z.enum(["array", "object"]);
const query = z.enum(["required", "optional", "repeated"]);
const media = z.enum(["application/json", "application/vnd.example+json"]);
const statuses = [200, 201, 202] as const;
const alphabet = "ab09&=+%/#? é水";
const maxPaths = 3;
const maxDepth = 3;
const maxBound = 8;
const maxSize = 12;

const operation = z.strictObject({
  method,
  field,
  kind,
  layers: z.array(layer).max(maxDepth),
  bound: z.int().min(1).max(maxBound),
  query,
  token: z
    .string()
    .max(maxSize)
    .regex(new RegExp(`^[${alphabet}]*$`, "u")),
  media,
  status: z.literal(statuses),
  list: z.boolean().default(false),
  secured: z.boolean(),
  optionalBody: z.boolean().default(false),
});

export const scenario = z.strictObject({
  version,
  operations: z.array(operation).min(1).max(maxPaths),
});

export type Scenario = z.infer<typeof scenario>;

export type Operation = z.infer<typeof operation>;

export const operations = gs.arrays(
  gs.record<Operation>({
    method: gs.sampledFrom(method.options),
    field: gs.sampledFrom(field.options),
    kind: gs.sampledFrom(kind.options),
    layers: gs.arrays(gs.sampledFrom(layer.options), { maxSize: maxDepth }),
    bound: gs.integers({ minValue: 1, maxValue: maxBound }),
    query: gs.sampledFrom(query.options),
    token: gs.text({ alphabet, maxSize }),
    media: gs.sampledFrom(media.options),
    status: gs.sampledFrom(statuses),
    list: gs.booleans(),
    secured: gs.booleans(),
    optionalBody: gs.booleans(),
  }),
  { minSize: 1, maxSize: maxPaths }
);

export function hasBody({ method: verb }: Operation) {
  return verb !== "get" && verb !== "delete";
}

function object(key: string, schema: Raw, unevaluated = false) {
  return {
    type: "object",
    required: [key],
    properties: { [key]: schema },
    [unevaluated ? "unevaluatedProperties" : "additionalProperties"]: false,
  };
}

function model(
  { kind: type, bound, layers, field: key }: Operation,
  dialect: Scenario["version"],
  inline: boolean
) {
  const disjoint = {
    oneOf: [{ enum: ["red"] }, { enum: ["blue"] }],
  };

  const overlapping = {
    anyOf: [{ enum: ["blue"] }, { enum: ["red", "blue"] }],
  };

  const values = inline ? overlapping : disjoint;

  const branches = {
    integer: [{ type: "integer" }, { minimum: bound, maximum: bound + 1 }],
    string: [{ type: "string" }, { minLength: bound, maxLength: bound + 1 }],
    enum: [
      { type: "string" },
      dialect === "2.0" ? { enum: ["red", "blue"] } : values,
    ],
  }[type];

  let schema: Raw = { allOf: inline ? branches.toReversed() : branches };

  for (const wrap of layers) {
    schema =
      wrap === "array"
        ? { type: "array", items: schema }
        : object("child", schema);
  }

  return object(
    key,
    schema,
    inline && (dialect === "3.1.2" || dialect === "3.2.1")
  );
}

function problemId(dialect: Scenario["version"]) {
  const id = { type: "integer", format: "int64" };

  if (dialect === "2.0") {
    return id;
  }

  return dialect === "3.0.4"
    ? { ...id, nullable: true }
    : { ...id, type: ["integer", "null"] };
}

function parameters(op: Operation, swagger: boolean) {
  const text = { type: "string" };
  const repeated = op.query === "repeated";
  const filter = repeated ? { type: "array", items: text } : text;
  const string = swagger ? text : { schema: text };

  const params: Raw[] = [
    { name: op.field, in: "path", required: true, ...string },
    {
      name: "filter",
      in: "query",
      required: op.query !== "optional",
      ...(swagger
        ? {
            ...filter,
            ...(repeated
              ? { collectionFormat: "multi" }
              : { allowEmptyValue: true }),
          }
        : { schema: filter, style: "form", explode: true }),
    },
    { name: "X-Trace", in: "header", required: true, ...string },
  ];

  if (!swagger) {
    params.push({ name: "session", in: "cookie", required: true, ...string });
  }

  return params;
}

export function document(input: Scenario, variant: "referenced" | "inline") {
  const inline = variant === "inline";
  const swagger = input.version === "2.0";
  const prefix = swagger ? "#/" : "#/components/";
  const models = swagger ? "#/definitions" : "#/components/schemas";
  const schemes = { key: { type: "apiKey", in: "header", name: "X-Key" } };
  const paths: Raw = {};
  const schemas: Record<string, Raw> = {};
  const requestBodies: Raw = {};
  const responses: Raw = {};
  const params: Raw = {};

  function reusable(group: string, entries: Raw, name: string, value: Raw) {
    if (inline) {
      return value;
    }

    entries[name] = value;

    return { $ref: `${prefix}${group}/${name}` };
  }

  function response(type: string, schema: Raw) {
    return swagger ? { schema } : { content: { [type]: { schema } } };
  }

  const problem = reusable("responses", responses, "Problem", {
    description: "Failed",
    ...response("application/json", problemId(input.version)),
  });

  const otherSuccess = {
    [swagger ? "203" : "2XX"]: {
      description: "Acknowledged",
      ...response("application/json", { type: "boolean" }),
    },
  };

  for (const [index, op] of input.operations.entries()) {
    const name = `Payload${index}`;
    const payload = model(op, input.version, inline);
    schemas[name] = payload;

    const schema = inline ? payload : { $ref: `${models}/${name}` };
    const result = op.list ? { type: "array", items: schema } : schema;

    const reply = {
      description: "Saved",
      ...response(op.media, result),
    };

    const fields = parameters(op, swagger);
    const local = inline ? fields : [];

    const call: Raw = {
      tags: ["probe"],
      operationId: `send${index}`,
      ...(!op.secured && { security: [] }),
      ...(swagger && {
        produces: [...new Set([op.media, "application/json"])],
      }),
      responses: { [op.status]: reply, ...otherSuccess, default: problem },
    };

    if (hasBody(op)) {
      if (swagger) {
        call["consumes"] = [op.media];
        local.push({
          in: "body",
          name: "body",
          required: !op.optionalBody,
          schema,
        });
      } else {
        call["requestBody"] = reusable("requestBodies", requestBodies, name, {
          required: !op.optionalBody,
          content: { [op.media]: { schema } },
        });
      }
    }

    paths[`/items${index}/{${op.field}}`] = {
      ...(!inline && {
        parameters: fields.map((value, i) =>
          reusable("parameters", params, `Param${index}_${i}`, value)
        ),
      }),
      [op.method]: { ...call, parameters: local },
    };
  }

  return {
    info: { title: "Generated operations", version: "1" },
    security: [{ key: [] }],
    paths,
    ...(swagger
      ? {
          swagger: input.version,
          schemes: ["https"],
          host: "example.test",
          basePath: "/api",
          definitions: schemas,
          parameters: params,
          responses,
          securityDefinitions: schemes,
        }
      : {
          openapi: input.version,
          servers: [{ url: "https://example.test/api" }],
          components: {
            schemas,
            parameters: params,
            requestBodies,
            responses,
            securitySchemes: schemes,
          },
        }),
  };
}
