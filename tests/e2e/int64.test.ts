import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { Hegel } from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { describe, expect, it, vi } from "vitest";
import type * as z from "zod/mini";

import * as Sta from "../../src/index.ts";
import type { Raw } from "../../src/ir.ts";
import type { ClientOptions, HttpCase } from "../../src/runtime/types.ts";
import { consumerDiagnostics } from "../consumer.ts";
import {
  contents,
  doc,
  fetchModes,
  generateForMode,
  pets,
} from "../support.ts";
import { temporaryClientDirectory } from "../temporary.ts";
import { runExample } from "./process.ts";

const int64 = { type: "integer", format: "int64" };
const id = { $ref: "#/components/schemas/Id" };
const limit = { $ref: "#/components/schemas/Limit" };
const nullableId = { anyOf: [id, { type: "null" }] };
const ids = { type: "array", items: id };
const positive = { type: "integer", minimum: 1 };
const entry = { type: "object", required: ["id"], properties: { id } };
const positiveEntry = { ...entry, properties: { id: positive } };

const opposing = [
  { ...entry, properties: { id, count: positive } },
  { ...entry, properties: { id: positive, count: id } },
];

const alternatives = [
  { properties: { id } },
  { properties: { nested: entry } },
  { properties: { ignored: id }, required: ["missing"] },
  ids,
  id,
];

const min = -9_223_372_036_854_775_808n;
const max = 9_223_372_036_854_775_807n;

function integerMedia(multipleOf: number) {
  const schema = { type: "integer", multipleOf };

  return {
    "application/json": { schema },
    "application/yaml": { schema },
    "text/plain": { schema },
  };
}

const content = {
  "application/json": { schema: { $ref: "#/components/schemas/Batch" } },
};

const source = doc({
  openapi: "3.1.0",
  paths: {
    "/batches/{id}": {
      put: {
        operationId: "save",
        parameters: [
          { in: "path", name: "id", required: true, schema: id },
          { in: "query", name: "ids", schema: ids },
          { in: "header", name: "x-owner", schema: int64 },
        ],
        requestBody: { required: true, content },
        responses: { 200: { description: "Saved", content } },
      },
    },
  },
  components: {
    schemas: {
      Id: int64,
      Entry: {
        allOf: [
          { properties: { id } },
          { properties: { id: { minimum: 0 }, label: { type: "string" } } },
        ],
      },
      Batch: {
        type: "object",
        required: ["ids"],
        properties: {
          ids,
          unique: { ...ids, uniqueItems: true, contains: { const: 1 } },
          entry: { $ref: "#/components/schemas/Entry" },
          row: {
            allOf: [
              { prefixItems: [id, id] },
              { prefixItems: [positive], items: positive },
            ],
          },
          totals: {
            allOf: [{ additionalProperties: positive }, { properties: { id } }],
          },
          counters: {
            allOf: [
              { properties: { count: positive }, additionalProperties: id },
              { additionalProperties: positive },
            ],
          },
          metrics: {
            type: "object",
            properties: { label: { type: "string" } },
            allOf: [
              {
                patternProperties: { "^count": id, Positive$: positive },
              },
            ],
            unevaluatedProperties: id,
          },
          readings: {
            type: "object",
            allOf: [
              {
                patternProperties: {
                  Total$: { type: "number", minimum: 1, multipleOf: 7 },
                  Exact$: { enum: [7, 14] },
                },
              },
              {
                patternProperties: {
                  "^count": id,
                  "^name": { type: "string" },
                },
              },
            ],
            unevaluatedProperties: false,
          },
          groups: {
            type: "object",
            patternProperties: {
              "^group": { allOf: [entry] },
              Positive$: positiveEntry,
            },
            additionalProperties: false,
          },
          counts: {
            type: "object",
            allOf: [
              {
                patternProperties: { "^count": positive },
                additionalProperties: positive,
              },
              { patternProperties: { Local$: true }, additionalProperties: id },
            ],
          },
          labels: {
            type: "object",
            properties: { count: positive },
            patternProperties: { "^count": id },
            additionalProperties: false,
          },
          measurements: {
            type: "object",
            allOf: [
              { properties: { count: positive, label: positive } },
              {
                patternProperties: { "^count": id, "^label": true },
                additionalProperties: id,
              },
            ],
          },
          even: {
            allOf: [
              { items: { properties: { id: { multipleOf: 2 } } } },
              { items: { properties: { id } } },
            ],
          },
          count: { type: "integer" },
          date: { type: "string", format: "date-time" },
          total: { type: "number", format: "int64" },
          page: { ...int64, minimum: 0, multipleOf: 2 },
          weight: { allOf: [id, { minimum: 0, multipleOf: 2.5 }] },
          sequence: { allOf: [id, { type: "integer", minimum: 0 }] },
          revision: { ...id, const: 7 },
          state: { ...int64, enum: [-1, 1] },
          version: { ...int64, const: 2 },
          anyId: { ...int64, anyOf: [{ type: "integer" }, { type: "null" }] },
          oneId: { ...int64, oneOf: [{ type: "integer" }, { type: "string" }] },
          inherited: { allOf: [id, { anyOf: [positive, { type: "null" }] }] },
          overlapping: { ...int64, oneOf: [positive, { type: "number" }] },
          ambiguous: { oneOf: [id, { type: "number" }] },
          choice: { oneOf: [entry, positiveEntry] },
          choices: { type: "array", items: { anyOf: alternatives } },
          reversed: {
            type: "array",
            items: { anyOf: alternatives.toReversed() },
          },
          unrestricted: { anyOf: [true, id] },
          constrained: {
            ...positive,
            anyOf: [positive, id],
          },
          records: {
            type: "array",
            items: {
              properties: { id: positive, total: true },
              anyOf: [true, { properties: { id, total: id } }],
            },
          },
          opposing: { anyOf: opposing },
          constrainedPair: { ...positiveEntry, anyOf: opposing },
          measurement: {
            oneOf: [
              {
                ...entry,
                properties: {
                  id: { ...int64, minimum: 0 },
                  count: { type: "integer" },
                },
              },
              {
                ...entry,
                properties: { id: { type: "integer", maximum: -1 } },
              },
            ],
          },
          entries: {
            type: "array",
            items: entry,
            not: { items: positiveEntry },
          },
          excluded: { ...int64, not: { const: 7 } },
          ["__proto__"]: int64,
        },
      },
    },
  },
});

