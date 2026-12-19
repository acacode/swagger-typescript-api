import { assert, expect } from "vitest";

import * as Sta from "../../src/index.ts";
import { doc } from "../support.ts";

export async function observeTags(
  tags: { name: string; parent?: string }[],
  selected: string[]
) {
  const seen: Sta.OperationView[] = [];
  const responses = { 204: { description: "Done" } };
  const paths = { "/jobs": { query: { tags: selected, responses } } };

  const result = await Sta.generate({
    source: doc({
      openapi: "3.2.1",
      info: { title: "Tags", version: "1" },
      tags,
      paths,
    }),
    client: false,
    plugins: [
      {
        name: "tags",
        transformOperation(operation) {
          seen.push(operation);

          return {};
        },
      },
    ],
  });

  if (!result.ok) {
    assert.isEmpty(seen);
    assert.lengthOf(result.diagnostics, 1);
    assert.strictEqual(result.diagnostics[0]?.code, "INPUT_TAG");

    const pointer = result.diagnostics[0]?.source?.pointer;
    assert.isDefined(pointer);

    return { pointer };
  }

  assert.lengthOf(seen, 1);
  const definitions = seen[0]?.tagDefinitions;
  expect(definitions).toStrictEqual(
    Object.fromEntries(tags.map((tag) => [tag.name, tag]))
  );

  return { definitions };
}
