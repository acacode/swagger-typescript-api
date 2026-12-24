import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Hegel } from "@hegeldev/hegel";
import { Ajv2020 } from "ajv/dist/2020.js";
import { assert, describe, expect, it } from "vitest";
import * as z from "zod";

import * as Sta from "../../src/index.ts";
import type { JsonValue, Raw } from "../../src/ir.ts";
import swagger from "../../vendor/openapi/2.0.json" with { type: "json" };
import openapi30 from "../../vendor/openapi/3.0.json" with { type: "json" };
import { doc, pets } from "../support.ts";
import { compilePair, exchange, payloadSamples } from "./document-client.ts";
import { document, operations, scenario } from "./documents.ts";
import type { Scenario } from "./documents.ts";
import { useJsonSchemaRs, validateBatch } from "./jsonschema-rs.ts";

async function validate(version: Scenario["version"], pair: JsonValue[]) {
  if (version === "2.0" || version === "3.0.4") {
    return await validateBatch(
      { schema: version === "2.0" ? swagger : openapi30, draft: "4" },
      pair
    );
  }

  return await validateBatch(
    { base: version === "3.1.2" ? "3.1" : "3.2" },
    pair
  );
}

function payload(value: ReturnType<typeof document>, index: number) {
  const models =
    "definitions" in value ? value.definitions : value.components.schemas;

  const schema = models[`Payload${index}`];
  assert.isDefined(schema);

  return schema;
}

function missingParameter(example: Scenario) {
  const broken = document(example, "referenced");

  const parameters =
    "parameters" in broken ? broken.parameters : broken.components.parameters;

  Reflect.deleteProperty(parameters, `Param${example.operations.length - 1}_0`);

  return broken;
}

async function checkMissingParameter(example: Scenario) {
  const last = example.operations.length - 1;
  const operation = example.operations[last];
  assert.isDefined(operation);
  const pointer = `/paths/~1items${last}~1{${operation.field}}/parameters/0/$ref`;
  await expect(
    Sta.generate({ source: doc(missingParameter(example)) })
  ).resolves.toMatchObject({
    ok: false,
    diagnostics: [
      { code: "REF_NOT_FOUND", severity: "error", source: { pointer } },
    ],
  });
}

async function check(example: Scenario) {
  const referenced = document(example, "referenced");
  const inline = document(example, "inline");

  if (useJsonSchemaRs) {
    assert.deepEqual(await validate(example.version, [referenced, inline]), [
      true,
      true,
    ]);
  }

  await checkMissingParameter(example);

  const first = await pets({ source: doc(referenced) });
  await expect(
    pets({ source: doc(document(example, "referenced")) })
  ).resolves.toStrictEqual(first);

  const paths = Object.fromEntries(
    Object.entries(referenced.paths).toReversed()
  );

  const reordered = await pets({ source: doc({ ...referenced, paths }) });
  expect(reordered.files).toStrictEqual(first.files);

  const second = await pets({ source: doc(inline) });
  const clients = await compilePair(first, second, example);
  expect(clients).toHaveLength(example.operations.length);
  const ajv = new Ajv2020({ strict: false, validateFormats: false });

  for (const [i, op] of example.operations.entries()) {
    const pair = clients[i];
    assert.isDefined(pair);
    const { send, receive, invalid, candidates } = payloadSamples(op);
    const inputs: Raw[] = [send, receive, ...invalid, ...candidates];

    const original = payload(referenced, i);
    const accepts = ajv.compile(original);

    const expected = [
      true,
      true,
      ...invalid.map(() => false),
      ...candidates.map((data) => accepts(data)),
    ];

    for (const [variant, source, api] of [
      ["referenced", referenced, pair[0]],
      ["inline", inline, pair[1]],
    ] as const) {
      const schema = payload(source, i);
      const verify = ajv.compile(schema);
      expect(inputs.map((data) => verify(data))).toStrictEqual(expected);

      if (useJsonSchemaRs) {
        const target =
          example.version === "2.0" || example.version === "3.0.4"
            ? { schema, draft: "4" as const }
            : { document: source, pointer: `/components/schemas/Payload${i}` };

        assert.deepEqual(await validateBatch(target, inputs), expected);
      }

      expect(
        inputs.map((data) => api.model.safeParse(data).success),
        `Payload${i} validation (${variant})`
      ).toStrictEqual(expected);
      await exchange(api, example, i);
    }
  }
}

