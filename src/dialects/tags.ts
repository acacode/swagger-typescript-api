import * as z from "zod";

import type { TagView } from "../api/contracts.ts";
import { GenerationError } from "../ir.ts";
import type { Graph } from "../ir.ts";

const tagList = z.array(
  z
    .object({
      name: z.string(),
      parent: z.string().exactOptional(),
      kind: z.string().exactOptional(),
      description: z.string().exactOptional(),
      summary: z.string().exactOptional(),
    })
    .readonly()
);

export function tagDefinitions(
  graph: Graph
): Readonly<Record<string, TagView>> {
  const source = graph.child(graph.root, "tags");

  if (
    !graph.dialect.fields.tag.includes("parent") ||
    source.value === undefined
  ) {
    return Object.freeze({});
  }

  const parsed = tagList.safeParse(source.value);

  if (!parsed.success) {
    const path = parsed.error.issues[0]?.path.map(String) ?? [];
    throw new GenerationError(
      "INPUT_TAG",
      "Expected named tags with string metadata.",
      graph.child(source, ...path).location
    );
  }

  const tags = new Map<string, { tag: TagView; index: number }>();

  for (const [index, tag] of parsed.data.entries()) {
    if (tags.has(tag.name)) {
      throw new GenerationError(
        "INPUT_TAG",
        "Tag names must be unique.",
        graph.child(source, index, "name").location
      );
    }

    tags.set(tag.name, { tag, index });
  }

  const checked = new Set<string>();

  for (const entry of tags.values()) {
    let current = entry;
    const chain = new Set<string>();

    while (!checked.has(current.tag.name)) {
      const { name, parent } = current.tag;
      chain.add(name);

      if (parent === undefined) {
        break;
      }

      const next = tags.get(parent);

      if (!next || chain.has(parent)) {
        throw new GenerationError(
          "INPUT_TAG",
          next
            ? "Tag parents must not form a cycle."
            : "The parent must name a declared tag.",
          graph.child(source, current.index, "parent").location
        );
      }

      current = next;
    }

    for (const name of chain) {
      checked.add(name);
    }
  }

  return Object.freeze(
    Object.fromEntries(parsed.data.map((tag) => [tag.name, tag]))
  );
}