interface Client {
  batches: {
    save: (input: {
      path: { id: bigint };
      query?: { ids: bigint[] };
      headers?: { "x-owner": bigint };
      body: object;
    }) => Promise<HttpCase<string, number, unknown>>;
  };
}

async function generate() {
  const directory = await temporaryClientDirectory();
  const result = await pets({ source });
  await Sta.write(result, { directory });

  return await vi.importActual<{
    BatchSchema: z.ZodMiniType;
    EntrySchema: z.ZodMiniType;
    createClient: (options: ClientOptions) => Client;
  }>(pathToFileURL(join(directory, "index.ts")).href);
}

async function create(fetch: typeof globalThis.fetch) {
  const { createClient } = await generate();

  return createClient({ baseUrl: "https://api.example", fetch }).batches.save;
}

const json = (text: string) =>
  new Response(text, { headers: { "content-type": "application/json" } });

describe("Signed int64 wire values (#687)", () => {
  it("keeps required int64 projections in alternatives without changing oneOf match counts", async () => {
    const value = 9_007_199_254_740_993n;
    const wire = `{"ids":[],"anyId":${value},"oneId":${value},"inherited":${value},"overlapping":-1}`;

    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(json(wire));

    const save = await create(fetch);
    const path = { id: 1n };

    const body = {
      ids: [],
      anyId: value,
      oneId: value,
      inherited: value,
      overlapping: -1n,
    };

    await expect(
      save({ path, body: { ...body, overlapping: value } })
    ).rejects.toThrow("Invalid request body");
    await expect(
      save({ path, body: { ...body, inherited: -1n } })
    ).rejects.toThrow("Invalid request body");
    expect(fetch).not.toHaveBeenCalled();
    await expect(save({ path, body })).resolves.toMatchObject({
      body: { kind: "decoded", data: body },
    });
    const [request] = fetch.mock.calls[0] ?? [];
    await expect(new Request(request ?? "").text()).resolves.toBe(wire);
  });

  it("counts integer literals and compares unique items before rounding", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(json(`{"ids":[],"unique":[1,${max},${max - 1n}]}`))
      .mockResolvedValueOnce(json(`{"ids":[],"unique":[1,${max},${max}.0]}`));

    const save = await create(fetch);
    const path = { id: 1n };
    const body = { ids: [], unique: [1n, max, max - 1n] };
    await expect(save({ path, body })).resolves.toMatchObject({
      body: { kind: "decoded", data: body },
    });
    await expect(save({ path, body })).resolves.toMatchObject({
      body: { kind: "invalid" },
    });
    await expect(
      save({ path, body: { ids: [], unique: [1n, 1] } })
    ).rejects.toThrow("Invalid request body");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("combines int64 fields with constraints from other object branches", async () => {
    const { EntrySchema } = await generate();
    expect(
      EntrySchema.parse({ id: 1, label: "ok", extra: true })
    ).toStrictEqual({
      id: 1n,
      label: "ok",
      extra: true,
    });
    expect(EntrySchema.safeParse({ id: -1 }).success).toBeFalsy();
    expect(EntrySchema.safeParse({ id: 1, label: false }).success).toBeFalsy();
  });

  it("validates overlapping int64 conversions in requests and responses without rounding", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        json('{"ids":[],"entry":{"id":1},"even":[{"id":9223372036854775806}]}')
      );

    const save = await create(fetch);
    const path = { id: 1n };
    const body = { ids: [], entry: { id: 1n }, even: [{ id: max - 1n }] };
    await expect(
      save({ path, body: { ids: [], entry: { id: -1n } } })
    ).rejects.toThrow("Invalid request body");
    expect(fetch).not.toHaveBeenCalled();
    await expect(save({ path, body })).resolves.toMatchObject({
      body: { kind: "decoded", data: body },
    });

    for (const response of [
      '{"ids":[],"entry":{"id":-1}}',
      '{"ids":[],"weight":9007199254740991}',
      '{"ids":[],"even":[{"id":9223372036854775807}]}',
    ]) {
      fetch.mockResolvedValueOnce(json(response));
      await expect(save({ path, body })).resolves.toMatchObject({
        body: { kind: "invalid" },
      });
    }
  });

  it("applies int64 only where tuple and dictionary constraints overlap", async () => {
    const save = await create(async (message) =>
      json(await new Request(message).text())
    );

    const path = { id: 1n };

    const body = {
      ids: [],
      row: [1n, max, 3],
      totals: { id: max, count: 2 },
      counters: { id: max, count: 2 },
    };

    await expect(save({ path, body })).resolves.toMatchObject({
      body: { kind: "decoded", data: body },
    });

    for (const invalid of [
      { row: [1n, 0n] },
      { row: [1n, 2n, 3n] },
      { totals: { id: 0n } },
      { totals: { count: 2n } },
      { counters: { count: 2n } },
    ]) {
      await expect(
        save({ path, body: { ids: [], ...invalid } })
      ).rejects.toThrow("Invalid request body");
    }
  });

  it("combines int64 conversions from matching anyOf branches in either order", async () => {
    const save = await create(async (request) =>
      json(await new Request(request).text())
    );

    const choices = [
      max,
      [min, 42n],
      { id: max, nested: { id: min }, ignored: 7 },
    ];

    const body = { ids: [], choices, reversed: choices, unrestricted: min };
    await expect(save({ path: { id: 1n }, body })).resolves.toMatchObject({
      body: { kind: "decoded", data: body },
    });
  });

  it("respects sibling integer constraints when anyOf also matches int64", async () => {
    const { BatchSchema, createClient } = await generate();

    const reply = json(
      '{"ids":[],"constrained":42,"records":[{"id":1,"total":9223372036854775807},{"id":2,"total":3}]}'
    );

    const client = createClient({
      baseUrl: "https://api.example",
      fetch: vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(reply),
    });

    const { body } = await client.batches.save({
      path: { id: 1n },
      body: { ids: [] },
    });

    const data = {
      ids: [],
      constrained: 42n,
      records: [
        { id: 1, total: max },
        { id: 2, total: 3n },
      ],
    };

    expect(body).toStrictEqual({
      kind: "decoded",
      contentType: "application/json",
      data,
    });
    expect(BatchSchema.parse(data)).toStrictEqual(data);
  });

  it("preserves the int64 from the alternative allowed by a sibling", async () => {
    const save = await create(async (request) =>
      json(await new Request(request).text())
    );

    const body = { ids: [], constrainedPair: { id: 42, count: max } };
    await expect(save({ path: { id: 1n }, body })).resolves.toMatchObject({
      body: { kind: "decoded", data: body },
    });
  });

  it("keeps a valid anyOf representation when conversions conflict", async () => {
    const { BatchSchema } = await generate();
    expect(
      BatchSchema.parse({ ids: [], opposing: { id: 1, count: 2 } })
    ).toStrictEqual({
      ids: [],
      opposing: { id: 1n, count: 2 },
    });

    expect(
      BatchSchema.safeParse({ ids: [], opposing: "invalid" })
    ).toMatchObject({
      success: false,
      error: { issues: [{ code: "invalid_union", path: ["opposing"] }] },
    });
  });

  it("checks nested integers against oneOf and not before sending JSON", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (request) =>
      json(await new Request(request).text())
    );

    const save = await create(fetch);
    const path = { id: 1n };

    for (const [field, value] of [
      ["choice", { id: 1n }],
      ["entries", [{ id: 1n }]],
    ] as const) {
      const body = { ids: [], [field]: value };
      await expect(save({ path, body })).rejects.toMatchObject({
        message: "Invalid request body",
        cause: { issues: [{ path: [field] }] },
      });
    }

    expect(fetch).not.toHaveBeenCalled();

    const valid = { id: min + 1n };
    const body = { ids: [], choice: valid, entries: [valid] };
    await expect(save({ path, body })).resolves.toMatchObject({
      body: { kind: "decoded", data: body },
    });
  });

  it("checks the original types of fields in the matching oneOf branch", async () => {
    const { BatchSchema, createClient } = await generate();

    const fetch = vi.fn<typeof globalThis.fetch>(async (request) =>
      json(await new Request(request).text())
    );

    const { save } = createClient({
      baseUrl: "https://api.example",
      fetch,
    }).batches;

    const path = { id: 1n };

    for (const [field, measurement] of [
      ["id", { id: -9_007_199_254_740_993n }],
      ["count", { id: max, count: 1n }],
    ] as const) {
      const body = { ids: [], measurement };
      const issue = { path: ["measurement", field] };
      expect(BatchSchema.safeParse(body)).toMatchObject({
        success: false,
        error: { issues: [issue] },
      });
      await expect(save({ path, body })).rejects.toMatchObject({
        message: "Invalid request body",
        cause: { issues: [issue] },
      });
    }

    expect(fetch).not.toHaveBeenCalled();

    for (const measurement of [{ id: -1 }, { id: max, count: 1 }]) {
      const body = { ids: [], measurement };
      expect(BatchSchema.parse(body)).toStrictEqual(body);
      await expect(save({ path, body })).resolves.toMatchObject({
        body: { kind: "decoded", data: body },
      });
    }
  });

  it("uses bigint throughout the generated contracts and client", async () => {
    const diagnostics = await consumerDiagnostics(
      await pets({ source }),
      `
      type Id = Assert<Equal<api.Id, bigint>>;
      type Count = Assert<Equal<api.Batch["count"], number | undefined>>;
      type Total = Assert<Equal<api.Batch["total"], number | undefined>>;
      type Sequence = Assert<Equal<api.Batch["sequence"], bigint | undefined>>;
      type Revision = Assert<Equal<api.Batch["revision"], 7n | undefined>>;
      type State = Assert<Equal<api.Batch["state"], -1n | 1n | undefined>>;
      type Version = Assert<Equal<api.Batch["version"], 2n | undefined>>;
      type AnyId = Assert<Equal<api.Batch["anyId"], bigint | undefined>>;
      type OneId = Assert<Equal<api.Batch["oneId"], bigint | undefined>>;
      type Inherited = Assert<Equal<api.Batch["inherited"], bigint | undefined>>;
      const batch: api.Batch = {
        ids: [], row: [1n, 2n, 3], totals: { id: 1n, count: 2 }, counters: { id: 1n, count: 2 },
        counts: { countRemote: 1n, countLocal: 2, otherRemote: 3n, otherLocal: 4 }
      };
      const save = api.createClient().batches.save;
      const reply = await save({
        path: { id: 1n }, query: { ids: [2n] }, headers: { "x-owner": 3n },
        body: { ids: [4n], page: 2n, state: 1n, version: 2n }
      });
      if (reply.match === "200" && reply.body.kind === "decoded") {
        reply.body.data.ids satisfies bigint[];
      }
      // int64 parameters require bigint
      save({ path: { /*TS2322*/id/*end*/: 1 }, body: { ids: [] } });
      // int64 arrays require bigint
      save({ path: { id: 1n }, body: { /*TS2322*/ids/*end*/: [2] } });
    `
    );

    expect(diagnostics).toStrictEqual([]);
  });

  it("round-trips unquoted integers in arrays, parameters and models", async () => {
    const save = await create(async (message) => {
      const request = new Request(message);
      const url = new URL(request.url);
      expect(url.pathname).toBe("/batches/9223372036854775807");
      expect(url.searchParams.getAll("ids")).toStrictEqual([String(min), "1"]);
      expect(request.headers.get("x-owner")).toBe("-9223372036854775808");

      const raw = await request.text();
      expect(raw).toBe(
        '{"ids":[-9223372036854775808,1,9223372036854775807],"count":2,"page":4,"state":-1,"version":2}'
      );

      return json(
        '{"ids":[-9223372036854775808,1,9223372036854775807],"count":2,"page":4,"state":-1,"version":2,"total":1e30,"date":"2025-12-11T00:00:00Z","extra":{"number":1e22}}'
      );
    });

    const body = {
      ids: [min, 1n, max],
      count: 2,
      page: 4n,
      state: -1n,
      version: 2n,
    };

    await expect(
      save({
        path: { id: max },
        query: { ids: [min, 1n] },
        headers: { "x-owner": min },
        body,
      })
    ).resolves.toMatchObject({
      body: {
        kind: "decoded",
        data: {
          ...body,
          total: 1e30,
          date: "2025-12-11T00:00:00Z",
          extra: { number: 1e22 },
        },
      },
    });
  });

  it("rejects unsafe pre-parsed numbers, overflow and failed constraints", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const save = await create(fetch);
    const path = { id: 1n };

    for (const body of [
      { ids: [Number(max)] },
      { ids: [max + 1n] },
      { ids: [min - 1n] },
      { ids: [], page: 3n },
      { ids: [], ambiguous: 1n },
      { ids: [], excluded: 7n },
      { ids: [], sequence: -1n },
      { ids: [], weight: 2n },
      { ids: [], weight: -5n },
      { ids: [], extra: { file: new Blob() } },
    ]) {
      await expect(save({ path, body })).rejects.toBeInstanceOf(TypeError);
    }

    expect(fetch).not.toHaveBeenCalled();

    for (const value of [
      "9223372036854775808",
      "-9223372036854775809",
      '"42"',
      "1.1",
      "2.00000000000000001",
      "1e30",
    ]) {
      fetch.mockResolvedValueOnce(json(`{"ids":[${value}]}`));
      await expect(save({ path, body: { ids: [] } })).resolves.toMatchObject({
        body: { kind: "invalid" },
      });
    }

    fetch.mockResolvedValueOnce(
      json('{"ids":[],"ambiguous":9223372036854775807}')
    );
    await expect(save({ path, body: { ids: [] } })).resolves.toMatchObject({
      body: { kind: "invalid" },
    });
    fetch.mockResolvedValueOnce(
      json(
        '{"ids":[-9.223372036854775808e18,9223372036854775807.0],"weight":5,"sequence":1,"revision":7}'
      )
    );
    await expect(save({ path, body: { ids: [] } })).resolves.toMatchObject({
      body: {
        kind: "decoded",
        data: { ids: [min, max], weight: 5n, sequence: 1n, revision: 7n },
      },
    });
  });

  it("preserves int64 values even when their key is a prototype name", async () => {
    const save = await create(async (message) =>
      json(await new Request(message).text())
    );

    const body = { ids: [], ["__proto__"]: max };
    const reply = await save({ path: { id: 1n }, body });
    expect(reply.body).toStrictEqual({
      kind: "decoded",
      contentType: "application/json",
      data: body,
    });
  });

  it("round-trips int64 values from matching patterns and the remaining keys", async () => {
    const save = await create(async (message) =>
      json(await new Request(message).text())
    );

    const path = { id: 1n };

    const metrics = Object.freeze({
      label: "ids",
      countPositive: max,
      otherPositive: 2,
      ["__proto__"]: min,
    });

    const body = { ids: [], metrics };
    const reply = await save({ path, body });
    expect(reply.body).toStrictEqual({
      kind: "decoded",
      contentType: "application/json",
      data: body,
    });

    for (const invalid of [
      { countPositive: 0n },
      { otherPositive: 2n },
      { ["__proto__"]: min - 1n },
    ]) {
      await expect(
        save({ path, body: { ...body, metrics: invalid } })
      ).rejects.toThrow(TypeError);
    }
  });

  it("merges matching int64 patterns with declared keys and excludes the catchall", async () => {
    const { BatchSchema } = await generate();

    const body = {
      ids: [],
      labels: { count: max },
      measurements: { count: max, label: 1, other: min },
    };

    expect(BatchSchema.parse(body)).toStrictEqual(body);
    expect(
      BatchSchema.safeParse({ ids: [], labels: { count: 0n } }).success
    ).toBeFalsy();
  });

  it("shares int64 constraints only where dynamic keys overlap", async () => {
    const { BatchSchema, createClient } = await generate();

    const fetch = vi.fn<typeof globalThis.fetch>(async (request) =>
      json(await new Request(request).text())
    );

    const { save } = createClient({
      baseUrl: "https://api.example",
      fetch,
    }).batches;

    const path = { id: 1n };

    const body = {
      ids: [],
      readings: Object.freeze({
        countTotal: max,
        countExact: 7n,
        otherTotal: 7,
        name: "active",
      }),
      groups: {
        groupPositive: Object.freeze({ id: max }),
        otherPositive: { id: 1 },
      },
      counts: {
        countRemote: max,
        countLocal: 1,
        otherRemote: max,
        otherLocal: 2,
      },
    };

    expect(BatchSchema.parse(body)).toStrictEqual(body);
    await expect(save({ path, body })).resolves.toMatchObject({
      body: { kind: "decoded", data: body },
    });

    for (const [field, key, value] of [
      ["readings", "countTotal", max - 1n],
      ["readings", "countTotal", -7n],
      ["readings", "countTotal", 7 * 2 ** 51],
      ["readings", "countExact", 21n],
      ["readings", "otherTotal", 7n],
      ["readings", "name", 7n],
      ["groups", "groupPositive", { id: 0n }],
      ["groups", "otherPositive", { id: 1n }],
      ["counts", "countLocal", 1n],
      ["counts", "otherLocal", 2n],
    ] as const) {
      const input = { ids: [], [field]: { [key]: value } };

      const issue = {
        path: field === "groups" ? [field, key, "id"] : [field, key],
      };

      expect(BatchSchema.safeParse(input)).toMatchObject({
        success: false,
        error: { issues: [issue] },
      });
      await expect(save({ path, body: input })).rejects.toMatchObject({
        cause: { issues: [issue] },
      });
    }

    expect(fetch).toHaveBeenCalledOnce();
    fetch.mockResolvedValueOnce(
      json('{"ids":[],"readings":{"countTotal":9223372036854775806}}')
    );
    await expect(save({ path, body })).resolves.toMatchObject({
      body: { kind: "invalid" },
    });
  });

  it("fails safely when the runtime lacks the lossless JSON APIs", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(json('{"ids":[9223372036854775807]}'));

    const save = await create(fetch);
    const path = { id: 1n };
    const { parse, stringify } = JSON;

    try {
      vi.stubGlobal("JSON", {
        stringify,
        parse: (text: string) => {
          const result: unknown = parse(text);

          return result;
        },
      });

      await expect(save({ path, body: { ids: [max] } })).rejects.toBeInstanceOf(
        TypeError
      );
      expect(fetch).not.toHaveBeenCalled();
      await expect(save({ path, body: { ids: [] } })).resolves.toMatchObject({
        body: { kind: "invalid" },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(
    fetchModes.flatMap((mode) =>
      [false, true].map((exact) => ({ mode, exact }))
    )
  )(
    "reports an inexact integer instead of returning another value ($mode, int64 fields: $exact)",
    async ({ mode, exact }) => {
      const schema = {
        type: "object",
        properties: {
          count: { type: "integer" },
          ...(exact && { id: int64 }),
        },
      };

      const input = doc({
        openapi: "3.1.0",
        paths: {
          "/stats": {
            get: {
              operationId: "read",
              responses: {
                200: {
                  description: "OK",
                  content: {
                    "application/json": { schema },
                    "text/plain": { schema: { type: "integer" } },
                  },
                },
              },
            },
          },
        },
      });

      const result = await generateForMode(input, mode);

      const directory = await temporaryClientDirectory();
      await Sta.write(result, { directory });

      const { stderr } = await runExample(
        directory,
        `
        import assert from "node:assert/strict";
        import { createClient } from "./index.ts";
        let wire;
        let type = "application/json";
        const client = createClient({ baseUrl: "https://example.test", fetch: async () =>
          new Response(wire, { headers: { "content-type": type } })
        });
        for (const digits of ["9007199254740993", "-9007199254740993", "9223372036854776000", "18446744073709552000"]) {
          for (wire of ['{"count":'+digits+'}', '{"extra":['+digits+']}']) {
            const { body } = await client.stats.read();
            assert.equal(body.kind, "invalid", wire);
            assert(body.cause instanceof RangeError);
            assert.equal(body.cause.cause, digits);
          }
        }
        wire = '{"count":9007199254740992,"label":"18446744073709552000","value":1e30}';
        assert.deepEqual((await client.stats.read()).body.data, JSON.parse(wire));
        type = "text/plain";
        wire = "9007199254740992";
        assert.equal((await client.stats.read()).body.data, 9007199254740992);
        wire = "9007199254740993";
        assert.equal((await client.stats.read()).body.kind, "invalid");
      `
      );

      expect(stderr).toBe("");
    }
  );

  it("round trips exact numbers whose shortest decimal changes the integer", async () => {
    const result = await pets({
      source: doc({
        openapi: "3.1.0",
        paths: {
          "/ids": {
            post: {
              operationId: "echo",
              parameters: [
                { in: "query", name: "id", schema: { type: "integer" } },
              ],
              requestBody: { required: true, content: integerMedia(1024) },
              responses: {
                200: { description: "ID", content: integerMedia(1024) },
              },
            },
            put: {
              operationId: "thousands",
              requestBody: { required: true, content: integerMedia(1000) },
              responses: { 204: { description: "Saved" } },
            },
            patch: {
              operationId: "fractionalStep",
              parameters: [
                { in: "query", name: "id", schema: { type: "number" } },
              ],
              requestBody: {
                required: true,
                content: {
                  "application/json": {
                    schema: { type: "number", multipleOf: 3e-20 },
                  },
                },
              },
              responses: {
                200: { description: "Saved", content: integerMedia(1) },
              },
            },
          },
        },
      }),
    });

    const directory = await temporaryClientDirectory();
    await Sta.write(result, { directory });

    const { stderr } = await runExample(
      directory,
      `
      import assert from "node:assert/strict";
      import { createClient } from "./index.ts";
      let requests = 0;
      const client = createClient({ baseUrl: "https://example.test", fetch: async request => {
        requests++;
        const wire = await request.text();
        assert.equal(wire, new URL(request.url).searchParams.get("id"));
        assert.equal(BigInt(wire), BigInt(Number(wire)));
        return new Response(wire, { headers: { "content-type": request.headers.get("content-type") } });
      } });
      for (const contentType of ["application/json", "application/yaml", "text/plain"]) {
        await assert.rejects(client.ids.thousands({body:2 ** 60,contentType}), TypeError);
        for (const id of [2 ** 53, 2 ** 60, -(2 ** 60), 2 ** 70]) {
          const { body } = await client.ids.echo({body:id, query:{id}, contentType});
          assert.equal(body.kind, "decoded");
          assert.equal(body.data, id);
        }
      }
      assert.equal(BigInt(1e55) % 3n, 0n);
      assert.notEqual(BigInt(3e55) % 3n, 0n);
      const saved = await client.ids.fractionalStep({ body: 1e55, query: { id: 1e55 } });
      assert.equal(saved.body.data, 1e55);
      await assert.rejects(client.ids.fractionalStep({ body: 3e55, query: { id: 3e55 } }), TypeError);
      assert.equal(requests, 13);
    `
    );

    expect(stderr).toBe("");
  });

  it("checks oneOf membership against the exact integer in both directions", async () => {
    const directory = await temporaryClientDirectory();
    const path = join(directory, "api.json");

    const media = `{"application/json":{"schema":{"oneOf":[
      {"type":"integer","maximum":9007199254740995},
      {"type":"integer","format":"int64"}
    ]}}}`;

    await writeFile(
      path,
      `{"openapi":"3.1.0","paths":{"/ids":{"post":{
      "operationId":"save","requestBody":{"required":true,"content":${media}},
      "responses":{"200":{"description":"ID","content":${media}}}
    }}}}`
    );
    const result = await pets({ source: { kind: "file", path } });
    await Sta.write(result, { directory });

    const { stderr } = await runExample(
      directory,
      `
      import assert from "node:assert/strict";
      import { createClient } from "./index.ts";
      let calls = 0;
      let response;
      const client = createClient({ baseUrl: "https://example.test", fetch: async request => {
        calls++;
        assert.equal(await request.text(), "9007199254740996");
        return new Response(String(response), { headers: { "content-type": "application/json" } });
      } });
      const save = body => client.ids.save({body});
      for (const n of [9007199254740994n, 9007199254740995n]) {
        await assert.rejects(save(n), {
          name: "TypeError",
          message: "Invalid request body",
        });
      }
      assert.equal(calls, 0);
      for (response of [9007199254740994n, 9007199254740995n]) {
        assert.equal((await save(9007199254740996n)).body.kind, "invalid");
      }
      response = 9007199254740996n;
      assert.equal((await save(response)).body.data, response);
    `
    );

    expect(stderr).toBe("");
  });

  it.each(["json", "yaml"])(
    "uses the original %s digits for int64 bounds that round to the same number",
    async (format) => {
      const directory = await temporaryClientDirectory();
      const path = join(directory, `api.${format}`);

      const bounds = `{
        "Permissions": {"type": "integer", "maximum": 18014398509481983},
        "Thousands": {"type": "integer", "multipleOf": 1152921504606847000},
        "Wide": {"type": "integer", "multipleOf": 1180591620717411303424},
        "Short": {"type": "integer", "multipleOf": 11805916207174113},
        "Step": {"type": "integer", "format": "int64", "multipleOf": 1152921504606847000},
        "Id": {"type": "integer", "format": "int64", "$dynamicAnchor": "identifier"},
        "Dynamic": {"$dynamicRef": "#identifier", "maximum": 9007199254740993},
        "Draft": {"$schema":"https://json-schema.org/draft/2020-12/schema",
          "type": "integer", "format": "int64", "discriminator": {"propertyName": "tag"},
          "maximum": 9007199254740993},
        "Full": {"type": ["integer", "null"], "format": "int64", "minimum": ${min}, "maximum": ${max}},
        "Inner": {"type": "integer", "format": "int64", "minimum": ${min + 1n}, "exclusiveMaximum": ${max}}
      }`;

      await writeFile(
        path,
        format === "json"
          ? `{"openapi":"3.1.0","paths":{},"components":{"schemas":${bounds}}}`
          : `openapi: 3.1.0\npaths: {}\ncomponents:\n  schemas: ${bounds}`
      );
      const file = { kind: "file", path } as const;
      const result = await pets({ source: file });
      await expect(
        consumerDiagnostics(
          result,
          "const a: api.Full = 9223372036854775807n; const b: api.Inner = -9223372036854775807n;"
        )
      ).resolves.toStrictEqual([]);
      await Sta.write(result, { directory });

      const {
        FullSchema,
        InnerSchema,
        PermissionsSchema,
        ThousandsSchema,
        WideSchema,
        ShortSchema,
        StepSchema,
        DynamicSchema,
        DraftSchema,
      } = await vi.importActual<{
        FullSchema: z.ZodMiniType;
        InnerSchema: z.ZodMiniType;
        PermissionsSchema: z.ZodMiniType;
        ThousandsSchema: z.ZodMiniType;
        WideSchema: z.ZodMiniType;
        ShortSchema: z.ZodMiniType;
        StepSchema: z.ZodMiniType;
        DynamicSchema: z.ZodMiniType;
        DraftSchema: z.ZodMiniType;
      }>(pathToFileURL(join(directory, "index.ts")).href);

      const divisor = 1_152_921_504_606_847_000n;

      for (const [schema, accepted, rejected] of [
        [PermissionsSchema, 2 ** 54 - 2, 2 ** 54],
        [DynamicSchema, 9_007_199_254_740_993n, 9_007_199_254_740_994n],
        [DraftSchema, 9_007_199_254_740_993n, 9_007_199_254_740_994n],
        [ThousandsSchema, 0, 2 ** 60],
        [WideSchema, 2 ** 70, 2 ** 69],
        [ShortSchema, 0, 2 ** 70],
        [StepSchema, divisor * 2n, 2n ** 60n],
      ] as const) {
        expect(schema.parse(accepted)).toBe(accepted);
        expect(schema.safeParse(rejected).success).toBeFalsy();
      }

      expect(FullSchema.parse(null)).toBeNull();

      for (const value of [min, max]) {
        expect(FullSchema.parse(value)).toBe(value);
        expect(InnerSchema.safeParse(value).success).toBeFalsy();
      }

      for (const value of [min + 1n, max - 1n]) {
        expect(InnerSchema.parse(value)).toBe(value);
      }

      for (const value of [min - 1n, max + 1n]) {
        expect(FullSchema.safeParse(value).success).toBeFalsy();
      }

      await expect(
        Sta.generate({ source: file, client: false })
      ).resolves.toMatchObject({ ok: true });
    }
  );

  it.each(["0x20000000000001", "0400_000_000_000_000_001"])(
    "keeps signed YAML 1.1 int64 bounds exact for %s",
    async (literal) => {
      const directory = await temporaryClientDirectory();
      const path = join(directory, "api.yaml");
      await writeFile(
        path,
        `%YAML 1.1
---
openapi: 3.1.0
components:
  schemas:
    Id: { type: integer, format: int64, minimum: -${literal}, maximum: +${literal} }`
      );
      const result = await pets({ source: { kind: "file", path } });
      await Sta.write(result, { directory });

      const { IdSchema } = await vi.importActual<{ IdSchema: z.ZodMiniType }>(
        pathToFileURL(join(directory, "index.ts")).href
      );

      for (const sign of [1n, -1n]) {
        const edge = sign * 9_007_199_254_740_993n;
        expect(IdSchema.parse(edge)).toBe(edge);
        expect(IdSchema.safeParse(edge + sign).success).toBeFalsy();
      }
    }
  );

  it.each(["json", "yaml"])(
    "keeps signed int64 bounds exact in %s exponent notation",
    async (format) => {
      const directory = await temporaryClientDirectory();
      const path = join(directory, `api.${format}`);
      const schema = `{"type":"integer","format":"int64","minimum":-9.007199254740993e15,"maximum":9.007199254740993E+15}`;

      const document =
        format === "json"
          ? `{"openapi":"3.1.0","components":{"schemas":{"Id":${schema}}}}`
          : `openapi: 3.1.0\ncomponents:\n  schemas:\n    Id: ${schema}`;

      await writeFile(path, document);
      const file = { kind: "file", path } as const;
      const result = await pets({ source: file });
      await Sta.write(result, { directory });

      const { IdSchema } = await vi.importActual<{ IdSchema: z.ZodMiniType }>(
        pathToFileURL(join(directory, "index.ts")).href
      );

      for (const sign of [1n, -1n]) {
        const edge = sign * 9_007_199_254_740_993n;
        expect(IdSchema.parse(edge)).toBe(edge);
        expect(IdSchema.safeParse(edge + sign).success).toBeFalsy();
      }

      await writeFile(
        path,
        document.replace("9.007199254740993E+15", "9007199254740993.5")
      );
      const fractional = await Sta.generate({ source: file });
      expect(fractional.ok).toBeFalsy();
      expect(fractional.diagnostics).toContainEqual(
        expect.objectContaining({ code: "INPUT_SCHEMA" })
      );
    }
  );

  it("prints exact integer literals even when the shortest decimal differs", async () => {
    const digits = "1152921504606846976";
    const path = join(await temporaryClientDirectory(), "api.json");
    await writeFile(
      path,
      `{"openapi":"3.1.0","components":{"schemas":{
        "Id":{"const":${digits}},"Options":{"enum":[-${digits}]}
      }}}`
    );

    const result = await pets({ source: { kind: "file", path } });
    const contracts = contents(result, "contracts.ts");
    expect(contracts).toContain(`type Id = ${digits}`);
    expect(contracts).toContain(`ValueNegative${digits}: -${digits}`);
    expect(contents(result, "runtime.ts")).toContain(digits);
  });

  it.each([
    '"type":"integer","const":9007199254740993',
    '"type":"integer","enum":[1,-9007199254740993]',
    '"const":{"counts":[9.007199254740993e15]}',
    '"enum":[{"id":9007199254740993.0}]',
  ])("rejects a rounded integer literal in %s", async (literal) => {
    const path = join(await temporaryClientDirectory(), "api.json");
    await writeFile(
      path,
      `{"openapi":"3.1.0","components":{"schemas":{"Unsafe":{${literal}}}}}`
    );

    const result = await Sta.generate({ source: { kind: "file", path } });

    expect(result.ok).toBeFalsy();
    expect(result.diagnostics.at(-1)).toMatchObject({
      code: "INPUT_SCHEMA",
      severity: "error",
      source: { pointer: "/components/schemas/Unsafe" },
    });
  });

  it.each([
    { ...id, enum: [Number(max)] },
    { ...id, const: Number(max) },
    { ...id, minimum: Number(max) },
    { ...id, multipleOf: Number(max) },
    { ...nullableId, minimum: Number(max) },
    { oneOf: [id, { type: "null" }], maximum: Number(max) },
  ])(
    "reports an unsafe int64 constraint on the schema that declares it in %j",
    async (schema) => {
      const result = await Sta.generate({
        source: doc({
          openapi: "3.1.0",
          paths: {},
          components: {
            schemas: { Id: int64, Unsafe: schema },
          },
        }),
      });

      expect(result.ok).toBeFalsy();
      expect(result.diagnostics.at(-1)).toMatchObject({
        code: "INPUT_SCHEMA",
        severity: "error",
        source: { pointer: "/components/schemas/Unsafe" },
      });
    }
  );

  it.each([
    [{ anyOf: [{ ...int64, maximum: Number(max) }, positive] }, "anyOf/0"],
    [{ oneOf: [{ ...int64, const: Number(max) }, positive] }, "oneOf/0"],
    [{ anyOf: [{ ...int64, enum: [Number(max)] }, positive] }, "anyOf/0"],
    [{ if: false, else: { ...int64, minimum: Number(min) } }, "else"],
  ] satisfies [Raw, string][])(
    "checks unsafe int64 constraints in %j before narrowing literals",
    async (branches, pointer) => {
      for (const literal of [{ const: 1 }, { enum: [1] }]) {
        const result = await Sta.generate({
          source: doc({
            openapi: "3.1.2",
            components: { schemas: { Id: { ...literal, ...branches } } },
          }),
        });

        expect(result.ok).toBeFalsy();
        expect(result.diagnostics.at(-1)).toMatchObject({
          code: "INPUT_SCHEMA",
          source: { pointer: `/components/schemas/Id/${pointer}` },
        });
      }
    }
  );

  it.each([
    { ...nullableId, allOf: [limit] },
    { ...id, not: limit },
    { ...id, not: { not: limit } },
    { ...entry, not: { properties: { id: limit } } },
    { allOf: [{ if: { type: "string" }, else: id }, limit] },
    { type: "array", items: id, contains: limit },
    { type: "array", items: limit, contains: id },
    { type: "array", prefixItems: [id], contains: limit },
    { allOf: [{ type: "array", items: nullableId }, { contains: limit }] },
    {
      allOf: [
        { anyOf: [entry, { type: "string" }] },
        {
          anyOf: [{ ...entry, properties: { id: limit } }, { type: "string" }],
        },
      ],
    },
    { allOf: [nullableId, { anyOf: [limit, { type: "string" }] }] },
    {
      allOf: [
        { properties: { id: nullableId } },
        { properties: { id: limit } },
      ],
    },
    {
      allOf: [
        { type: "array", items: nullableId },
        { type: "array", items: limit },
      ],
    },
    {
      allOf: [
        { patternProperties: { "^i": id } },
        { patternProperties: { d$: limit } },
      ],
    },
    {
      allOf: [nullableId, limit],
    },
    {
      type: "object",
      patternProperties: {
        "^a": id,
        a$: limit,
      },
    },
  ])(
    "reports an unsafe int64 bound at the referenced schema in %j",
    async (schema) => {
      const result = await Sta.generate({
        source: doc({
          openapi: "3.1.0",
          paths: {},
          components: {
            schemas: {
              Id: int64,
              Limit: { maximum: Number(max) },
              Unsafe: schema,
            },
          },
        }),
      });

      expect(result.ok).toBeFalsy();
      expect(result.diagnostics.at(-1)).toMatchObject({
        code: "INPUT_SCHEMA",
        severity: "error",
        source: { pointer: "/components/schemas/Limit" },
      });
    }
  );

  it("keeps ordinary number bounds separate from unrelated int64 properties", async () => {
    const ordinary = { type: "number", maximum: 2 ** 53 };

    const separate = doc({
      openapi: "3.1.0",
      paths: {},
      components: {
        schemas: {
          Id: int64,
          Choice: { anyOf: [id, ordinary] },
          Adjacent: { anyOf: [id, ordinary], not: { type: "boolean" } },
          Independent: {
            allOf: [
              { anyOf: [id, ordinary] },
              { anyOf: [{ type: "number" }, { type: "null" }] },
            ],
          },
          Nested: {
            allOf: [
              { anyOf: [entry, { ...entry, properties: { id: ordinary } }] },
              {
                anyOf: [
                  { properties: { other: { type: "string" } } },
                  { type: "null" },
                ],
              },
            ],
          },
          Prefixes: {
            patternProperties: { "^id[.]": id, "^size[.]": ordinary },
          },
          Sizes: {
            type: "object",
            patternProperties: { "^id$": id, "^size$": ordinary },
          },
          Split: {
            allOf: [
              { patternProperties: { "^id$": id } },
              { patternProperties: { "^size$": ordinary } },
            ],
          },
          Groups: {
            type: "object",
            patternProperties: { "^id-": id, "^size-": ordinary },
          },
        },
      },
    });

    await expect(Sta.generate({ source: separate })).resolves.toMatchObject({
      ok: true,
    });
  });

  it.each([
    ["^foo{2}", "^foobar", true],
    ["^foo{2,4}", "^foobar", true],
    ["^foo{1000000000,}", "^foobar", true],
    ["^foo{2}", "^fooobar", false],
    ["^foo{0}", "^fobar", false],
    ["^foo{0,2}", "^fobar", false],
  ] as const)(
    "checks whether %s and %s apply an int64 bound to the same key",
    async (pattern, other, ok) => {
      const schema = {
        type: "object",
        patternProperties: {
          [pattern]: { maximum: Number(max) },
          [other]: int64,
        },
      };

      const result = await Sta.generate({
        source: doc({
          openapi: "3.1.0",
          paths: {},
          components: { schemas: { Counts: schema } },
        }),
      });

      const errors = result.diagnostics.filter((d) => d.severity === "error");
      const pointer = `/components/schemas/Counts/patternProperties/${pattern}`;

      expect(result.ok).toBe(ok);
      expect(errors).toMatchObject(
        ok ? [] : [{ code: "INPUT_SCHEMA", source: { pointer } }]
      );
    }
  );

  it.each(["2.0", "3.0.3"])(
    "ignores contains when checking int64 bounds in %s",
    async (version) => {
      const bound = { maximum: Number(max) };
      const array = { type: "array", items: bound, contains: int64 };

      const schemas = {
        Plain: array,
        Reversed: { type: "array", items: int64, contains: bound },
        Negated: { ...array, not: { type: "string" } },
        Joined: { allOf: [array, { type: "array" }] },
        Literal: {
          type: "array",
          items: { type: "number" },
          enum: [[Number(max)]],
          contains: int64,
        },
      };

      const input = doc({
        paths: {},
        ...(version === "2.0"
          ? { swagger: version, definitions: schemas }
          : { openapi: version, components: { schemas } }),
      });

      await expect(Sta.generate({ source: input })).resolves.toMatchObject({
        ok: true,
      });
    }
  );

  it("retains every digit across the signed range", async () => {
    const save = await create(async (message) =>
      json(await new Request(message).text())
    );

    const values = gs.bigIntegers({ minValue: min, maxValue: max });
    const totals = gs.bigIntegers({ minValue: 1n, maxValue: max / 7n });

    await new Hegel(async (tc) => {
      const samples = tc.draw(gs.arrays(values, { minSize: 1, maxSize: 6 }));

      const body = {
        ids: samples,
        anyId: tc.draw(values),
        oneId: tc.draw(values),
        readings: { countTotal: tc.draw(totals) * 7n, otherTotal: 7 },
        even: samples
          .filter((value) => value % 2n === 0n)
          .map((value) => ({ id: value })),
      };

      await expect(save({ path: { id: 0n }, body })).resolves.toMatchObject({
        body: { kind: "decoded", data: body },
      });
    })
      .settings({ testCases: 100 })
      .databaseKey("sta.signed-int64-json")
      .run();
  });
});
