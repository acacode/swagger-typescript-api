import type { Raw } from "../../src/ir.ts";

export const profiles = {
  Swagger: "2.0",
  OpenAPI30: "3.0.4",
  OpenAPI31: "3.1.2",
  OpenAPI320: "3.2.0",
  OpenAPI321: "3.2.1",
} as const;

type Version = (typeof profiles)[keyof typeof profiles];

export function rowsDocument(version: Version, inherited = false) {
  const swagger = version === "2.0";

  const row = {
    type: "object",
    properties: {
      id: { type: "integer", minimum: 0 },
      name: { type: "string", minLength: 1 },
    },
    required: ["id", "name"],
    additionalProperties: false,
  };

  const schemes = { key: { type: "apiKey", in: "header", name: "X-Auth" } };

  const schema = {
    $ref: swagger ? "#/definitions/Row" : "#/components/schemas/Row",
  };

  const content = { "application/json": { schema } };
  const text = swagger ? { type: "string" } : { schema: { type: "string" } };

  const parameters: Raw[] = [
    { in: "path", name: "batch", required: true, ...text },
    { in: "query", name: "value", required: true, ...text },
  ];

  const local = inherited ? [] : [...parameters];

  if (swagger) {
    local.push({ name: "body", in: "body", required: true, schema });
  }

  const response = {
    description: "Result",
    ...(swagger ? { schema } : { content }),
  };

  const post = {
    operationId: "save",
    tags: ["rows"],
    parameters: local,
    ...(!swagger && { requestBody: { required: true, content } }),
    responses: { 201: response, 422: response },
  };

  return {
    ...(swagger
      ? {
          swagger: version,
          definitions: { Row: row },
          securityDefinitions: schemes,
          consumes: ["application/json"],
          produces: ["application/json"],
        }
      : {
          openapi: version,
          components: { schemas: { Row: row }, securitySchemes: schemes },
        }),
    info: { title: "Rows", version: "1" },
    security: [{ key: [] }],
    paths: { "/rows/{batch}": { ...(inherited && { parameters }), post } },
  };
}
