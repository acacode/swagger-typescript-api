import { cp, readFile, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";
import * as z from "zod/mini";

import { execute } from "../e2e/process.ts";
import { temporaryDirectory } from "../temporary.ts";

const request = "src/runtime/request.ts";
const validation = "src/runtime/validation.ts";
const response = "src/runtime/response.ts";

const faults = [
  [
    "multipart",
    request,
    "const type = part?.contentTypes?.[0] ?? jsonMedia;",
    "const type = part?.contentTypes?.[0] ?? plainText;",
    "Multipart Encoding Objects > checks part names, filenames, bytes, media types and authorisation in both dialects",
    "AssertionError: text/plain: expected undefined to not equal undefined",
  ],
  [
    "exchange",
    request,
    'form.append(name, new Blob([json.text], { type }), "");',
    'form.append(name, new Blob([json.text], { type: plainText }), "");',
    "generated client conformance > covers every int64 exchange transition with multipart/form-data on a reused client",
    "AssertionError: expected 'text/plain' to be 'application/json'",
  ],
  [
    "publication",
    "src/api/writer.ts",
    "owned.delete(alias);",
    "void alias;",
    "publication > replays Install failure and replacement of Client with New",
    'files: observed [["Client",{"bytes":"Absent"',
  ],
  [
    "wholequery",
    request,
    'return body || "?";',
    "return body;",
    "Whole query strings > reserves the entire query and keeps path expansion inside the segment",
    'result: observed {"Sent":"NoQuery"} != spec {"Sent":"Question"}',
  ],
  [
    "indices",
    validation,
    "return matched ? { data, [indices]: matched } : data;",
    "return matched ? { data, [indices]: true } : data;",
    "OpenAPI 3.2.1 array annotations > tracks the indices retained by anyOf (reversed = false)",
    "remaining: observed [] != spec [1]",
  ],
  [
    "records",
    "src/runtime/media.ts",
    "fields = id ? { id } : {};",
    "fields = {};",
    "OpenAPI 3.2.1 sequential records > checks ordered records and termination (single-byte chunks = false)",
    'values: observed [{"value":"Alpha","identified":true},{"value":"Beta","identified":false}]',
  ],
  [
    "streams",
    response,
    "await transport;",
    "void transport;",
    "Response stream lifetime > classifies each termination of application/jsonl",
    "Transport failure reported as invalid input",
  ],
  [
    "streams",
    response,
    "returned = true;\n      cancel();",
    "returned = true;",
    "Response stream lifetime > interrupts Pending pre-3.2 event streams",
    "Return must interrupt the source",
  ],
  [
    "identity",
    "src/input/schema-resources.ts",
    'kind === "schemas" ? "$id" : identity',
    'kind === "schemas" ? "$id" : undefined',
    "OpenAPI 3.2 device authorisation > observes reference reads, original diagnostics and effective scheme metadata",
    'reads: observed ["Retrieved"] != spec ["Logical"]',
  ],
  [
    "schema-integers",
    validation,
    "return new JsonNumber(value, source);",
    "return new JsonNumber(value, String(value));",
    "OpenAPI 3.2.1 signed integers > decodes exact decimal tokens and sends the same integers as JSON numbers",
    'AssertionError: {"full":-9223372036854775808}',
  ],
  [
    "schema-aliases",
    "src/dialects/tags.ts",
    "if (parent === undefined) {",
    "if (parent === undefined || parent === name) {",
    "OpenAPI 3.2 tag hierarchy > checks every four-tag parent map against the alias relation",
    "A tag graph must be acyclic: expected true to be false",
  ],
  [
    "schema-scopes",
    "src/input/dynamic-graph.ts",
    "return bind(anchors.get(name) ?? target, anchors);",
    "return bind(target, anchors);",
    "OpenAPI 3.2.1 dynamic scope > inherits each outermost dynamic anchor and preserves static targets across recursion",
    '"node":["outer","middle","default","plain","base"]',
  ],
] as const;

const assertion = z.object({ fullName: z.string(), status: z.string() });

const report = z.object({
  testResults: z.tuple([z.object({ assertionResults: z.array(assertion) })]),
});

async function workspace() {
  const cwd = await temporaryDirectory();

  for (const path of [
    "package.json",
    "src",
    "spec",
    "tests/conformance",
    "tests/consumer.ts",
    "tests/e2e/process.ts",
    "tests/property/jsonschema-rs.ts",
    "tests/property/schema-base.ts",
    "tests/schema.ts",
    "tests/support.ts",
    "tests/temporary.ts",
    "vendor/json-schema",
    "vendor/openapi",
    "verification/schema",
  ]) {
    await cp(path, join(cwd, path), { recursive: true, dereference: true });
  }

  await symlink(resolve("node_modules"), join(cwd, "node_modules"), "junction");

  return cwd;
}

const enabled = process.env["STA_SENSITIVITY"] === "1";

describe.runIf(enabled)("Implementation sensitivity", () => {
  it.each(faults)(
    "%s detects implementation fault %#",
    { timeout: 60_000 },
    async (observer, path, source, mutant, title, diagnostic) => {
      const cwd = await workspace();
      const file = join(cwd, path);
      const original = await readFile(file, "utf-8");
      expect(original.split(source)).toHaveLength(2);

      const env = {
        ...process.env,
        FORCE_COLOR: "0",
        STA_LEAN: "1",
        STA_JSONSCHEMA_RS: "0",
      };

      const args = [
        "run",
        "--dir=tests/conformance",
        `tests/conformance/${observer}.test.ts`,
        "-t",
        `^${title.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`,
        "--no-cache",
        "--no-fsModuleCache",
        "--no-color",
        "--reporter=default",
        "--reporter=json",
      ];

      const run = async (status: string) =>
        await execute("vitest", [...args, `--outputFile.json=${status}.json`], {
          cwd,
          env,
        });

      async function check(status: string) {
        const json = await readFile(join(cwd, `${status}.json`), "utf-8");
        const [suite] = report.parse(JSON.parse(json)).testResults;

        const selected = suite.assertionResults.filter(
          (result) => result.status !== "skipped"
        );

        expect(selected).toStrictEqual([
          { fullName: title.replace(" > ", " "), status },
        ]);
      }

      await run("passed");
      await check("passed");
      await writeFile(file, original.replace(source, mutant));
      const failed = run("failed");
      await expect(failed).rejects.toMatchObject({ code: 1 });
      await expect(failed).rejects.toThrow(diagnostic);
      await check("failed");
    }
  );
});