const number = z.string().regex(/^\d+$/u).transform(Number).pipe(z.int());
const seed = number.parse(process.env["STA_DOCUMENT_SEED"] ?? "1879");

const testCases = number
  .pipe(z.int().min(1).max(1000))
  .parse(process.env["STA_DOCUMENT_CASES"] ?? (useJsonSchemaRs ? "8" : "3"));

async function saveInitial(example: Scenario) {
  const root =
    process.env["STA_DOCUMENT_FAILURES"] ?? join(".hegel", "documents");

  await mkdir(root, { recursive: true });
  const path = await mkdtemp(join(root, `sta-${example.version}-${seed}-`));
  await writeFile(
    join(path, "initial.json"),
    `${JSON.stringify(example, null, 2)}\n`
  );

  return path;
}

async function saveReduced(path: string, example: Scenario) {
  const files = {
    "case.json": example,
    "referenced.json": document(example, "referenced"),
    "inline.json": document(example, "inline"),
    "missing-parameter.json": missingParameter(example),
  };

  for (const [name, value] of Object.entries(files)) {
    await writeFile(join(path, name), `${JSON.stringify(value, null, 2)}\n`);
  }

  return join(path, "case.json");
}

// Hegel identifies failures by the first user stack frame. The generated
// client lives at a different path on every shrink.
class DocumentFailureError extends Error {
  readonly example: Scenario;

  constructor(example: Scenario, cause: unknown) {
    super(`Failed to check ${example.version}`, { cause });
    this.name = "DocumentFailureError";
    this.example = example;
  }
}

async function explore(version: Scenario["version"]) {
  let completed = 0;
  let failureDirectory: string | undefined;

  const property = new Hegel(async (tc) => {
    const example = { version, operations: tc.draw(operations) };
    tc.note(`STA_DOCUMENT_SEED=${seed} STA_DOCUMENT_CASES=${testCases}`);
    tc.event(`paths=${example.operations.length}`);

    try {
      await check(example);
      completed += 1;
    } catch (error) {
      failureDirectory ??= await saveInitial(example);
      throw new DocumentFailureError(example, error);
    }
  })
    .settings({ testCases, seed, reportMultipleFailures: false })
    .databaseKey(`sta.documents.${version}`);

  try {
    await property.run();
  } catch (error) {
    if (
      error instanceof DocumentFailureError &&
      failureDirectory !== undefined
    ) {
      const file = await saveReduced(failureDirectory, error.example);
      throw new Error(`Replay with STA_DOCUMENT_REPLAY=${file}`, {
        cause: error,
      });
    }

    throw error;
  }

  return completed;
}

const replay = process.env["STA_DOCUMENT_REPLAY"];
const directory = join(import.meta.dirname, "document-cases");
const entries = await readdir(directory);

const files =
  replay === undefined
    ? entries.filter((file) => file.endsWith(".json")).toSorted()
    : [replay];

describe("Generated documents", () => {
  it.each(files)("replays %s", { timeout: 120_000 }, async (file) => {
    const example = scenario.parse(
      JSON.parse(await readFile(replay ?? join(directory, file), "utf-8"))
    );

    expect.hasAssertions();
    await check(example);
  });

  it.runIf(replay === undefined).each(scenario.shape.version.options)(
    `checks %s with seed ${seed} and ${testCases} cases`,
    { timeout: 300_000 + testCases * 5000 },
    async (version) => {
      const completed = await explore(version);
      expect(completed).toBeGreaterThanOrEqual(testCases);
    }
  );
});
