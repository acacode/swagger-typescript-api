import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { describe, expect, it } from "vitest";

import { generateApi } from "../../src/index.ts";
import { request } from "../../src/runtime/fetch.ts";
import { contents, doc, success } from "../support.ts";

async function renderProperties(order: string[]) {
  const properties = Object.fromEntries(
    order.map((name) => [name, { type: "string", enum: [name] }])
  );

  const schema = {
    properties: {
      nested: { properties, required: order },
      literal: {
        const: Object.fromEntries(order.map((key) => [key, key])),
      },
    },
  };

  const content = { "application/json": { schema } };
  const get = { responses: { 200: { description: "OK", content } } };
  const source = doc({ openapi: "3.1.0", paths: { "/data": { get } } });

  return success(await generateApi({ source })).files;
}

describe("Generator properties", () => {
  it(
    "emits the same contracts and validators for permutations of nested properties (#151)",
    { timeout: 30_000 },
    async () => {
      const names = ["z", "a", "a-b", "a_b", "2", "10"];

      const original = await renderProperties(names);
      await new Hegel(async (tc) => {
        const order = tc.draw(gs.permutations(names));
        await expect(renderProperties(order)).resolves.toStrictEqual(original);
      })
        .settings({ testCases: 20 })
        .databaseKey("sta.property-permutation")
        .run();
    }
  );

  it(
    "reordering paths and recursive schemas with colliding names leaves the output unchanged",
    { timeout: 30_000 },
    async () => {
      await new Hegel(async (tc) => {
        const prefix = tc.draw(
          gs.text({ alphabet: "xyzabc", minSize: 1, maxSize: 9 })
        );

        const name = prefix.charAt(0).toUpperCase() + prefix.slice(1);
        const count = tc.draw(gs.integers({ minValue: 2, maxValue: 7 }));

        const entries = Array.from({ length: count }, (_, index) => {
          const key = `${name + "_".repeat(index)}Bar`;

          const schema = {
            type: "object",
            required: ["identity"],
            properties: {
              identity: { const: index },
              self: { $ref: `#/components/schemas/${key}` },
            },
          };

          return [key, schema] as const;
        });

        const permutation = tc.draw(gs.permutations(entries));

        const render = async (list: typeof entries) => {
          const schemas = {
            ...Object.fromEntries(list),
            [`${name}Bar1`]: { type: "boolean" },
          };

          const paths = Object.fromEntries(
            list.map(([key, model]) => {
              const index = model.properties.identity.const;

              const content = {
                "application/json": { schema: model.properties.self },
              };

              const get = {
                operationId: `read${index}`,
                responses: { "200": { description: key, content } },
              };

              return [`/${index}`, { get }] as const;
            })
          );

          const source = doc({
            openapi: "3.1.0",
            paths,
            components: { schemas },
          });

          return contents(
            success(await generateApi({ source, client: false }))
          );
        };

        const original = await render(entries);
        await expect(render(permutation)).resolves.toBe(original);
      })
        .settings({ testCases: 60 })
        .databaseKey("sta.schema-permutation")
        .run();
    }
  );

  it("Fetch clients round-trip arbitrary path and query text through URL encoding", async () => {
    await new Hegel(async (tc) => {
      const token = tc.draw(
        gs.text({ maxSize: 40, alphabet: "/#&%+= ?@é水!{}abc012" })
      );

      let called = false;
      await request(
        {
          baseUrl: "https://example.test",
          fetch: async (input) => {
            const message = new Request(input);
            await expect(message.text()).resolves.toBe("");
            const url = new URL(message.url);
            expect(decodeURIComponent(url.pathname.slice(3))).toBe(token);
            expect(url.searchParams.getAll("q")).toStrictEqual([token]);
            expect(url.hash).toBe("");
            called = true;

            return new Response(null, { status: 204 });
          },
        },
        {
          method: "GET",
          operationId: "get",
          path: "/x/{id}",
          parameters: [
            { name: "id", in: "path", required: true },
            { name: "q", in: "query", required: true },
          ],
          security: [],
          responses: [],
        },
        { path: { id: token }, query: { q: token } }
      );
      expect(called).toBeTruthy();
    })
      .settings({ testCases: 100 })
      .databaseKey("sta.fetch-text")
      .run();
  });
});
