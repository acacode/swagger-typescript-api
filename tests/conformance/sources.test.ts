import { assert, describe, expect, it } from "vitest";

import * as Sta from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import { doc, schemaVersions } from "../support.ts";
import { call, modelClient } from "./client.ts";
import { validationIssues, invalidType } from "./issues.ts";
import { checkAllTransitions } from "./trace.ts";
import type { Observation } from "./trace.ts";
import { parts, transport } from "./transport.ts";

const baseline = ["2.0", "3.0.4"] as const;
const versions = [...baseline, ...schemaVersions] as const;

type Version = (typeof versions)[number];

const text = { type: "string" };
const flags = { Default: null, Disabled: false, Enabled: true };
const initial = { input: "None", result: "Idle" };

function record(trace: Observation[], input: Raw, result: Raw | string) {
  const state = { input: { Some: input }, result };
  trace.push(
    { action: "run", args: [input], state },
    { action: "reset", args: [], state: initial }
  );
}

function scalar(version: Version, location: string) {
  const schema = version === "2.0" ? text : { schema: text };

  return { name: "v", in: location, ...schema };
}

function reference(version: Version, key = "V") {
  return version === "2.0"
    ? `/parameters/${key}`
    : `/components/parameters/${key}`;
}

function document(version: Version, parameters: Raw, paths: Raw) {
  const dialect =
    version === "2.0"
      ? { swagger: version, parameters }
      : { openapi: version, components: { parameters } };

  return doc({ ...dialect, info: { title: "Sources", version: "1" }, paths });
}

// Inspect the public operation view before code generation. For duplicates the
// diagnostic belongs to the second list entry, even if it is a reference.
async function inspect(
  version: Version,
  definition: Raw,
  scope = "Operation",
  first?: Raw
) {
  const second = { $ref: `#${reference(version)}` };
  const entries = first ? [first, second] : [second];
  const split = { PathItem: entries.length, Operation: 0, Across: 1 }[scope];
  const path = definition["in"] === "path" ? "/{v}" : "/items";

  const post = {
    parameters: entries.slice(split),
    responses: { 204: { description: "Sent" } },
  };

  const item = { parameters: entries.slice(0, split), post };

  const source = document(version, { V: definition }, { [path]: item });

  const operations: Sta.OperationView[] = [];

  const generation = await Sta.generate({
    source,
    client: false,
    plugins: [
      {
        name: "observe",
        transformOperation(operation) {
          operations.push(operation);

          return {};
        },
      },
    ],
  });

  expect(operations).toHaveLength(generation.ok ? 1 : 0);

  return { ...generation, bindings: operations[0]?.parameters };
}

async function lists(version: Version, trace: Observation[]) {
  const query = scalar(version, "query");
  const header = scalar(version, "header");
  const paths: Raw = {};
  const parameters: Raw = {};
  const calls = [];

  function operation(key: string, field: Raw, inherited: Raw[] = []) {
    const operationId = `op${key}`;
    const suffix = field["in"] === "path" ? "/{v}" : "";
    parameters[key] = field;
    paths[`/${operationId}${suffix}`] = {
      parameters: inherited,
      post: {
        operationId,
        tags: ["wire"],
        parameters: [{ $ref: `#${reference(version, key)}` }],
        responses: { 204: { description: "Sent" } },
      },
    };

    return `wire.${operationId}`;
  }

  const pairs = {
    Same: [query, query],
    HeaderCase: [{ ...header, name: "V" }, header],
    QueryCase: [{ ...query, name: "V" }, query],
    SeparateLocations: [query, header],
  } as const;

  for (const [pair, [first, second]] of Object.entries(pairs)) {
    operation(pair, second, [{ ...first, required: true }]);
  }

  // Header names ignore case. Both query spellings and both locations survive.
  calls.push(
    call("wire.opSame", ""),
    call("wire.opSame", '{query: {v: "second"}}'),
    call("wire.opHeaderCase", ""),
    call("wire.opHeaderCase", '{headers: {v: "second"}}'),
    call("wire.opQueryCase", '{query: {V: "first", v: "second"}}'),
    call("wire.opQueryCase", '{query: {v: "second"}}', [2741, "query"]),
    call(
      "wire.opSeparateLocations",
      '{query: {v: "first"}, headers: {v: "second"}}'
    ),
    call("wire.opSeparateLocations", '{headers: {v: "second"}}', [
      2741,
      '{headers: {v: "second"}}',
    ])
  );

  const pointers = new Map([
    ["/paths/~1items/parameters/1", "PathItem"],
    ["/paths/~1items/post/parameters/1", "Operation"],
  ]);

  for (const scope of ["PathItem", "Operation", "Across"]) {
    for (const [pair, [first, second]] of Object.entries(pairs)) {
      const input = { Lists: [scope, pair] };

      const result = await inspect(version, second, scope, {
        ...first,
        required: true,
      });

      if (result.bindings) {
        assert.deepStrictEqual(result.diagnostics, []);

        const bindings = result.bindings.map(
          ({ name, in: location, required }) => {
            assert.include(required ? first : second, {
              name,
              in: location,
            });

            return required;
          }
        );

        record(trace, input, { Bindings: bindings });
      } else {
        assert.lengthOf(result.diagnostics, 1);
        assert.include(result.diagnostics[0], {
          code: "INPUT_PARAMETER",
          severity: "error",
        });
        const at = pointers.get(result.diagnostics[0]?.source?.pointer ?? "");
        assert.isDefined(at);
        record(trace, input, { Duplicate: at });
      }
    }
  }

  for (const [flag, required] of Object.entries(flags)) {
    const field = {
      ...scalar(version, "path"),
      ...(required !== null && { required }),
    };

    const { bindings, diagnostics } = await inspect(version, field);
    const method = operation(flag, field);
    calls.push(
      call(method, '{path: {v: "value"}}'),
      call(method, "{path: {}}", [2741, "path"])
    );
    const binding = bindings?.[0];
    assert.isDefined(binding);
    expect(bindings).toMatchObject([{ name: "v", in: "path" }]);
    assert.isAtMost(diagnostics.length, 1);

    for (const diagnostic of diagnostics) {
      expect(diagnostic).toMatchObject({
        code: "INPUT_PARAMETER",
        severity: "warning",
        source: { pointer: `${reference(version)}/required` },
      });
    }

    record(
      trace,
      { Path: flag },
      { PathRequired: [binding.required, diagnostics.length === 1] }
    );
  }

  const { check } = await modelClient(document(version, parameters, paths));
  await check(calls.join("\n"));
}

