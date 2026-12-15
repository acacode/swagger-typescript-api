import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { assert, describe, expect, it, vi } from "vitest";
import * as z from "zod/mini";

import { writeFiles } from "../../src/index.ts";
import type {
  ClientOptions,
  Decoded,
  HttpCase,
} from "../../src/runtime/types.ts";
import { doc, pets, schemaVersions } from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
import { invalidType, validationIssues } from "./issues.ts";
import type { ExpectedIssue } from "./issues.ts";
import { leanExamples } from "./lean.ts";

const result = z.nullable(z.string());
const sample = z.object({ token: z.string(), full: result, bounded: result });

const full = { $ref: "#/components/schemas/Integer" };
const bounded = { allOf: [full, { minimum: -2 }, { maximum: 7 }] };

const content = {
  "application/json": {
    schema: { type: "object", properties: { full, bounded } },
  },
};

type Reply = HttpCase<"200", 200, Decoded<"application/json", object>>;

type CreateClient = (options: ClientOptions) => {
  numbers: { echo: (input: { body: object }) => Promise<Reply> };
};

async function generate(openapi: string) {
  const source = doc({
    openapi,
    info: { title: "Integers", version: "1" },
    components: { schemas: { Integer: { type: "integer", format: "int64" } } },
    paths: {
      "/numbers": {
        post: {
          operationId: "echo",
          requestBody: { required: true, content },
          responses: { 200: { description: "Echo", content } },
        },
      },
    },
  });

  const directory = await temporaryClientDirectory();

  await writeFiles(await pets({ source }), { directory });

  return await vi.importActual<{ createClient: CreateClient }>(
    pathToFileURL(join(directory, "index.ts")).href
  );
}

function integerIssues(
  example: z.infer<typeof sample>,
  key: "full" | "bounded"
) {
  const issues: ExpectedIssue[] = [];
  const path = [key];

  if (example.full === null) {
    const bound = { origin: "bigint", inclusive: true, path };

    if (example.token === "-9223372036854775809") {
      issues.push({ ...bound, code: "too_small" });
    } else if (example.token === "9223372036854775808") {
      issues.push({ ...bound, code: "too_big" });
    } else {
      issues.push(invalidType("bigint", key));
    }
  }

  // The allOf branches check the numeric value even when int64 conversion fails.
  const numeric = Number(example.token);

  if (key === "bounded" && (numeric < -2 || numeric > 7)) {
    issues.push({ code: "custom", path });
  }

  return validationIssues(...issues);
}

describe.each(schemaVersions)("OpenAPI %s signed integers", (openapi) => {
  it.runIf(process.env["STA_LEAN"] === "1")(
    "decodes exact decimal tokens and sends the same integers as JSON numbers",
    { timeout: 60_000 },
    async () => {
      const cases = await leanExamples("Integers", z.array(sample));

      expect(new Set(cases.map(({ token }) => token)).size).toBe(25);

      const { createClient } = await generate(openapi);

      let response = "";
      let wire = "";

      const { echo } = createClient({
        baseUrl: "https://example.test",
        async fetch(message) {
          wire = await new Request(message).text();

          return new Response(response || wire, {
            headers: { "Content-Type": "application/json" },
          });
        },
      }).numbers;

      for (const example of cases) {
        for (const key of ["full", "bounded"] as const) {
          const expected = example[key];

          response = `{"${key}":${example.token}}`;

          const reply = await echo({ body: {} });

          expect(reply).toMatchObject({ status: 200, match: "200" });

          if (expected === null) {
            assert(reply.body.kind === "invalid", response);
            integerIssues(example, key)(reply.body);

            continue;
          }

          assert(reply.body.kind === "decoded", response);
          expect(reply.body.data).toStrictEqual({
            [key]: BigInt(expected),
          });

          response = "";

          const roundTrip = await echo({ body: reply.body.data });

          expect(wire).toBe(`{"${key}":${expected}}`);
          expect(roundTrip.body).toStrictEqual(reply.body);
        }
      }
    }
  );
});
