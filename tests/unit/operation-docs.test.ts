import { describe, expect, it } from "vitest";

import { contents, doc, pets } from "../support.ts";

const responses = { "204": { description: "Done" } };
const schema = { type: "string" };

const roomId = {
  name: "id",
  in: "path",
  required: true,
  description: "Shared id",
};

describe("operation documentation", () => {
  it("keeps both the summary and details on the method and input type", async () => {
    const post = {
      operationId: "book",
      summary: "Reserve a room",
      description: "Holds the room for 15 minutes.",
      deprecated: true,
      responses,
    };

    const result = await pets({
      source: doc({ openapi: "3.1.0", paths: { "/rooms": { post } } }),
    });

    const method = contents(result, "rooms.ts");
    const input = contents(result, "contracts.ts");

    for (const text of [
      post.summary,
      post.description,
      "@request POST:/rooms",
    ]) {
      expect(method).toContain(text);
      expect(input).toContain(text);
    }

    expect(method).toContain("@deprecated");
  });

  it.each([true, false])(
    "documents the final method and escaped path with client=%s (#642)",
    async (client) => {
      const result = await pets({
        client,
        source: doc({
          openapi: "3.1.0",
          paths: { "/rooms": { get: { responses } } },
        }),
        plugins: [
          {
            apiVersion: 1,
            name: "move",
            transformOperation: (op) => ({
              ...op,
              method: "patch",
              path: "/rooms/*/labels",
            }),
          },
        ],
      });

      const files = client ? ["contracts.ts", "rooms.ts"] : ["index.ts"];

      for (const file of files) {
        expect(contents(result, file)).toContain(
          "@request PATCH:/rooms/*\\/labels"
        );
      }
    }
  );

  it("keeps local path and query descriptions on the operation's own inputs (#323)", async () => {
    const query = {
      name: "ids",
      in: "query",
      schema,
      description: "Shared ids",
    };

    const parameters = [
      { $ref: "#/components/parameters/Path", description: "Room id" },
      { $ref: "#/components/parameters/Query", description: "Room ids" },
    ];

    const get = {
      parameters: [
        { $ref: "#/components/parameters/Query", description: "Booking ids" },
      ],
      responses,
    };

    const result = await pets({
      client: false,
      source: doc({
        openapi: "3.1.1",
        components: {
          parameters: { Path: { ...roomId, schema }, Query: query },
        },
        paths: { "/rooms/{id}": { parameters, get } },
      }),
    });

    const code = contents(result);
    expect(code).toMatch(/Room id \*\/\s*id: string/u);
    expect(code).toMatch(/Booking ids \*\/\s*ids\?: string/u);
    expect(code).not.toContain("Room ids");
    expect(code).not.toContain("Shared id");
  });

  it.each([{ swagger: "2.0" }, { openapi: "3.0.3" }])(
    "ignores reference siblings in older dialects (%j)",
    async (dialect) => {
      const globals =
        "swagger" in dialect
          ? { parameters: { Id: { ...roomId, type: "string" } } }
          : { components: { parameters: { Id: { ...roomId, schema } } } };

      const ref =
        "swagger" in dialect ? "#/parameters/Id" : "#/components/parameters/Id";

      const get = {
        parameters: [{ $ref: ref, description: "Ignored" }],
        responses,
      };

      const result = await pets({
        client: false,
        source: doc({
          ...dialect,
          ...globals,
          paths: { "/rooms/{id}": { get } },
        }),
      });

      expect(contents(result)).toMatch(/Shared id \*\/\s*id: string/u);
      expect(contents(result)).not.toContain("Ignored");
    }
  );

  it("documents each media variant with the local 3.1 request body description", async () => {
    const Input = {
      description: "Shared body",
      content: { "application/json": { schema }, "text/plain": { schema } },
    };

    const post = {
      requestBody: {
        $ref: "#/components/requestBodies/Input",
        description: "A room code */ supplied by the guest.",
      },
      responses,
    };

    const result = await pets({
      client: false,
      source: doc({
        openapi: "3.1.0",
        components: { requestBodies: { Input } },
        paths: { "/rooms": { post } },
      }),
    });

    const code = contents(result);

    expect(code).not.toContain(Input.description);
    expect(
      code.match(/A room code \*\\\/ supplied by the guest\./gu)
    ).toHaveLength(2);
  });

  it.each([
    {
      version: "2.0",
      body: {
        parameters: [
          { name: "code", in: "body", description: "Booking code", schema },
        ],
      },
    },
    {
      version: "3.0.3",
      body: {
        requestBody: {
          description: "Booking code",
          content: { "application/json": { schema } },
        },
      },
    },
  ])("documents a single body in $version", async ({ version, body }) => {
    const dialect =
      version === "2.0" ? { swagger: version } : { openapi: version };

    const post = { ...body, responses };

    const result = await pets({
      client: false,
      source: doc({ ...dialect, paths: { "/rooms": { post } } }),
    });

    expect(contents(result)).toMatch(/Booking code \*\/\s*body\?: string/u);
  });
});
