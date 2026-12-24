import { assert, describe, expect, it } from "vitest";
import * as z from "zod/mini";

import type { JsonValue, Raw } from "../../src/ir.ts";
import { useJsonSchemaRs, validateBatch } from "../property/jsonschema-rs.ts";
import { schemaVersions } from "../support.ts";
import { call } from "./client.ts";
import { invalidType, validationIssues } from "./issues.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { modelTransport } from "./transport.ts";

const integer = { type: "integer" };

const policies = {
  Omitted: {},
  Open: { items: true },
  Integers: { items: integer },
};

const probes = ["prefix", "count", "closed", "typed"] as const;

type Probe = (typeof probes)[number];

function* declarations(reverse: boolean) {
  for (const [items, rest] of Object.entries(policies)) {
    for (const minimum of [0, 1]) {
      const prefix = {
        type: "array",
        prefixItems: [{ type: "string" }],
        ...rest,
      };

      const count = {
        type: "array",
        contains: { type: "integer", minimum: 1 },
        minContains: minimum,
        maxContains: 1,
      };

      const anyOf = reverse ? [count, prefix] : [prefix, count];

      // true contributes no indices and keeps the outer closure reachable
      // when both branches fail. Every uncovered index must then fail.
      const closed = {
        type: "array",
        anyOf: [true, ...anyOf],
        unevaluatedItems: false,
      };

      const typed = { type: "array", anyOf, unevaluatedItems: integer };

      yield { items, minimum, schemas: { prefix, count, closed, typed } };
    }
  }
}

const cells = ["Positive", "Negative", "Text"] as const;

type Cell = (typeof cells)[number];

function* arrays(): Generator<Cell[]> {
  yield [];

  for (const a of cells) {
    yield [a];

    for (const b of cells) {
      yield [a, b];

      for (const c of cells) {
        yield [a, b, c];
      }
    }
  }
}

const samples = [...arrays()].map((sample) => {
  const [a = "Missing", b = "Missing", c = "Missing"] = sample;

  const values = sample.map((cell, index) => {
    const n = index + 1;

    return { Positive: n, Negative: -n, Text: `t${n}` }[cell];
  });

  return { a, b, c, values };
});

const countIssue = {
  code: "custom" as const,
  path: [],
  message: "Array does not satisfy the contains count",
};

const prefixIssue = (i: number) =>
  invalidType(i === 0 ? "string" : "number", i);

function rejected(
  error: TypeError,
  expected: (i: number) => ReturnType<typeof invalidType>
) {
  assert.instanceOf(error.cause, z.core.$ZodError);

  const indices = error.cause.issues.map(({ path }) => z.int().parse(path[0]));
  assert.strictEqual(new Set(indices).size, indices.length);
  validationIssues(...indices.map(expected))(error);

  return indices;
}

type Post = (
  probe: Probe,
  inspect: (error: TypeError) => void
) => Promise<boolean>;

async function observe(post: Post, reverse: boolean) {
  let invalid: number[] = [];
  let remaining: number[] = [];
  let result: "Neither" | { Checked: number[] } = { Checked: [] };

  await post("prefix", (error) => {
    invalid = rejected(error, prefixIssue);
  });

  const counted = await post("count", validationIssues(countIssue));

  await post("closed", (error) => {
    remaining = rejected(error, (i) => invalidType("never", i));
  });

  await post("typed", (error) => {
    assert.instanceOf(error.cause, z.core.$ZodError);

    if (error.cause.issues[0]?.code === "invalid_union") {
      const prefix = invalid.map(prefixIssue);
      const count = [countIssue];
      const errors = reverse ? [count, prefix] : [prefix, count];
      validationIssues({ code: "invalid_union", path: [], errors })(error);
      result = "Neither";
    } else {
      result = { Checked: rejected(error, (i) => invalidType("number", i)) };
    }
  });

  return {
    invalid: invalid.toSorted((a, b) => a - b),
    counted,
    remaining,
    result,
  };
}

async function wire(request: Request, body: JsonValue[]) {
  assert.strictEqual(request.headers.get("Content-Type"), "application/json");
  const bytes = new Uint8Array(await request.arrayBuffer());
  expect(bytes).toStrictEqual(new TextEncoder().encode(JSON.stringify(body)));
}

function operation(schema: Raw) {
  const content = { "application/json": { schema } };

  return { requestBody: { required: true, content } };
}

const initial = {
  input: "None",
  invalid: [],
  counted: false,
  remaining: [],
  result: "Neither",
};

describe.each(schemaVersions)("OpenAPI %s array annotations", (openapi) => {
  it.each([false, true])(
    "tracks the indices retained by anyOf (reversed = %s)",
    { timeout: 30_000 },
    async (reverse) => {
      const groups = [...declarations(reverse)];

      const operations = groups.flatMap(({ schemas }) =>
        probes.map((probe) => operation(schemas[probe]))
      );

      const { send, check } = await modelTransport(openapi, operations);

      const calls = operations.map((_, index) =>
        call(`wire.op${index}`, "{body: 1}", [2322, "body"])
      );

      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      const body: JsonValue[] = [];

      for (const [group, { items, minimum, schemas }] of groups.entries()) {
        const reference = new Map<Probe, boolean[]>();

        if (useJsonSchemaRs) {
          const instances = samples.map(({ values }) => values);

          for (const probe of probes) {
            reference.set(
              probe,
              await validateBatch({ schema: schemas[probe] }, instances)
            );
          }
        }

        for (const [sample, { a, b, c, values }] of samples.entries()) {
          body.splice(0, body.length, ...values);
          const input = { a, b, c, items, minimum };

          const observation = await observe(async (probe, inspect) => {
            const index = group * probes.length + probes.indexOf(probe);

            const { request, hooks } = await send(
              index,
              { body },
              "Invalid request body",
              inspect
            );

            assert.strictEqual(hooks, request ? "authorize,fetch" : "");

            // The prefix tuple expresses the full rule. Counts and the set of
            // evaluated indices can only be decided for a concrete value.
            if (request || probe === "prefix") {
              calls.push(
                call(
                  `wire.op${index}`,
                  JSON.stringify({ body }),
                  request
                    ? undefined
                    : [2322, a === "Text" ? '"body"' : String(values[0])]
                )
              );
            }

            if (request) {
              assert.strictEqual(request.url, `https://wire.test/op${index}`);
              await wire(request, values);
            }

            if (useJsonSchemaRs) {
              assert.strictEqual(
                request !== undefined,
                reference.get(probe)?.[sample],
                JSON.stringify({ probe, input })
              );
            }

            return request !== undefined;
          }, reverse);

          expect(body).toStrictEqual(values);
          const state = { input: { Some: input }, ...observation };
          trace.push(
            { action: "parse", args: [input], state },
            { action: "reset", args: [], state: initial }
          );
        }
      }

      expect(trace).toHaveLength(481);
      await expect(checkAllTransitions("indices", trace)).resolves.toBe(480);
      await check(calls.join("\n"));
    }
  );
});
