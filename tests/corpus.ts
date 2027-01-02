import { globSync } from "node:fs";

export const regressionDocuments = globSync(
  [
    "fixtures/schemas/**/*.{json,yaml,yml}",
    "spec/**/{schema*,*-schema,contract*,openapi}.{json,yaml,yml}",
  ],
  { cwd: "tests" }
)
  .map((path) => path.replaceAll("\\", "/"))
  .toSorted();

export const invalidDocuments = new Map([
  ["fixtures/schemas/v2.0/petstore-expanded.json", "REF_NOT_FOUND"],
  ["fixtures/schemas/v3.0/explode-param-3.yaml", "INPUT_PARAMETER"],
  ["fixtures/schemas/v3.0/wrong-schema-names.yaml", "REF_NOT_FOUND"],
  ["spec/issue-1433/contract-upstream.yaml", "INPUT_PARSE"],
  ["spec/issue-1433/contract.yaml", "INPUT_PARSE"],
  ["spec/on-insert-path-param/schema.json", "REF_NOT_FOUND"],
  ["spec/paths/schema.yaml", "REF_DENIED"],
  ["spec/responses-refs-test/schema.yaml", "REF_NOT_FOUND"],
  ["spec/singleHttpClient/schema.json", "REF_NOT_FOUND"],
  ["spec/specProperty/schema.json", "REF_NOT_FOUND"],
]);

interface PathRepair {
  route: string;
  method: string;
  message: string;
  correction: { rename: string } | { parameters: string[] };
}

const petId = {
  route: "/path-params",
  method: "get",
  message:
    'Expected a matching placeholder and required path parameter for "petId".',
  correction: { rename: "/path-params/{petId}" },
};

const queryTemplate =
  "{?children,createdTime,description,id,name,page,parent,size,sort,updatedTime,customField}";

export const pathRepairs = new Map<string, PathRepair[]>([
  [
    "fixtures/schemas/v2.0/authentiq.json",
    [
      {
        route:
          "/wrong-path-params1/{pathParam1}/{path_param2}/{path_param3}/:pathParam4",
        method: "delete",
        message: "Missing path parameter for {pathParam1}.",
        correction: {
          parameters: ["pathParam1", "path_param2", "path_param3"],
        },
      },
      {
        route: "/wrong-path-params2",
        method: "delete",
        message:
          'Expected a matching placeholder and required path parameter for "path_param1".',
        correction: { rename: "/wrong-path-params2/{path_param1}" },
      },
    ],
  ],
  [
    "spec/another-query-params/schema.json",
    [
      {
        route: `/api/sys/department${queryTemplate}`,
        method: "get",
        message: `Missing path parameter for ${queryTemplate}.`,
        correction: { rename: "/api/sys/department" },
      },
    ],
  ],
  ["spec/patch/schema.json", [petId]],
  ["spec/routeTypes/schema.json", [petId]],
  [
    "spec/sortTypes/schema.json",
    [
      {
        route: "/someop/{fooId}/bars/bar-bar",
        method: "post",
        message: "Missing path parameter for {fooId}.",
        correction: { parameters: ["fooId"] },
      },
    ],
  ],
]);
