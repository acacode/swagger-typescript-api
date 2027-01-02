import { diff } from "node:util";

import * as ts from "typescript/ast";
import { assert, describe, expect, it } from "vitest";

import * as Sta from "../../src/index.ts";
import { active, walk, withCompiler } from "../../src/typescript.ts";
import { contents, success } from "../support.ts";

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

function properties(value: ts.ObjectLiteralExpression) {
  return value.properties.map((field) => {
    assert(ts.isPropertyAssignment(field));

    return [field.name.getText(), field.initializer] as const;
  });
}

function compact(value: ts.Expression): string {
  if (ts.isArrayLiteralExpression(value)) {
    return `[${value.elements.map(compact).join(", ")}]`;
  }

  if (ts.isObjectLiteralExpression(value)) {
    const fields = properties(value).map(
      ([name, item]) => `${name}: ${compact(item)}`
    );

    return `{ ${fields.join(", ")} }`;
  }

  const text = value.getText();

  if (/^runtime\.decode\d+$/u.test(text)) {
    return "<decoder>";
  }

  return /^runtime\.v\d+$/u.test(text) ? "<validator>" : text;
}

function operation(descriptor?: ts.Expression) {
  assert(descriptor && ts.isObjectLiteralExpression(descriptor));

  const { method, path, ...fields } = Object.fromEntries(
    properties(descriptor)
  );

  assert(method && ts.isStringLiteral(method));
  assert(path && ts.isStringLiteral(path));

  const lines = [`${method.text} ${path.text}`];

  for (const [name, value] of Object.entries(fields)) {
    const items =
      ts.isArrayLiteralExpression(value) && value.elements.length
        ? value.elements
        : [value];

    lines.push(...items.map((item) => `${name}: ${compact(item)}`));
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

// Only flag lines that are specific to one mode. A shared type or signature
// stays visible once, next to any differences in its operation descriptor.
function fetchSnapshot(standard: string, checked: string) {
  const header = "// Fetch (default and zod)\n";

  if (standard === checked) {
    return header + standard;
  }

  const lines = diff(standard.split("\n"), checked.split("\n"));

  return (
    header +
    lines
      .map(([change, line]) => {
        if (change === 0) {
          return line;
        }

        const mode = change === 1 ? "default" : "zod";

        return `[${mode}] ${line}`.trimEnd();
      })
      .join("\n")
  );
}

describe("generated public API", () => {
  it.each(fixtures)("%s", async (fixture) => {
    const path = `tests/fixtures/schemas/${fixture}`;

    const source = { kind: "file", path } as const;
    const plain = success(await Sta.generate({ source }));
    const result = success(await Sta.generate({ source, validation: "zod" }));

    // Share the snapshot of the contracts across the two Fetch modes.
    expect(contents(plain, "contracts.ts")).toBe(
      contents(result, "contracts.ts")
    );
    expect(contents(plain, "runtime.ts")).not.toContain("zod/mini");
    expect(plain.diagnostics).toStrictEqual(result.diagnostics);

    const { client, runtime } = await withCompiler(async () => {
      const checked = await publicApi(result);
      const standard = await publicApi(plain);
      expect(standard.runtime).toBe(checked.runtime);

      return {
        client: fetchSnapshot(standard.client, checked.client),
        runtime: checked.runtime,
      };
    });

    const directory = "./__snapshots__/public-api";

    await expect(runtime).toMatchFileSnapshot(`${directory}/runtime.snap`);
    await expect(client).toMatchFileSnapshot(`${directory}/${fixture}.snap`);
  });
});
