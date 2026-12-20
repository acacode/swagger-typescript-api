import * as ts from "typescript/ast";
import { assert, describe, expect, it } from "vitest";

import * as Sta from "../../src/index.ts";
import { active, walk, withCompiler } from "../../src/typescript.ts";
import { success } from "../support.ts";

const fixtures = [
  "v2.0/petstore.yaml",
  "v2.0/uber.yaml",
  "v2.0/giphy.yaml",
  "v3.0/petstore-expanded.yaml",
  "v3.0/link-example.yaml",
  "v3.0/uspto.yaml",
  "v3.1/tictactoe.yaml",
  "v3.1/non-oauth-scopes.yaml",
  "v3.2/3.2-query-example.json",
  "v3.2/3.2-tags-example.json",
] as const;

function compact(value: ts.Expression): string {
  if (ts.isArrayLiteralExpression(value)) {
    return `[${value.elements.map(compact).join(", ")}]`;
  }

  if (ts.isObjectLiteralExpression(value)) {
    const fields = value.properties
      .filter(ts.isPropertyAssignment)
      .filter(({ initializer }) => !ts.isPropertyAccessExpression(initializer))
      .map(
        ({ name, initializer }) => `${name.getText()}: ${compact(initializer)}`
      );

    return `{ ${fields.join(", ")} }`;
  }

  return value.getText();
}

function operation(descriptor?: ts.Expression) {
  assert(descriptor && ts.isObjectLiteralExpression(descriptor));

  const fields = new Map(
    descriptor.properties
      .filter(ts.isPropertyAssignment)
      .map(({ name, initializer }) => [name.getText(), initializer])
  );

  const method = fields.get("method");
  const path = fields.get("path");

  assert(method && ts.isStringLiteral(method));
  assert(path && ts.isStringLiteral(path));

  const lines = [`${method.text} ${path.text}`];

  for (const [name, value] of fields) {
    if (["parameters", "security", "body"].includes(name)) {
      const items = ts.isArrayLiteralExpression(value)
        ? value.elements
        : [value];

      lines.push(...items.map((item) => `${name}: ${compact(item)}`));
    }
  }

  return lines.join("\n    ");
}

async function publicApi({ files }: Sta.Success) {
  const sections: string[] = [];
  const names = new Set<string>();
  const types = new Map<string, string>();

  for (const { path, content } of files) {
    await using lease = await active().api.createSourceFile(path, content);
    const { sourceFile } = lease;

    if (path === "runtime.ts") {
      for (const item of sourceFile.statements) {
        if (
          ts.isInterfaceDeclaration(item) ||
          ts.isTypeAliasDeclaration(item)
        ) {
          types.set(item.name.text, item.getFullText().trim());
        }
      }

      continue;
    }

    const requests: ts.CallExpression[] = [];

    for (const node of walk(sourceFile)) {
      if (path === "index.ts" && ts.isExportSpecifier(node)) {
        names.add(node.name.text);
      } else if (
        ts.isCallExpression(node) &&
        node.expression.getText() === "runtime.request"
      ) {
        requests.push(node);
      }
    }

    let text = content;

    for (const call of requests.toSorted((a, b) => b.pos - a.pos)) {
      text = `${text.slice(0, call.pos)} ${operation(call.arguments[1])}${text.slice(call.end)}`;
    }

    sections.push(`// ${path}\n${text}`);
  }

  const runtime = [...types].flatMap(([name, text]) =>
    names.has(name) ? [text] : []
  );

  return {
    client: sections.join("\n"),
    runtime: `// runtime.ts\n${runtime.join("\n\n")}\n`,
  };
}

describe("generated public API", () => {
  it.each(fixtures)("%s", async (fixture) => {
    const path = `tests/fixtures/schemas/${fixture}`;

    const result = success(
      await Sta.generate({ source: { kind: "file", path } })
    );

    const { client, runtime } = await withCompiler(
      async () => await publicApi(result)
    );

    const directory = "./__snapshots__/public-api";

    await expect(runtime).toMatchFileSnapshot(`${directory}/runtime.snap`);
    await expect(client).toMatchFileSnapshot(`${directory}/${fixture}.snap`);
  });
});
