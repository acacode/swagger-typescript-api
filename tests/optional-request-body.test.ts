import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, test } from "vitest";
import { generateApi } from "../src/index.js";
import { typecheckGeneratedOutput } from "./typecheck-generated-output.js";

const bodyCases = [
  { name: "omitted", flag: {}, optional: true },
  { name: "optional", flag: { required: false }, optional: true },
  { name: "required", flag: { required: true }, optional: false },
];
const schema = {
  type: "object",
  required: ["name"],
  properties: { name: { type: "string" } },
};
const responses = { "204": { description: "OK" } };

function requestBodySpec(requiredQuery = true) {
  const requestBodies = Object.fromEntries(
    bodyCases.map(({ name, flag }) => [
      name,
      { ...flag, content: { "application/json": { schema } } },
    ]),
  );
  return {
    openapi: "3.0.3",
    info: { title: "Request bodies", version: "1" },
    components: { requestBodies },
    paths: Object.fromEntries(
      bodyCases.flatMap(({ name }) =>
        [false, true].map((reference) => {
          const operationId = `${name}${reference ? "Reference" : "Inline"}`;
          return [
            `/items/{id}/${operationId}`,
            {
              post: {
                operationId,
                parameters: [
                  {
                    name: "id",
                    in: "path",
                    required: true,
                    schema: { type: "string" },
                  },
                  {
                    name: "page",
                    in: "query",
                    required: requiredQuery,
                    schema: { type: "integer" },
                  },
                ],
                requestBody: reference
                  ? { $ref: `#/components/requestBodies/${name}` }
                  : requestBodies[name],
                responses,
              },
            },
          ];
        }),
      ),
    ),
  };
}

function signature(content: string, operationId: string) {
  const match = content.match(
    new RegExp(`${operationId}\\s*[:=]\\s*\\(([\\s\\S]*?)\\)\\s*=>`),
  );
  expect(match, `Missing operation ${operationId}`).not.toBeNull();
  return match?.[1] ?? "";
}

describe.each([
  { httpClientType: "fetch", modular: false },
  { httpClientType: "fetch", modular: true },
  { httpClientType: "axios", modular: false },
  { httpClientType: "axios", modular: true },
] as const)("$httpClientType with modular=$modular", (options) => {
  test.each([
    { extract: false, requiredParams: false },
    { extract: true, requiredParams: false },
    { extract: true, requiredParams: true },
  ])(
    "defaults bodies to optional with extraction=$extract and required params=$requiredParams",
    async ({ extract, requiredParams }) => {
      const { files } = await generateApi({
        ...options,
        silent: true,
        spec: requestBodySpec(),
        extractRequestBody: extract,
        extractRequestParams: extract,
        ...(requiredParams ? { defaultRequestParams: "" } : {}),
      });
      const content = files.map((file) => file.fileContent).join("\n");

      for (const { name, optional } of bodyCases) {
        for (const suffix of ["Inline", "Reference"]) {
          const args = signature(content, `${name}${suffix}`);
          expect(args).toMatch(optional ? /\bdata\?:/ : /\bdata:/);
          expect(args.indexOf("query")).toBeGreaterThanOrEqual(0);
          expect(args.indexOf("query")).toBeLessThan(args.indexOf("data"));
          expect(args.indexOf("id")).toBeLessThan(args.indexOf("data"));
          if (requiredParams && optional) {
            expect(args.indexOf("params:")).toBeLessThan(args.indexOf("data"));
          }
        }
      }
      expect(content).toContain("name: string;");
      expect(content).not.toContain("name?: string;");

      if (options.httpClientType === "fetch" && !options.modular) {
        const tmpRoot = await fs.mkdtemp(
          path.join(os.tmpdir(), "swagger-typescript-api-optional-body-"),
        );
        try {
          await typecheckGeneratedOutput(content, { tmpRoot });
        } finally {
          await fs.rm(tmpRoot, { recursive: true, force: true });
        }
      }
    },
  );
});

test("orders optional queries consistently for omitted and explicit flags", async () => {
  const { files } = await generateApi({
    silent: true,
    spec: requestBodySpec(false),
  });
  const content = files[0]?.fileContent ?? "";
  for (const suffix of ["Inline", "Reference"]) {
    const omitted = signature(content, `omitted${suffix}`);
    expect(omitted).toEqual(signature(content, `optional${suffix}`));
    expect(omitted).toMatch(
      /query\?:[\s\S]*data\?:[\s\S]*params: RequestParams = {}/,
    );
    expect(signature(content, `required${suffix}`)).toMatch(
      /data:[\s\S]*query\?:/,
    );
  }
});

test("preserves body requiredness when converting Swagger 2", async () => {
  const { files } = await generateApi({
    silent: true,
    spec: {
      swagger: "2.0",
      info: { title: "Request bodies", version: "1" },
      consumes: ["application/json"],
      paths: Object.fromEntries(
        bodyCases.map(({ name, flag }) => [
          `/items/${name}`,
          {
            post: {
              operationId: name,
              parameters: [{ name: "data", in: "body", schema, ...flag }],
              responses,
            },
          },
        ]),
      ),
    },
  });
  const content = files[0]?.fileContent ?? "";
  for (const { name, optional } of bodyCases) {
    expect(signature(content, name)).toMatch(
      optional ? /\bdata\?:/ : /\bdata:/,
    );
  }
});
