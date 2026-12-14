import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { describe, expect, it, vi } from "vitest";

import { writeFiles } from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import type { ClientOptions, HttpCase } from "../../src/runtime/fetch.ts";
import { consumerDiagnostics } from "../consumer.ts";
import { doc, pets } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";

const integer = { type: "integer" };
const text = { type: "string" };
const array = { type: "array", items: integer };
const mixed = { ...array, prefixItems: [text, integer] };

type Submit = (input: {
  body: (string | number)[];
}) => Promise<HttpCase<string, number, unknown>>;

async function generate(schema: Raw) {
  const content = { "application/json": { schema } };

  const post = {
    operationId: "submit",
    requestBody: { required: true, content },
    responses: { 200: { description: "Values", content } },
  };

  const source = doc({ openapi: "3.1.0", paths: { "/items": { post } } });
  const directory = await temporaryClientDirectory();
  await writeFiles(await pets({ source }), { directory });

  const { createClient } = await vi.importActual<{
    createClient: (config: ClientOptions) => { items: { submit: Submit } };
  }>(pathToFileURL(join(directory, "index.ts")).href);

  return createClient;
}

describe("Generated array bounds (#652)", () => {
  it("compiles large homogeneous and mixed arrays with usable element types", async () => {
    const schemas = {
      Values: { ...array, maxItems: 129 },
      Large: { ...mixed, maxItems: 1_000_000 },
      Many: {
        ...array,
        prefixItems: Array.from({ length: 129 }, () => integer),
        items: false,
      },
      Closed: { ...mixed, items: false },
      Impossible: { ...array, minItems: 130, maxItems: 129 },
      Empty: { ...array, maxItems: 0 },
    };

    const source = doc({ openapi: "3.1.0", components: { schemas } });
    const result = await pets({ source });
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: "SCHEMA_APPROXIMATION" })
    );

    const issues = await consumerDiagnostics(
      result,
      `
      const values: api.Values = [1];
      // @ts-expect-error Large bounds must preserve the item type.
      const invalid: api.Values = ["a"];
      const large: api.Large = ["a", 1, 2];
      const many: api.Many = [1, 2];
      // @ts-expect-error The prefix starts with a string.
      const wrong: api.Large = [1, 2];
      type Closed = Assert<Equal<api.Closed, [string?, number?]>>;
      type Impossible = Assert<Equal<api.Impossible, never>>;
      type Empty = Assert<Equal<api.Empty, []>>;
    `
    );

    expect(issues).toStrictEqual([]);
  });

  it.each([
    { schema: { ...array, maxItems: 0 }, min: 0, max: 0 },
    { schema: { ...array, maxItems: 128 }, min: 0, max: 128 },
    { schema: { ...array, maxItems: 129 }, min: 0, max: 129 },
    { schema: { ...array, minItems: 130 }, min: 130, max: Infinity },
    {
      schema: { ...array, prefixItems: [true], minItems: 1 },
      min: 1,
      max: Infinity,
    },
    { schema: { ...mixed, minItems: 129, maxItems: 129 }, min: 129, max: 129 },
    { schema: { ...mixed, maxItems: 5000 }, min: 0, max: 5000 },
    {
      schema: { allOf: [array, { minItems: 2 }, { maxItems: 130 }] },
      min: 2,
      max: 130,
    },
    { schema: { ...mixed, items: false }, min: 0, max: 2 },
    { schema: { ...array, prefixItems: [text, false] }, min: 0, max: 1 },
  ])(
    "checks $min to $max elements on both sides of Fetch",
    async ({ schema, min, max }) => {
      const createClient = await generate(schema);

      const values = (length: number) =>
        Array.from({ length }, (_, index) =>
          index === 0 && "prefixItems" in schema ? "first" : index
        );

      const upper = max === Infinity ? min + 2 : max;
      const sizes = gs.integers({ minValue: 0, maxValue: upper + 1 });
      await new Hegel(async (tc) => {
        const length = tc.draw(
          gs.oneOf(
            sizes,
            gs.sampledFrom([Math.max(0, min - 1), min, upper, upper + 1])
          )
        );

        const valid = length >= min && length <= max;
        const body = values(length);

        const fetch = vi
          .fn<typeof globalThis.fetch>()
          .mockResolvedValue(Response.json(body));

        const { submit } = createClient({
          baseUrl: "https://example.test",
          fetch,
        }).items;

        const [attempt] = await Promise.allSettled([submit({ body })]);

        expect(attempt.status).toBe(valid ? "fulfilled" : "rejected");
        expect(
          attempt.status === "rejected" && attempt.reason instanceof TypeError
        ).toBe(!valid);
        expect(fetch).toHaveBeenCalledTimes(Number(valid));

        const reply =
          attempt.status === "fulfilled"
            ? attempt.value
            : await submit({ body: values(min) });

        expect(reply).toMatchObject({
          status: 200,
          body: valid ? { kind: "decoded", data: body } : { kind: "invalid" },
        });
        expect(fetch).toHaveBeenCalledOnce();
      })
        .settings({ testCases: 24 })
        .databaseKey(`sta.array-bounds.${min}.${max}`)
        .run();
    }
  );
});