const urlEncoded = "application/x-www-form-urlencoded";
const multipart = "multipart/form-data";

async function observe(request: Request, index: number, media: string | null) {
  const base = `https://wire.test/op${index}`;
  const type = request.headers.get("Content-Type");

  if (media === null) {
    assert.isNull(request.body);
    assert.isNull(type);
    assert.isTrue(request.url === base || request.url.startsWith(`${base}?v=`));

    return request.url.slice(base.length + 1);
  }

  expect(request.url).toBe(base);

  if (media === urlEncoded) {
    expect(type).toBe(urlEncoded);

    return Buffer.from(await request.arrayBuffer()).toString("latin1");
  }

  const entries = await parts(request);

  return entries
    .map(({ headers, bytes }) => {
      expect({ ...headers }).toStrictEqual({
        "content-disposition": 'form-data; name="v"',
      });

      return `v=${Buffer.from(bytes).toString("latin1")}`;
    })
    .join("&");
}

function tooShort(minimum: number, ...path: string[]) {
  const issue = {
    code: "too_small" as const,
    origin: "string",
    minimum,
    inclusive: true,
    path,
  };

  return validationIssues(issue);
}

function scalarRejection(
  target: string,
  flag: string,
  required: boolean,
  sample: string
) {
  if (required && sample === "Missing") {
    return target === "Query" || target === "ModernQuery"
      ? { reason: "Missing query parameter v" }
      : {
          reason: "Invalid request body",
          inspect: validationIssues(invalidType("string", "v")),
        };
  }

  if (sample !== "Blank" || flag === "Enabled" || target === "ModernQuery") {
    return {};
  }

  return target === "Query"
    ? { reason: "Invalid query parameter v", inspect: tooShort(1) }
    : { reason: "Invalid request body", inspect: tooShort(1, "v") };
}

async function scalars(version: Version, trace: Observation[]) {
  const targets =
    version === "2.0"
      ? { Query: null, UrlEncoded: urlEncoded, Multipart: multipart }
      : { ModernQuery: null };

  const cases = Object.entries(targets).flatMap(([target, media]) =>
    Object.entries(flags).flatMap(([flag, allowEmptyValue]) =>
      [false, true].map((required) => {
        const parameter = {
          ...scalar(version, media === null ? "query" : "formData"),
          required,
          ...(allowEmptyValue !== null && { allowEmptyValue }),
        };

        const operation = {
          parameters: [parameter],
          ...(media !== null && { consumes: [media] }),
        };

        return { target, media, flag, required, operation };
      })
    )
  );

  const samples = { Missing: {}, Blank: { v: "" }, Text: { v: "yes" } };

  const calls = cases.flatMap(({ media, required }, index) => {
    const slot = media === null ? "query" : "body";
    const inputs = { ...samples, Invalid: { v: false } };

    return Object.entries(inputs).map(([name, field]) => {
      const error = name === "Invalid" ? ([2322, '"v"'] as const) : undefined;

      return call(
        `wire.op${index}`,
        JSON.stringify({ [slot]: field }),
        required && name === "Missing" ? [2741, JSON.stringify(slot)] : error
      );
    });
  });

  const send = await transport(
    version,
    cases.map(({ operation }) => operation),
    calls.join("\n")
  );

  const fields = new Map([
    ["", "Missing"],
    ["v=", "Blank"],
    ["v=yes", "Text"],
  ]);

  for (const [index, { target, media, flag, required }] of cases.entries()) {
    for (const [sample, field] of Object.entries(samples)) {
      const input = { Scalar: [target, flag, required, sample] };

      const failure = scalarRejection(target, flag, required, sample);

      const { hooks, request } = await send(
        index,
        media === null ? { query: field } : { body: field },
        failure.reason,
        failure.inspect
      );

      if (request) {
        assert.strictEqual(hooks, "authorize,fetch");
        const wire = await observe(request, index, media);
        const token = fields.get(wire);
        assert.isDefined(token, wire);
        record(trace, input, { AuthorizeFetch: token });
      } else {
        assert.strictEqual(hooks, "");
        record(trace, input, "Rejected");
      }
    }
  }
}

