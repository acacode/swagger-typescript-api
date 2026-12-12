import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";
import { generateApi } from "../src/index.js";
import { prepareGeneratedOutputForTypecheck } from "./typecheck-generated-output.js";

test.each(["allOf", "oneOf", "anyOf"] as const)(
  "%s required keys preserve reference nullability and respect the parent type",
  async (keyword) => {
    const { files } = await generateApi({
      silent: true,
      generateClient: false,
      spec: {
        openapi: "3.0.3",
        info: { title: "Nullable references", version: "1" },
        paths: {},
        components: {
          schemas: {
            Item: {
              type: "object",
              nullable: true,
              properties: {
                name: { type: "string" },
                note: { type: "string" },
              },
            },
            Result: {
              type: "object",
              required: ["name"],
              [keyword]: [{ $ref: "#/components/schemas/Item" }],
            },
            NullableResult: {
              required: ["name"],
              [keyword]: [{ $ref: "#/components/schemas/Item" }],
            },
            ExplicitlyNullableResult: {
              type: "object",
              nullable: true,
              required: ["name"],
              [keyword]: [{ $ref: "#/components/schemas/Item" }],
            },
          },
        },
      },
    });
    const output = await fs.mkdtemp(path.join(os.tmpdir(), "nullable-keys-"));
    try {
      const source = path.join(output, "consumer.ts");
      await fs.writeFile(
        source,
        [
          prepareGeneratedOutputForTypecheck(files[0]?.fileContent ?? ""),
          "const original: Item = null;",
          "const named: Result = { name: 'example' };",
          "const annotated: Result = { name: 'example', note: 'text' };",
          "const missingNameRejected: {} extends Result ? false : true = true;",
          "const nullRejected: null extends Result ? false : true = true;",
          "const nullable: NullableResult = null;",
          "const nullableNamed: NullableResult = { name: 'example', note: 'text' };",
          "const nullableMissingNameRejected: {} extends NullableResult ? false : true = true;",
          "const explicitlyNullable: ExplicitlyNullableResult = null;",
          "const explicitlyNullableNamed: ExplicitlyNullableResult = { name: 'example', note: 'text' };",
          "const explicitlyNullableMissingNameRejected: {} extends ExplicitlyNullableResult ? false : true = true;",
        ].join("\n"),
      );
      const program = ts.createProgram([source], {
        target: ts.ScriptTarget.ES2020,
        noEmit: true,
        strict: true,
        skipLibCheck: true,
        types: [],
      });
      expect(
        ts
          .getPreEmitDiagnostics(program)
          .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")),
      ).toEqual([]);
    } finally {
      await fs.rm(output, { recursive: true, force: true });
    }
  },
);
