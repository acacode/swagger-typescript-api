import { assert, describe, expect, it } from "vitest";

import type {
  OperationContract,
  Plugin,
  ProgramView,
} from "../../src/index.ts";
import { compileConsumer } from "../consumer.ts";
import { doc, petApi, pets } from "../support.ts";

function endpoint(op: OperationContract) {
  const params = op.parameters.map(
    ({ name, required, type }) =>
      `${JSON.stringify(name)}${required ? "" : "?"}: ${type}`
  );

  const statuses = op.responses.map(({ status, content }) => {
    const body = content.map(({ type }) => type).join(" | ") || "void";

    return `${JSON.stringify(status)}: ${body}`;
  });

  return {
    path: "endpoint.ts",
    content: `
      import type * as Contracts from "./index.ts";
      export type Params = { ${params.join("; ")} };
      export type Body = ${op.requestBody?.content[0]?.type};
      export type Responses = { ${statuses.join("; ")} };
      export declare function ${op.methodName}(input: Contracts.${op.inputTypeName}): Promise<Contracts.${op.resultTypeName}>;
    `,
  };
}

describe("Companion contracts", () => {
  it.each([false, true])(
    "compiles a custom endpoint after name collisions (client: %s)",
    async (client) => {
      const plugin = {
        name: "endpoints",
        proposeName: ({ role }) =>
          role === "method" || role === "input" || role === "result"
            ? "Pet"
            : undefined,
        emitExtra({ operations, models }) {
          const update = operations.find(
            (op) => op.operationId === "updatePet"
          );

          assert.isDefined(update);
          expect(update.groupName).toBe("pets");
          expect(update.methodName).toBe("Pet1");
          expect(update.inputTypeName).not.toBe("Pet");
          expect(update.resultTypeName).not.toBe(update.inputTypeName);
          expect(models).toStrictEqual(
            expect.arrayContaining([
              expect.objectContaining({ name: "Pet", direction: "output" }),
              expect.objectContaining({ name: "PetInput", direction: "input" }),
              expect.objectContaining({ name: "Status", direction: "both" }),
            ])
          );

          return [endpoint(update)];
        },
      } satisfies Plugin;

      const result = await pets({ client, plugins: [plugin] });

      const baseline = await pets({
        client,
        plugins: [{ name: plugin.name, proposeName: plugin.proposeName }],
      });

      expect(result.files.slice(0, -1)).toStrictEqual(baseline.files);

      await compileConsumer(
        result,
        `
    import type { Params, Body, Responses, Pet1 } from "./endpoint.ts";
    type Id = Assert<Equal<Params["id"], number>>;
    type Notify = Assert<Equal<Params["notify"], boolean | undefined>>;
    type Payload = Assert<Equal<Body, api.PetInput>>;
    type Ok = Assert<Equal<Responses[200], api.Pet>>;
    type Missing = Assert<Equal<Responses[404], string>>;
    type Empty = Assert<Equal<Responses["5XX"], void>>;
    type Result = Assert<Equal<Extract<Awaited<ReturnType<typeof Pet1>>, { match: "404" }>["status"], 404>>;
  `
      );
    }
  );

  it("preserves operation order, transformed fields and frozen source metadata", async () => {
    const scopes = ["write"];
    const views: ProgramView[] = [];

    const result = await pets({
      client: false,
      source: doc({
        ...petApi,
        components: {
          ...petApi.components,
          securitySchemes: { access: { type: "http", scheme: "bearer" } },
        },
        servers: [{ url: "https://example.org" }],
        security: [{ access: scopes }],
        paths: {
          "/a": {
            post: {
              ...petApi.paths["/import"].post,
              summary: "Import",
              description: "Import pets",
              parameters: [
                {
                  name: "labels",
                  in: "query",
                  style: "pipeDelimited",
                  explode: false,
                  schema: { type: "array", items: { type: "string" } },
                },
              ],
              tags: ["z"],
            },
          },
          "/b": { head: { ...petApi.paths["/pets"].get, tags: ["a"] } },
          "/c": { get: {} },
        },
      }),
      plugins: [
        {
          name: "metadata",
          transformOperation(op) {
            if (op.method === "get") {
              return null;
            }

            return {
              parameters: op.parameters.map((p) => ({ ...p, name: 'a"b' })),
            };
          },
          emitExtra(view) {
            views.push(view);

            return [];
          },
        },
      ],
    });

    const [view] = views;
    assert.isDefined(view);
    const [first, head] = view.operations;
    assert.isDefined(first);
    expect(view.operations.map((op) => op.path)).toStrictEqual(["/a", "/b"]);
    expect(first).toMatchObject({
      summary: "Import",
      description: "Import pets",
      server: "https://example.org",
      security: [{ access: ["write"] }],
      parameters: [
        {
          name: 'a"b',
          serialization: { style: "pipeDelimited", explode: false },
        },
      ],
      requestBody: {
        required: false,
        content: [
          { contentType: "application/json" },
          { contentType: "text/plain" },
        ],
      },
    });
    expect([
      head?.responses[0]?.content,
      first.responses[0]?.content,
    ]).toStrictEqual([[], []]);
    const model = view.models.find((item) => item.name === "Pet");
    expect(model).toMatchObject({
      source: { pointer: "/components/schemas/Pet" },
      schema: petApi.components.schemas.Pet,
    });

    const frozen = [
      view.models,
      model?.schema,
      first.security[0]?.["access"],
      first.parameters[0]?.serialization,
      first.requestBody?.content[0],
      first.responses[0]?.content,
    ];

    expect([
      frozen.every(Object.isFrozen),
      Object.isFrozen(scopes),
      Object.isFrozen(petApi.components.schemas.Pet),
    ]).toStrictEqual([true, false, false]);

    await compileConsumer(
      result,
      `
    import type * as Contracts from "./index.ts";
    type Labels = Assert<Equal<${first.parameters[0]?.type}, string[]>>;
    type Plain = Assert<Equal<${first.requestBody?.content[1]?.type}, string>>;
  `
    );
  });

  it("selects wildcard requests and discriminates default responses by media type", async () => {
    const content = {
      "application/json": { schema: { type: "number" } },
      "text/plain": { schema: { type: "string" } },
    };

    const source = doc({
      openapi: "3.1.0",
      paths: {
        "/submit": {
          post: {
            requestBody: {
              required: true,
              content: {
                "application/*": content["application/json"],
                "text/*": content["text/plain"],
              },
            },
            responses: { default: { description: "Reply", content } },
          },
        },
      },
    });

    const operations: OperationContract[] = [];

    const result = await pets({
      client: false,
      source,
      plugins: [
        {
          name: "media",
          emitExtra(view) {
            operations.push(...view.operations);

            return [];
          },
        },
      ],
    });

    const [op] = operations;
    assert.isDefined(op);
    expect(op.ranged).toBeTruthy();
    expect(op.requestBody?.required).toBeTruthy();
    const response = op.responses[0]?.content;
    await compileConsumer(
      result,
      `
    import type * as Contracts from "./index.ts";
    type Send<SelectedContentType extends string> = ${op.requestBody?.content[0]?.type};
    type NumberInput = Assert<Equal<Send<"application/json">, number>>;
    type TextInput = Assert<Equal<Send<"text/plain">, string>>;
    type NumberResponse = Assert<Equal<${response?.find((m) => m.contentType === "application/json")?.type}, number>>;
    type TextResponse = Assert<Equal<${response?.find((m) => m.contentType === "text/plain")?.type}, string>>;
  `
    );
  });
});