describe("Parameter sources", () => {
  it.each(schemaVersions)(
    "checks overrides and blanks in %s",
    { timeout: 60_000 },
    async (oas) => {
      const trace: Observation[] = [
        { action: "init", args: [], state: initial },
      ];

      for (const version of [...baseline, oas]) {
        await lists(version, trace);
        await scalars(version, trace);
      }

      expect(trace).toHaveLength(271);
      await expect(checkAllTransitions("sources", trace)).resolves.toBe(174);
    }
  );

  it.each(versions)(
    "diagnoses malformed declarations at the referenced field in %s",
    async (version) => {
      async function invalid(parameter: Raw, suffix: string) {
        const result = await inspect(version, parameter);
        const source = { pointer: reference(version) + suffix };
        const error = { code: "INPUT_PARAMETER", severity: "error", source };
        // The graph also reports non-schema values before reading parameters.
        const warning = { code: "SCHEMA_INVALID", severity: "warning", source };

        const diagnostics =
          parameter["items"] === null ? [warning, error] : [error];

        expect(result).toMatchObject({ ok: false, diagnostics });
      }

      const query = scalar(version, "query");
      await invalid({ ...query, required: 1 }, "/required");
      await invalid(
        { ...scalar(version, "path"), required: null },
        "/required"
      );
      await invalid({ ...query, allowEmptyValue: "true" }, "/allowEmptyValue");
      await invalid(
        { ...scalar(version, "header"), allowEmptyValue: false },
        "/allowEmptyValue"
      );
      await invalid({ ...query, in: "headers" }, "/in");

      if (version === "2.0") {
        await invalid({ ...query, in: "cookie" }, "/in");
        await invalid(
          { ...query, in: "formData", allowEmptyValue: null },
          "/allowEmptyValue"
        );
        await invalid(
          { name: "v", in: "body", schema: text, required: "true" },
          "/required"
        );

        for (const location of ["query", "formData", "path", "header"]) {
          const array = {
            name: "v",
            in: location,
            required: true,
            type: "array",
          };

          await invalid(array, "/items");
          await invalid({ ...array, items: null }, "/items");
          await invalid({ ...array, items: { type: "array" } }, "/items/items");
        }
      }
    }
  );

  it("reports only declared string bounds on referenced Swagger parameters", async () => {
    for (const location of ["query", "formData"]) {
      const field = { ...scalar("2.0", location), allowEmptyValue: false };
      const implicit = await inspect("2.0", field);
      expect(implicit).toMatchObject({ ok: true, diagnostics: [] });

      for (const minLength of [0, 1, 2]) {
        const explicit = await inspect("2.0", { ...field, minLength });
        expect(explicit).toMatchObject({
          ok: true,
          diagnostics: [
            {
              code: "SCHEMA_APPROXIMATION",
              severity: "warning",
              source: { pointer: "/parameters/V" },
            },
          ],
        });
      }
    }
  });

  it("keeps stricter string bounds, body schemas and header values independent", async () => {
    const query = scalar("2.0", "query");

    const send = await transport("2.0", [
      { parameters: [{ ...query, minLength: 0 }] },
      { parameters: [{ ...query, minLength: 2 }] },
      { parameters: [{ ...query, minLength: 2, allowEmptyValue: true }] },
      {
        parameters: [
          { name: "v", in: "body", schema: text },
          scalar("2.0", "header"),
        ],
      },
    ]);

    const invalid = [
      ["", 1],
      ["a", 2],
      ["", 2],
    ] as const;

    for (const [index, [v, minimum]] of invalid.entries()) {
      await expect(
        send(
          index,
          { query: { v } },
          "Invalid query parameter v",
          tooShort(minimum)
        )
      ).resolves.toStrictEqual({ hooks: "" });
    }

    const { request } = await send(3, { headers: { v: "" }, body: "" });
    assert.isDefined(request);
    expect(request.headers.get("v")).toBe("");
    await expect(request.text()).resolves.toBe('""');
  });
});
